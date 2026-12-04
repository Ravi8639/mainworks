import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { heavyTrial, mergeWriterIdle, mergeWriterStep } from '../src/daemon/cycle-merge-writer.js';
import { mergeWriterStateSchema } from '../src/daemon/merge-writer-state.js';
import { emptyDaemonState, type DaemonAction } from '../src/daemon/state.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { hostBench, hostBenchMs } from '../src/hosts.js';
import { mergeStallMs } from '../src/model/merge-ledger.js';
import { machineName } from '../src/model/machine-load.js';
import type { Work } from '../src/model/work.js';
import { readMachines, slotsDirectoryVariable, writeMachines, type Machine } from '../src/master/verification-slots.js';
import { benchedHostAttention, readShardHosts, type HostReading } from '../src/merge-writer/remote-shards.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { TrialRunRequest } from '../src/merge-writer/trial-run.js';
import { runTrial, trialMerge, TrialTimeoutError, type TrialRun } from '../src/merge-writer/trial.js';
import { git } from './helpers/git-repo.js';
import { patchEnv } from './helpers/env.js';
import { CycleWorld, cycleConfig, mergeWriterReadsFixture, testStageItem, workLedger } from './helpers/merge-writer-cycle.js';
import { killTrees, shardHosts, shardRepository } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

// GY-4709: a merge trial whose step on a build machine goes `mergeStallMs` without advancing reads
// as stalled, and that flag now acts. The same cycle that flags it cancels the trial, benches the
// host and marks it away, and the head is trialled again on another build machine at once, with
// no refusal for that first stall. A replacement that also hangs keeps the normal timeout bound.
// Before, the trial ran on to its whole deadline and the head was placed on the same host again: three trials on 12-02/03 spent 32-40 minutes each in `tests: e2e on vish-msi-compute`.

const proof = 'integration:stalled-remote-e2e-replaced';
const start = Date.parse('2030-07-01T00:00:00Z');
const config = cycleConfig();
const image = 'mainworks-trial:stalled-remote-e2e';
const targets = ['gy-compute@host-a', 'gy-compute@host-b'];
const minute = 60_000;
// Two build machines of two trial slots each, equal on paper, so placement takes host-a first and host-b once host-a is away.
const machines: Machine[] = [
  { name: 'lead-box', local: true, away: false, cores: 6, busy: 0, celsius: 50 },
  { name: 'gy-compute@host-a', away: false, cores: 12, busy: 0, celsius: 50 },
  { name: 'gy-compute@host-b', away: false, cores: 12, busy: 0, celsius: 50 },
];

/** One merge-writer lane over `work` (read afresh each cycle, as the loop snapshots it) on a clock the test turns: each `step` is one cycle a second later. */
function lane(work: () => Work[], reads: ReturnType<typeof mergeWriterReadsFixture>) {
  const state = emptyDaemonState(config), actions: DaemonAction[] = [];
  let clock = start;
  const effects = { mergeWriter: reads, persist: async () => {} };
  const step = async () => { clock += 1000; await mergeWriterStep({ state, effects, now: () => clock, snapshot: { work: work() }, performed: actions } as unknown as Cycle); };
  return { state, actions, step, advance: (ms: number) => { clock += ms; }, position: (key: string) => state.mergeWriter.inFlights?.find(entry => entry.key === key) ?? null };
}

