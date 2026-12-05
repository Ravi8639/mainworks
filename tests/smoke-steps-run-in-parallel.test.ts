import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadCase, parseCase, type CaseFile, type E2eStep } from '../src/e2e/case.js';
import { defaultStepLanes, keepGoingVariable, remoteStepLane, runCases, serialStepsVariable, type StepLane } from '../src/e2e/runner.js';
import { runProcess, type ProcessRunner } from '../src/e2e/steps.js';
import { HostDroppedError, type HostReading } from '../src/merge-writer/remote-shards.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { listen } from './helpers/http-server.js';

// GY-4951: smoke's command steps run side by side on lanes (this machine and a ready build machine);
// steps that share state keep their order, and every step still runs once with its own command.
const root = new URL('..', import.meta.url).pathname;

/** A served target whose /value answers the id a later step reads. */
async function serve() {
  const { url, close } = await listen((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(request.url === '/value' ? { id: 'saved-41' } : { ok: true }));
  });
  return { url, close };
}

/** Each command step logs its start and end (ms) and its lane; `fail` lists the step names that exit 1. */
const command = (name: string, log: string, fail: readonly string[] = [], extra: Partial<Extract<E2eStep, { kind: 'command' }>> = {}): E2eStep => ({
  kind: 'command', name, timeoutSeconds: 30, ...extra,
  run: `echo "start ${name} $(date +%s%3N) \${STEP_LANE:-here} ${extra.run ?? ''}" >> ${log}; sleep 0.4; echo "end ${name} $(date +%s%3N)" >> ${log}; echo "output of ${name}"${fail.includes(name) ? '; exit 1' : ''}`,
});

function fixture(log: string, fail: readonly string[] = []): CaseFile {
  const steps: E2eStep[] = [
    command('a', log, fail), command('b', log, fail), command('c', log, fail),
    { kind: 'http', name: 'save the id', method: 'GET', path: '/value', status: 200, expect: [], save: { id: 'id' } },
    command('d', log, fail, { run: '{{id}}' }), command('e', log, fail),
    command('f', log, fail, { serial: true }),
    command('g', log, fail), command('h', log, fail),
    command('i', log, fail, { slotBound: true }),
    command('j', log, fail), command('k', log, fail),
  ];
  return { file: 'e2e/cases/fixture.json', definition: parseCase('e2e/cases/fixture.json', JSON.stringify({ id: 'fixture', title: 'Fixture', tags: ['api'], target: 'any', steps })) };
}

interface Ran { name: string; start: number; end: number; lane: string; command: string }
async function runFixture(mode: 'serial' | 'parallel', fail: readonly string[] = [], keepGoing = false) {
  const directory = await temporaryDirectory('smoke-parallel'), log = join(directory, 'steps.log'), target = await serve();
  const commands: { command: string; timeoutMs: number }[] = [];
  const recording = (run: ProcessRunner, lane: string): ProcessRunner => (cmd, args, options) => { commands.push({ command: cmd, timeoutMs: options.timeoutMs }); return run(cmd, args, { ...options, env: { ...options.env, STEP_LANE: lane } }); };
  // The build machine's lane: its own runner (the shard helper on a build host), here a second process runner.
  const lanes: StepLane[] | undefined = mode === 'serial' ? undefined : [{ name: 'here', slots: 2, run: recording(runProcess, 'here') }, { name: 'build', slots: 2, run: recording(runProcess, 'build') }];
  const hostEnvironment = { PATH: process.env.PATH ?? '', ...(mode === 'serial' ? { [serialStepsVariable]: '1' } : {}), ...(keepGoing ? { [keepGoingVariable]: '1' } : {}) };
  try {
    const report = await runCases([fixture(log, fail)], { url: target.url, token: 't', root: directory, artifactsDirectory: join(directory, 'artifacts'), hostEnvironment,
      processRunner: recording(runProcess, 'here'), ...(lanes ? { lanes } : {}) });
    const lines = (await readFile(log, 'utf8')).trim().split('\n').map(line => line.split(' '));
    const ran: Ran[] = lines.filter(words => words[0] === 'start').map(([, name, start, lane, ...rest]) => ({ name: name!, start: Number(start), lane: lane!, command: rest.join(' '),
      end: Number(lines.find(words => words[0] === 'end' && words[1] === name)![2]) }));
    return { report, ran, commands: commands.sort((a, b) => a.command.localeCompare(b.command)), outcome: report.cases[0]! };
  } finally { await target.close(); }
}