test(`${proof} — a trial whose e2e step on a build machine never returns is cancelled and re-placed on another build machine in the cycle that flags it stalled; its host is benched and the head is never refused`, { timeout: 240_000 }, async t => {
  const hosts = await shardHosts('stalled-remote-e2e', ['host-a', 'host-b'], { [image]: `sha256:${'4709'.repeat(16)}` });
  t.after(() => {
    const log = join(hosts.root, 'ran.log');
    const pids = new Set(existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).pid as number) : []);
    killTrees((pid, cwd) => cwd.startsWith(hosts.root + '/') || pids.has(pid));
  });
  // run-e2e has no shard silence watch; its remote step waits for completion until cancelled.
  await writeFile(join(hosts.root, 'loadavg'), '7.00 6.90 6.50 1/100 1\n');
  const slots = join(hosts.root, 'heavy-jobs'), configHome = await temporaryDirectory('stalled-remote-e2e-config'), ranLog = join(hosts.root, 'ran.log');
  writeMachines(slots, machines);
  const repository = await shardRepository('stalled-remote-e2e', ['tests/unit.test.ts'], {
    'graphyard.json': JSON.stringify({
      delivery: { mode: 'local', applications: [{ id: 'app', kind: 'static', directory: 'public', build: null }],
        mergeGate: { perCandidate: [], preMerge: [{ check: 'test', command: 'node scripts/tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } }] } },
    }),
    'public/index.html': 'ok\n',
    'scripts/select.mjs': 'console.log("tests/unit.test.ts");\n',
  });
  const base = repository.sha;
  // The case's one step records where it ran; on host-a it then never returns.
  const script = `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, resolve } from 'node:path';
const common = resolve(execSync('git rev-parse --git-common-dir', { encoding: 'utf8' }).trim());
const alternates = join(common, 'objects', 'info', 'alternates');
const where = existsSync(alternates) ? readFileSync(alternates, 'utf8').trim() : common;
appendFileSync(${JSON.stringify(ranLog)}, JSON.stringify({ where, pid: process.pid }) + '\\n');
if (/\\/hosts\\/host-a\\//.test(where)) setInterval(() => {}, 1_000);
`;
  const caseFile = JSON.stringify({ id: 'stalls', title: 'The case that never returns on host-a', tags: ['api'], target: 'any', required: false,
    steps: [{ kind: 'command', name: 'record where it runs; on host-a never return', run: 'node scripts/record-or-hang.mjs', timeoutSeconds: 3600 }] });
  for (const [path, text] of [['scripts/record-or-hang.mjs', script], ['e2e/cases/stalls.json', caseFile]] as const) {
    await mkdir(dirname(join(repository.root, path)), { recursive: true });
    await writeFile(join(repository.root, path), text);
  }
  git(repository.root, 'add', '-A');
  git(repository.root, 'commit', '-qm', 'the case');
  const head = git(repository.root, 'rev-parse', 'HEAD');

  const restore = patchEnv({
    [slotsDirectoryVariable]: slots, GRAPHYARD_VERIFICATION_POLL_MS: '20', GRAPHYARD_PROBE_SAMPLE_SECONDS: '0', GRAPHYARD_TRIAL_IMAGE: image,
    GRAPHYARD_STANDIN_NODE_MODULES: join(import.meta.dirname, '..', 'node_modules'), MAINWORKS_CONFIG_HOME: configHome, MAINWORKS_LOCK_ROOT: join(hosts.root, 'locks'),
  });
  try {
    assert.equal(await hostBench('gy-compute@host-a'), null, 'host-a starts unbenched');

    const run: ChildRun = async (command, args, options) => {
      if (command === 'npm') return '';
      const env = { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` };
      if (command === 'node' && args[0] === 'scripts/select.mjs') return 'tests/unit.test.ts';
      return defaultChildRun(command, args, { ...options, env });
    };
    // Both machines ready; host-a carries the load of other work, as vish-msi-compute did.
    const read = async (named: readonly string[], transport?: Parameters<typeof readShardHosts>[3]): Promise<HostReading[]> =>
      (await readShardHosts(named, run, 6, transport)).map((reading, index) => index === 0
        ? { ...reading, cores: 6, busy: 6, steal: 0, celsius: null }
        : { ...reading, cores: 12, busy: reading.name === 'gy-compute@host-a' ? 7 : 0, steal: 0, celsius: null });

    const work: Work[] = [testStageItem('GY-1', 30, start, { head, baseTip: base, files: ['e2e/cases/stalls.json'] })];
    const ledger = workLedger(work);
    const trials: { key: string; host: string | null; verdict: TrialRun | null; error: unknown }[] = [];
    const repoGit = (args: string[]) => defaultChildRun('git', ['-C', repository.root, ...args]).then(String);
    const reads = mergeWriterReadsFixture({
      now: () => start, parallel: 1, cores: 8,
      fetch: async () => base,
      merge: async (mergeHead, tip) => {
        const merged = await trialMerge(repoGit, { head: mergeHead, baseTip: tip });
        return 'conflict' in merged ? merged : { mergeSha: merged.mergeSha, files: ['e2e/cases/stalls.json', 'scripts/record-or-hang.mjs'] };
      },
      // The trial the production reads launch detached runs in process here: the same slot placement on the stub machines, the same real trial.
      trial: async (mergeSha, files, picked, _baseTip, onStep, onTiming, heads, _share, signal) => {
        const key = heads?.[0]?.key ?? picked.key, entry = { key, host: null as string | null, verdict: null as TrialRun | null, error: undefined as unknown };
        trials.push(entry);
        try {
          entry.verdict = await heavyTrial(key, onStep, signal, async trialHost => {
            entry.host = trialHost ?? null;
            return runTrial({
              root: repository.root, base: await temporaryDirectory('stalled-remote-e2e-base'), mergeSha, changedFiles: files, timeoutMs: 240_000, key, run, cores: 6, retries: 0, secretScan: false, signal,
              ...(onStep ? { onStep } : {}), ...(onTiming ? { onTiming } : {}), ...(trialHost ? { trialHost } : {}), slotsDirectory: slots, e2eProofs: ['e2e:stalls'],
              remote: { hosts: targets, read },
            });
          });
        } catch (error) { entry.error = error; throw error; }
        return { ...entry.verdict!, files: [...files], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } };
      },
      push: async () => 'pushed', holds: async () => false,
      record: (target, event) => ledger.record(target, event),
    });
    const { state, actions, step, advance, position } = lane(() => work, reads);

    await step();
    assert.equal(await until(() => trials[0]?.host, 'the first trial takes a build machine', 60_000, 20), 'gy-compute@host-a', 'the first trial is placed on host-a');
    await until(() => { if (trials[0]?.error) throw trials[0].error; if (trials[0]?.verdict) assert.fail(trials[0].verdict.logTail); return position('GY-1')?.step === 'tests: e2e on host-a'; }, 'the trial on host-a reaches its e2e step', 120_000, 100);
    assert.match(await until(() => readFile(ranLog, 'utf8').catch(() => ''), 'the e2e step runs on host-a', 60_000, 100), /\/hosts\/host-a\//);

    // The step goes the stall bound without advancing: this cycle flags it stalled, and that same cycle cancels the trial and places the head again.
    advance(mergeStallMs);
    await step();
    await until(() => trials[1]?.host === 'gy-compute@host-b', 'the stalled trial is replaced on host-b within the cycle that flagged it', 30_000, 20);
    await until(() => trials[0]?.error, 'the cancelled trial ends', 30_000, 20);
    assert.equal(position('GY-1')?.host, 'host-b', 'the in-flight trial names the build machine it now runs on');

    assert.equal(trials[0]!.verdict, null, 'the stalled trial reached no verdict');
    assert.equal((trials[0]!.error as Error)?.name, 'TrialCancelledError', `the stalled trial was cancelled: ${String(trials[0]!.error)}`);
    assert.match(String((trials[0]!.error as Error)?.message), /30 min in 'tests: e2e on host-a' without advancing/);
    const bench = await hostBench('gy-compute@host-a');
    assert.match(bench?.reason ?? '', /went 30 min in 'tests: e2e on host-a' without advancing/, 'host-a is benched naming the stalled step');
    assert.ok(bench && Date.parse(bench.until) - Date.now() > hostBenchMs - minute, 'the bench stands for its 30 minutes');
    assert.equal(await hostBench('gy-compute@host-b'), null, 'host-b, where nothing stalled, is not benched');
    assert.equal(readMachines(slots)?.find(machine => machine.name === 'gy-compute@host-a')?.away, true, 'host-a is marked away at once, before the next host reading');
    assert.equal(readMachines(slots)?.find(machine => machine.name === 'gy-compute@host-b')?.away, false, 'host-b stays ready');
    assert.match(actions.find(action => /without advancing/.test(action.detail))?.detail ?? '', new RegExp(
      `^Merge of GY-1 head ${head} stopped: its trial was cancelled because .*without advancing.*the head is not refused to rework`), 'one action says the trial was cancelled for the stall and the head is not refused');
    assert.deepEqual([state.mergeWriter.reworks, state.mergeWriter.refusals], [[], []], 'the stall is charged to no head: no rework, no refusal');
    const recorded = ledger.rows.filter(row => row.work === 'GY-1' && row.kind !== 'merge.trial-step');
    assert.deepEqual(recorded.map(row => row.kind), ['merge.intent', 'merge.trial', 'merge.refused', 'merge.intent'], 'the ledger shows the cancelled trial, its intent requeued and the new intent');
    const trialEvent = recorded.find(row => row.kind === 'merge.trial')!.payload as { outcome: string; reason: string };
    assert.deepEqual([trialEvent.outcome, /without advancing/.test(trialEvent.reason)], ['cancelled', true], 'the trial record names the stall');

    // The replacement runs its e2e step on host-b and the head lands.
    await mergeWriterIdle(state);
    await step();
    assert.equal(work[0]!.stage, 'done', JSON.stringify(actions.map(action => action.detail)));
    assert.equal(trials[1]!.error, undefined, String(trials[1]!.error));
    assert.deepEqual([trials[1]!.verdict?.build, trials[1]!.verdict?.tests.failed, trials[1]!.verdict?.e2e?.[0]?.host, trials[1]!.verdict?.e2e?.[0]?.failed],
      ['pass', [], 'gy-compute@host-b', 0], `the replacement trial ran its e2e case on host-b and passed: ${trials[1]!.verdict?.logTail}`);
    const ran = (await readFile(ranLog, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { where: string });
    assert.deepEqual(ran.map(entry => /\/hosts\/([^/]+)\//.exec(entry.where)?.[1]), ['host-a', 'host-b'], 'the case ran on host-a, then once on host-b');
  } finally { restore(); }
});

test(`${proof} — a trial that stalls on this machine is left to its own deadline: it is not cancelled, no host is benched and the head keeps its trial`, { timeout: 60_000 }, async () => {
  const configHome = await temporaryDirectory('stalled-local-config');
  const restore = patchEnv({ MAINWORKS_CONFIG_HOME: configHome });
  try {
    const work: Work[] = [testStageItem('GY-1', 30, start)];
    const ledger = workLedger(work);
    let release: (() => void) | undefined, reported: ((step: string) => void) | undefined;
    const passing = { build: 'pass' as const, tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: ['src/app.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } };
    const reads = mergeWriterReadsFixture({ now: () => start, parallel: 1, cores: 8,
      merge: async () => ({ mergeSha: 'a'.repeat(40), files: ['src/app.ts'] }),
      trial: (_mergeSha, _files, picked, _baseTip, onStep) => {
        reported = onStep!;
        return heavyTrial(picked.key, onStep, undefined, async () => {
          onStep?.('tests: e2e');
          await new Promise<void>(resolve => { release = resolve; });
          return passing;
        });
      },
      push: async () => 'pushed', holds: async () => false,
      record: (target, event) => ledger.record(target, event),
    });
    const { state, actions, step, advance, position } = lane(() => work, reads);
    await step();
    await until(() => reported && position('GY-1')?.host, 'the trial runs on this machine', 10_000, 5);
    reported!('tests: e2e');
    advance(2 * mergeStallMs);
    await step();
    assert.equal(position('GY-1')?.step, 'tests: e2e', 'a trial stalled on this machine keeps running');
    assert.equal(position('GY-1')?.host, 'this machine');
    assert.deepEqual(actions.filter(action => /without advancing/.test(action.detail)), [], 'nothing records a host fault for this machine');
    const machine = join(configHome, 'machine');
    assert.deepEqual(existsSync(machine) ? readdirSync(machine).filter(name => name.startsWith('host-bench-')) : [], [], 'no host is benched');
    release!();
    await mergeWriterIdle(state);
    await step();
    assert.equal(work[0]!.stage, 'done', 'the head lands on the trial it kept');
  } finally { restore(); }
});

test(`${proof} — a detached trial flagged stalled on a build machine is cancelled and launched again on another build machine in that same cycle`, { timeout: 60_000 }, async () => {
  const slots = join(await temporaryDirectory('stalled-launch-slots'), 'heavy-jobs'), configHome = await temporaryDirectory('stalled-launch-config');
  writeMachines(slots, machines);
  const restore = patchEnv({ [slotsDirectoryVariable]: slots, GRAPHYARD_VERIFICATION_POLL_MS: '20', MAINWORKS_CONFIG_HOME: configHome });
  try {
    // The reads the loop runs: every trial launches detached, and each launched run reports its e2e step on its machine and then never answers.
    let expire: ((error: Error) => void) | undefined;
    const world = new CycleWorld(1, start), launched: { spec: TrialRunRequest; cancelled?: string }[] = [];
    const reads = mergeWriterReadsFixture({ ...world.ports(), parallel: 1, cores: 8, memory: async () => null,
      withTrialSlot: (key, job, onStep, _heads, signal) => heavyTrial(key, onStep, signal, job),
      launchTrialRun: spec => {
        const record = { spec, cancelled: undefined as string | undefined };
        launched.push(record);
        return { directory: `/runs/${spec.key}-${launched.length}`, mergeSha: spec.mergeSha, detach: () => {},
          trial: (onStep: (step: string) => void) => {
            if (spec.key !== 'GY-1') return Promise.resolve({ build: 'pass' as const, tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: ['src/item.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } });
            onStep(`tests: e2e on ${machineName(spec.trialHost!)}`); return new Promise<MergeTrialRun>((_resolve, reject) => { expire = reject; }); },
          cancel: reason => { record.cancelled = reason; } };
      } });
    const { state, actions, step, advance, position } = lane(() => world.snapshot(), reads);
    await step();
    await until(() => position('GY-1')?.step === 'tests: e2e on host-a', 'the launched trial reports its e2e step on host-a', 10_000, 5);
    assert.equal(launched[0]!.spec.trialHost, 'gy-compute@host-a');
    advance(mergeStallMs);
    await step();
    await until(() => launched.length === 2, 'the head is launched again in the cycle that flagged the stall', 10_000, 5);
    assert.deepEqual(world.ledgerEvents.filter(row => row.kind !== 'merge.trial-step').map(row => row.kind), ['merge.intent', 'merge.trial', 'merge.refused', 'merge.intent'], `the open intent is requeued and opened again on the new machine: ${JSON.stringify(actions.map(action => action.detail))}`);
    assert.equal(launched[1]!.spec.trialHost, 'gy-compute@host-b', 'the second launch names the other build machine');
    assert.equal(launched[0]!.spec.head, launched[1]!.spec.head, 'the same head is trialled again');
    assert.match(launched[0]!.cancelled ?? '', /30 min in 'tests: e2e on host-a' without advancing.*host-a benched for 30 minutes/, 'the stalled run is cancelled naming the stall');
    assert.match((await hostBench('gy-compute@host-a'))?.reason ?? '', /went 30 min in 'tests: e2e on host-a' without advancing/);
    assert.deepEqual([state.mergeWriter.reworks, state.mergeWriter.refusals], [[], []], 'nothing is charged to the head');
    assert.equal(state.mergeWriter.timeouts?.find(entry => entry.key === 'GY-1'), undefined, 'a host stall consumes none of the head timeout budget');
    assert.equal(launched[1]!.spec.timeoutMs, launched[0]!.spec.timeoutMs, 'the replacement launch receives the full original timeout allowance');
    state.mergeWriter = mergeWriterStateSchema.parse(JSON.parse(JSON.stringify(state.mergeWriter)));
    assert.deepEqual(state.mergeWriter.stallReplacements, [{ key: 'GY-1', head: launched[0]!.spec.head }], 'the separate replacement marker survives persisted state parsing');
    advance(2 * mergeStallMs);
    await step();
    assert.equal(launched.length, 2, 'a replacement stall is left to its deadline, never rotated again');
    assert.equal(launched[1]!.cancelled, undefined);
    assert.equal(await hostBench('gy-compute@host-b'), null, 'the replacement host is not benched for a head that hangs again');
    world.submitted = 2;
    await step();
    expire!(new TrialTimeoutError('tests', 1200000, 'tests/hangs.test.ts'));
    await mergeWriterIdle(state);
    await step();
    assert.equal(state.mergeWriter.refusals.length, 0, 'the replacement gets its first genuine timeout without a refusal');
    assert.equal(state.mergeWriter.timeouts?.find(entry => entry.key === 'GY-1')?.count, 1);
    const firstTimeout = expire;
    for (let cycle = 0; cycle < 5 && launched.filter(entry => entry.spec.key === 'GY-1').length < 3; cycle++) await step();
    await until(() => launched.filter(entry => entry.spec.key === 'GY-1').length === 3, 'the same head gets its second genuine trial', 10_000, 5);
    await until(() => expire !== firstTimeout, 'the second genuine trial starts watching its result', 10_000, 5);
    world.submitted = 3;
    await step();
    expire!(new TrialTimeoutError('tests', 1200000, 'tests/hangs.test.ts'));
    await mergeWriterIdle(state);
    for (let cycle = 0; cycle < 3 && !state.mergeWriter.refusals.length; cycle++) await step();
    assert.deepEqual(state.mergeWriter.refusals.map(entry => entry.key), ['GY-1'], 'only the second genuine timeout refuses the head while another waits');
    await mergeWriterIdle(state);
    await step();
    assert.deepEqual(state.mergeWriter.stallReplacements, [], 'the replacement marker is pruned when the head leaves the queue');

  } finally { restore(); }
});

for (const label of ['local-only e2e on this machine', 'build trial image', 'waiting for a trial slot']) {
  test(`${proof} — a remote placement does not bench its host while ${label}`, async () => {
    const root = await temporaryDirectory('stalled-local-part');
    const slots = join(root, 'heavy-jobs');
    writeMachines(slots, machines);
    const restore = patchEnv({ [slotsDirectoryVariable]: slots, MAINWORKS_CONFIG_HOME: root });
    let expire: ((error: Error) => void) | undefined;
    try {
      const world = new CycleWorld(1, start);
      const reads = mergeWriterReadsFixture({ ...world.ports(), parallel: 1, cores: 8, memory: async () => null,
        launchTrialRun: spec => ({ directory: `/runs/${spec.key}`, mergeSha: spec.mergeSha, detach: () => {}, cancel: () => assert.fail('local work must not cancel its assigned host'),
          trial: onStep => { onStep?.(label); return new Promise<MergeTrialRun>((_resolve, reject) => { expire = reject; }); } }),
      });
      const { state, step, advance, position } = lane(() => world.snapshot(), reads);
      await step();
      await until(() => position('GY-1')?.step === label, 'the local part reports its step', 10_000, 5);
      assert.equal(position('GY-1')?.host, 'host-a');
      advance(2 * mergeStallMs);
      await step();
      assert.equal(await hostBench('gy-compute@host-a'), null);
      assert.equal(state.mergeWriter.timeouts?.length ?? 0, 0);
      expire!(new TrialTimeoutError('tests', 1200000, ''));
      await mergeWriterIdle(state);
    } finally { restore(); }
  });
}

test('unit:benched-host-attention — a bench without an image names its reason and says only when it clears', () => {
  const until = new Date(Date.now() + hostBenchMs).toISOString();
  const [attention] = benchedHostAttention([{ host: 'gy-compute@vish-msi-compute', bench: { reason: 'its merge trial of GY-4685 went 30 min without advancing', until } }]);
  assert.equal(attention?.text, 'gy-compute@vish-msi-compute is benched: its merge trial of GY-4685 went 30 min without advancing');
  assert.equal(attention?.next, 'The bench clears after 30 minutes; trials then take the host again');
  const [image] = benchedHostAttention([{ host: 'gy-compute@b', bench: { reason: 'missing image x', image: 'mainworks-trial:abc', until } }]);
  assert.equal(image?.next, 'Send or rebuild mainworks-trial:abc on gy-compute@b; the bench clears after 30 minutes', 'a missing-image bench keeps asking for the image');
});