const overlaps = (x: Ran, y: Ran) => x.start < y.end && y.start < x.end;
const strip = (commands: readonly { command: string; timeoutMs: number }[], log: string) => commands.map(entry => ({ ...entry, command: entry.command.replaceAll(log, 'LOG') }));

test('integration:smoke-steps-run-in-parallel — every step runs once with its own command and timeout in serial and parallel runs', async () => {
  const serial = await runFixture('serial'), parallel = await runFixture('parallel');
  assert.equal(serial.outcome.verdict, 'passed');
  assert.equal(parallel.outcome.verdict, 'passed');
  assert.equal(parallel.outcome.executed, 12);
  assert.deepEqual(parallel.ran.map(step => step.name).sort(), serial.ran.map(step => step.name).sort());
  assert.deepEqual(parallel.ran.map(step => step.name).sort(), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k']);
  const logOf = (run: typeof serial) => />> (\S+);/.exec(run.commands.find(entry => entry.command.includes('start a'))!.command)![1]!;
  assert.deepEqual(strip(parallel.commands, logOf(parallel)), strip(serial.commands, logOf(serial)), 'each command step runs once with the same command and the same timeout');
  assert.ok(parallel.commands.every(entry => entry.timeoutMs === 30_000));
  // The serial run runs no two steps at once.
  for (const [at, step] of serial.ran.entries()) for (const other of serial.ran.slice(at + 1)) assert.ok(!overlaps(step, other), `${step.name} and ${other.name} overlap in the serial run`);
});

test('integration:smoke-steps-run-in-parallel — independent command steps overlap across both lanes; saved-variable, http and serial steps keep their order', async () => {
  const { ran } = await runFixture('parallel');
  const at = (name: string) => ran.find(step => step.name === name)!;
  assert.ok(overlaps(at('a'), at('b')) && overlaps(at('b'), at('c')), 'a, b and c run at once');
  assert.ok(overlaps(at('g'), at('h')), 'g and h run at once');
  assert.deepEqual([...new Set(ran.map(step => step.lane))].sort(), ['build', 'here'], 'steps run on this machine and the build machine');
  // d reads the value the http step saved, so d and e start only after a, b and c (and the http step) end.
  for (const before of ['a', 'b', 'c']) for (const after of ['d', 'e']) assert.ok(at(after).start >= at(before).end, `${after} starts after ${before} ends`);
  assert.match(at('d').command, /saved-41/);
  // f is marked serial: it starts after d and e end and runs alone; g and h start after it ends.
  for (const before of ['d', 'e']) assert.ok(at('f').start >= at(before).end, `f starts after ${before} ends`);
  for (const after of ['g', 'h']) assert.ok(at(after).start >= at('f').end, `${after} starts after f ends`);
  // i is marked slotBound: it starts after g and h end and runs alone; j and k overlap after it ends.
  for (const before of ['g', 'h']) assert.ok(at('i').start >= at(before).end, `i starts after ${before} ends`);
  for (const after of ['j', 'k']) assert.ok(at(after).start >= at('i').end, `${after} starts after i ends`);
  assert.ok(overlaps(at('j'), at('k')), 'j and k run at once');
});

test('integration:smoke-steps-run-in-parallel — a parallel run fails at the same steps, with the same number, name and output, as a serial run', async () => {
  for (const keepGoing of [false, true]) {
    const serial = await runFixture('serial', ['b', 'g'], keepGoing), parallel = await runFixture('parallel', ['b', 'g'], keepGoing);
    assert.equal(parallel.outcome.verdict, 'failed');
    assert.deepEqual(parallel.outcome.failingStep, serial.outcome.failingStep);
    assert.equal(parallel.outcome.failingStep?.index, 1);
    assert.equal(parallel.outcome.failingStep?.name, 'b');
    const failing = (run: typeof serial) => run.outcome.attemptResults.at(-1)!.steps!.filter(step => step.outcome === 'fail').map(step => ({ index: step.index, name: step.name, output: step.output }));
    assert.deepEqual(failing(parallel), failing(serial));
    assert.deepEqual(parallel.outcome.attemptResults.at(-1)!.failures, serial.outcome.attemptResults.at(-1)!.failures);
    if (keepGoing) assert.deepEqual(parallel.outcome.attemptResults.at(-1)!.failures!.map(entry => entry.name), ['b', 'g']);
    // Stopping at the first failure: no step after b's group starts, and no step is retried.
    else assert.ok(!parallel.ran.some(step => ['d', 'e', 'f', 'g', 'h', 'i', 'j', 'k'].includes(step.name)));
    assert.equal(parallel.outcome.attempts, 1);
  }
});

test('integration:smoke-steps-run-in-parallel — remoteStepLane routes independent steps to a ready build host and falls back to here on host drop', async () => {
  const directory = await temporaryDirectory('smoke-remote-lane'), log = join(directory, 'steps.log'), target = await serve();
  const buildReading: HostReading = { name: 'build-1', cores: 8, busy: 0, steal: 0, celsius: 45, limit: 85, away: false };
  const hereReading: HostReading = { name: 'here', cores: 4, busy: 0, steal: 0, celsius: 45, limit: 85, away: false };
  let remoteCalls = 0;
  const remoteLane = remoteStepLane({
    step: async (host, _index, argv) => {
      remoteCalls++;
      if (remoteCalls === 1) throw new HostDroppedError(host, 'dropped once');
      const result = await runProcess(argv[0]!, argv.slice(1), { cwd: directory, env: { PATH: process.env.PATH ?? '', STEP_LANE: host }, timeoutMs: 30_000, shell: false });
      return { ok: result.code === 0, out: result.output, status: result.code };
    },
  }, buildReading, { slots: 2, cpusPerStep: 4 });
  const hereLane: StepLane = { name: 'here', slots: 2, reading: hereReading, run: (cmd, args, opts) => runProcess(cmd, args, { ...opts, env: { ...opts.env, STEP_LANE: 'here' } }) };
  const caseFile: CaseFile = {
    file: 'e2e/cases/remote-fixture.json',
    definition: parseCase('e2e/cases/remote-fixture.json', JSON.stringify({
      id: 'remote-fixture', title: 'Remote Fixture', tags: ['api'], target: 'any',
      steps: [command('r1', log), command('r2', log), command('r3', log)],
    })),
  };
  try {
    const report = await runCases([caseFile], { url: target.url, token: 't', root: directory, artifactsDirectory: join(directory, 'artifacts'), hostEnvironment: { PATH: process.env.PATH ?? '' }, lanes: [hereLane, remoteLane] });
    assert.equal(report.cases[0]!.verdict, 'passed');
    assert.equal(report.cases[0]!.executed, 3);
    assert.ok(remoteCalls >= 1, 'ready build host was tried');
    const lines = (await readFile(log, 'utf8')).trim().split('\n').filter(line => line.startsWith('start '));
    assert.deepEqual(lines.map(line => line.split(' ')[1]).sort(), ['r1', 'r2', 'r3'], 'every step ran once after host drop fallback');
  } finally { await target.close(); }
});

test('integration:smoke-steps-run-in-parallel — defaultStepLanes caps per-step worker concurrency to share host cores', async () => {
  let seenWorkers: string | undefined;
  const [lane] = defaultStepLanes(async (_cmd, _args, opts) => { seenWorkers = opts.env.VITEST_MAX_WORKERS; return { code: 0, output: '', timedOut: false }; }, {}, 24);
  assert.equal(lane!.slots, 6);
  await lane!.run('true', [], { cwd: root, env: {}, timeoutMs: 5_000, shell: true });
  assert.equal(seenWorkers, '4');
});

test('integration:smoke-steps-run-in-parallel — the smoke case keeps every step, and only http steps hold their place', async () => {
  const smoke = await loadCase(root, 'e2e/cases/smoke.json');
  assert.ok(smoke.definition.steps.length >= 90);
  const commandSteps = smoke.definition.steps.filter(step => step.kind === 'command');
  assert.ok(commandSteps.length >= 90 && commandSteps.every(step => step.timeoutSeconds > 0));
  assert.ok(smoke.definition.steps.filter(step => step.kind !== 'command').every(step => step.kind === 'http'));
});
