import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { hostShimScript } from '../src/host-shim.js';
import { catalogHosts, runShardsOnHosts, type HostReading, type PlacedHost } from '../src/merge-writer/remote-shards.js';
import { trialHarness } from '../src/merge-writer/trial-container.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { e2eCpuShares, trialCpuShares } from '../src/merge-writer/trial-load.js';
import { mergeRecordBodySchema } from '../src/server/merge-record.js';
import { fixtureShim, shardRepository } from './helpers/shard-hosts.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4929:
// - AC-2: A trial's e2e and browser steps run with at least 4 cores available to them and do not
//   share those cores with the trial's own test shards.
// - AC-3: Each trial records the load and core count its e2e step saw, so a starved step is
//   visible in the trial result.

const proof = 'integration:trial-e2e-cpu-share';
const repository = join(import.meta.dirname, '..');
const reading = (name: string, cores: number, busy = 0): HostReading => ({ name, cores, busy, steal: 0, celsius: 60, limit: 92, away: false });

const flagValue = (argv: readonly string[], flag: string): string | null => {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
    if (arg === flag && argv[i + 1]) return argv[i + 1]!;
  }
  return null;
};

const expandCpuList = (spec: string): number[] => spec.split(',').flatMap(part => {
  const [start, end = start] = part.split('-').map(Number) as [number, number?];
  return Array.from({ length: end - start + 1 }, (_, i) => start + i);
});

test(`${proof} — host shim reserves >= 4 dedicated cores for run-e2e disjoint from run-shard, with higher CPU weight`, { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('gy-4929-shim');
  const home = join(dir, 'home'), bin = join(dir, 'bin'), log = join(dir, 'docker-creates.jsonl');
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });

  // Stub docker records every `docker create` invocation and succeeds for inspect/start/rm/info.
  await writeFile(join(bin, 'docker'), `#!/usr/bin/python3 -S
import json, sys
args = sys.argv[1:]
if len(args) >= 2 and args[0] == '--host':
    args = args[2:]
if args and args[0] == 'create':
    open(${JSON.stringify(log)}, 'a').write(json.dumps(args) + '\\n')
elif args[:2] == ['image', 'inspect']:
    print('sha256:${'4929'.repeat(16)}')
elif args and args[0] == 'info':
    print('[]')
sys.exit(0)
`);
  await chmod(join(bin, 'docker'), 0o755);

  const shimPath = join(dir, 'graphyard-host-shim');
  await writeFile(shimPath, fixtureShim(hostShimScript, dir));
  await chmod(shimPath, 0o755);

  // Prepare a real trial run directory in the shim's home.
  const runDir = join(home, '.graphyard', 'runs', 'trial-gy492901');
  await mkdir(join(runDir, 'repo'), { recursive: true });
  await writeFile(join(runDir, 'image'), 'mainworks-trial:local');

  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    MAINWORKS_SHIM: shimPath,
    GRAPHYARD_HOST_FLOOR_GB: '0',
    XDG_RUNTIME_DIR: dir,
  };

  // Invoke real host-shim with run-e2e (even with a low cpus: 2 request) and run-shard.
  const deadline = Date.now() + 60_000;
  await defaultChildRun(shimPath, [], {
    env: { ...env, SSH_ORIGINAL_COMMAND: 'run-e2e trial-gy492901 1' },
    input: JSON.stringify({ files: ['e2e/cases/alpha.json'], argv: ['true'], cpus: 2, deadline }),
    timeoutMs: 30_000,
  });
  await defaultChildRun(shimPath, [], {
    env: { ...env, SSH_ORIGINAL_COMMAND: 'run-shard trial-gy492901 2' },
    input: JSON.stringify({ files: ['tests/a.test.ts'], argv: ['true'], cpus: 32, deadline }),
    timeoutMs: 30_000,
  });

  const creates = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  const e2eCreate = creates.find(argv => flagValue(argv, '--network') === 'bridge');
  const shardCreate = creates.find(argv => flagValue(argv, '--network') === 'none');
  assert.ok(e2eCreate, `expected bridge-network run-e2e create: ${JSON.stringify(creates)}`);
  assert.ok(shardCreate, `expected none-network run-shard create: ${JSON.stringify(creates)}`);

  const e2eCpus = Number(flagValue(e2eCreate, '--cpus'));
  const e2eShares = Number(flagValue(e2eCreate, '--cpu-shares'));
  const shardShares = Number(flagValue(shardCreate, '--cpu-shares'));
  assert.equal(e2eShares, e2eCpuShares, `run-e2e must use e2eCpuShares (${e2eCpuShares}), got ${e2eShares}`);
  assert.equal(shardShares, trialCpuShares, `run-shard must keep trialCpuShares (${trialCpuShares}), got ${shardShares}`);
  assert.ok(e2eShares > shardShares && e2eShares < 1024, `e2e cpu-shares (${e2eShares}) must exceed shard (${shardShares}) and stay below default 1024`);

  const hostCores = availableParallelism();
  if (hostCores >= 4) {
    assert.ok(e2eCpus >= 4, `run-e2e must allocate at least 4 CPUs on a ${hostCores}-core host even when requested with cpus=2, got --cpus=${e2eCpus}`);
  }
  if (hostCores >= 8) {
    const e2eSetRaw = flagValue(e2eCreate, '--cpuset-cpus');
    const shardSetRaw = flagValue(shardCreate, '--cpuset-cpus');
    assert.ok(e2eSetRaw, `run-e2e must pin a reserved --cpuset-cpus slice on a ${hostCores}-core host: ${JSON.stringify(e2eCreate)}`);
    assert.ok(shardSetRaw, `run-shard must pin its disjoint --cpuset-cpus slice on a ${hostCores}-core host: ${JSON.stringify(shardCreate)}`);
    const e2eSet = new Set(expandCpuList(e2eSetRaw));
    const shardSet = new Set(expandCpuList(shardSetRaw));
    assert.ok(e2eSet.size >= 4, `run-e2e must reserve at least 4 cores, got ${e2eSet.size} (${e2eSetRaw})`);
    assert.deepEqual([...e2eSet].filter(cpu => shardSet.has(cpu)), [], `run-e2e (${e2eSetRaw}) and run-shard (${shardSetRaw}) must not share cores`);
  }
});

test(`${proof} — catalogHosts requests >= 4 CPUs for run-e2e, and browser shards never share a host with regular shards`, { timeout: 60_000 }, async () => {
  // 1. Browser shard placement on 4-core and 8-core hosts:
  //    never overlaps regular or load shards, caps concurrency so each browser shard gets >= 4 cores.
  for (const hostCores of [4, 8]) {
    const hosts: PlacedHost<string>[] = [{ name: 'box', remote: 'box', room: 6, reading: reading('box', hostCores, 0) }];
    let activeRegular = 0, activeBrowser = 0, activeLoad = 0, peakBrowser = 0, peakRegular = 0;
    await runShardsOnHosts({
      count: 7,
      hosts,
      breadth: 1,
      load: [true, false, false, false, false, false, false],
      browser: [false, true, true, true, false, false, false],
      run: async (_host, index) => {
        const isLoad = index === 0, isBrowser = index >= 1 && index <= 3;
        if (isBrowser) {
          assert.equal(activeRegular, 0, `browser shard ${index} overlapped regular test shard on ${hostCores}-core host`);
          assert.equal(activeLoad, 0, `browser shard ${index} overlapped load shard on ${hostCores}-core host`);
          activeBrowser++;
          peakBrowser = Math.max(peakBrowser, activeBrowser);
          assert.ok(activeBrowser <= Math.floor(hostCores / 4), `browser shards exceeded ${Math.floor(hostCores / 4)} on ${hostCores}-core host (saw ${activeBrowser})`);
        } else if (isLoad) {
          assert.equal(activeBrowser, 0, `load shard overlapped browser shard on ${hostCores}-core host`);
          activeLoad++;
        } else {
          assert.equal(activeBrowser, 0, `regular shard ${index} overlapped browser shard on ${hostCores}-core host`);
          activeRegular++;
          peakRegular = Math.max(peakRegular, activeRegular);
        }
        try { await new Promise(resolve => setTimeout(resolve, 35)); }
        finally {
          if (isBrowser) activeBrowser--;
          else if (isLoad) activeLoad--;
          else activeRegular--;
        }
      },
    });
    assert.equal(peakBrowser, Math.floor(hostCores / 4), `expected peak browser concurrency ${Math.floor(hostCores / 4)} on ${hostCores}-core host`);
    assert.ok(peakRegular >= 2, `regular shards still run concurrently when no browser shard is active (saw ${peakRegular})`);
  }

  // 2. catalogHosts requests >= 4 CPUs on run-e2e even when a host reports fewer than 4 cores,
  //    and forwards the remote e2e container's [cpu] load/cores line to onLog for TrialRun.cpu.
  const requests: { verb: string; cpus: number }[] = [], logs: string[] = [];
  const run: ChildRun = async (command, args) => {
    if (command === 'ssh' && args.includes('-G')) return 'hostname box\nuser gy-compute\n';
    if (command === 'ssh' && (args.includes('-fNM') || args.includes('-O'))) return '';
    if (command === 'docker' && args[0] === 'image' && args[1] === 'inspect') return `sha256:${'a'.repeat(64)}`;
    if (command === 'docker' && args[0] === 'images') return '';
    if (command === 'git') return 'a'.repeat(40);
    if (command === 'ssh' && args.at(-1)?.startsWith('prepare-run ')) return 'run trial-cat00001';
    if (command === 'ssh' && args.at(-1)?.startsWith('clean ')) return '';
    if (command === 'sh' && args[0] === '-c') {
      const script = args[1] ?? '';
      const payloadMatch = /printf '%s' '([^']+)'/.exec(script);
      const verbMatch = /'(run-e2e [^']+)'/.exec(script);
      if (payloadMatch && verbMatch) {
        const body = JSON.parse(payloadMatch[1]!) as { cpus: number; nonce?: string };
        requests.push({ verb: verbMatch[1]!, cpus: body.cpus });
        const record = JSON.stringify({ proof: 'e2e:alpha', case: 'alpha', executed: 1, failed: 0 });
        return `[cpu] e2e (alpha): load 1.5 / 8 cores\n${body.nonce ? `mainworks-verdict:${body.nonce} ${JSON.stringify({ status: 0, records: `${record}\n` })}\n` : ''}`;
      }
    }
    return '';
  };
  const catalog = await catalogHosts({
    root: repository,
    commit: 'a'.repeat(40),
    image: 'mainworks-trial:local',
    hosts: ['gy-compute@box'],
    deadline: Date.now() + 30_000,
    run,
    read: async () => [reading('local', 2, 0), reading('gy-compute@box', 2, 0)],
    onLog: line => logs.push(line),
  });
  try {
    const cases = await catalog.run('gy-compute@box', 1, ['e2e:alpha']);
    assert.equal(requests.length, 1);
    assert.ok(requests[0]!.cpus >= 4, `catalogHosts must request >= 4 CPUs for run-e2e, got ${requests[0]!.cpus}`);
    assert.equal(cases[0]?.executed, 1);
    assert.ok(logs.some(line => line === '[cpu] [gy-compute@box] e2e (alpha): load 1.5 / 8 cores'),
      `catalogHosts must forward remote e2e [cpu] load/cores line to onLog: ${JSON.stringify(logs)}`);
  } finally {
    await catalog.close();
  }
});

test(`${proof} — each trial records the load and core count its e2e step saw on both pass and failure, accepted by merge-record`, { timeout: 120_000 }, async () => {
  const tests = ['tests/unit.test.ts'];
  const { root, sha } = await shardRepository('gy-4929-e2e-result', tests, {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module', scripts: { build: 'true' } }),
    'graphyard.json': JSON.stringify({
      delivery: {
        mode: 'local',
        applications: [{ id: 'app', kind: 'static', directory: 'public', build: null }],
        mergeGate: { perCandidate: [], preMerge: [{ check: 'test', command: 'node scripts/tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } }] },
      },
    }),
    'public/index.html': 'ok\n',
    'scripts/select.mjs': `console.log(${JSON.stringify(tests.join('\n'))});\n`,
    'e2e/cases/pass-case.json': JSON.stringify({ id: 'pass-case', title: 'Passing e2e case', tags: ['api'], target: 'any', required: false, steps: [{ kind: 'command', name: 'pass', run: 'true', timeoutSeconds: 30 }] }),
    'e2e/cases/fail-case.json': JSON.stringify({ id: 'fail-case', title: 'Failing e2e case', tags: ['api'], target: 'any', required: false, steps: [{ kind: 'command', name: 'fail', run: 'exit 3', timeoutSeconds: 30 }] }),
  });

  const run: ChildRun = async (command, args, options) => {
    if (command === 'npm') return '';
    const script = args.at(-1) ?? '';
    if (command === 'node' && script.endsWith('run.mjs')) {
      await writeFile(script, (await readFile(script, 'utf8')).replaceAll(trialHarness, repository));
      return defaultChildRun(command, ['--import', 'tsx', script], { ...options, cwd: repository, wrapper: undefined });
    }
    if (command === 'node' && args[0] === 'scripts/select.mjs') return tests.join('\n');
    if (command === 'node' && args[0] === 'scripts/tests.mjs') return defaultChildRun(command, args, { ...options, wrapper: undefined });
    return defaultChildRun(command, args, options);
  };

  // 1. Passing e2e step: trial result records e2e load and cores in TrialRun.cpu,
  //    keeps TrialE2eCase shape clean, and mergeRecordBodySchema accepts the verdict event.
  const passed = await runTrial({
    root, base: await temporaryDirectory('gy-4929-pass-base'), mergeSha: sha, changedFiles: tests,
    timeoutMs: 90_000, cores: 2, run, retries: 0, secretScan: false,
    e2eProofs: ['e2e:pass-case'], remote: { hosts: [] },
  });
  assert.equal(passed.build, 'pass', passed.logTail);
  const passEntry = passed.e2e?.find(entry => entry.case === 'pass-case');
  assert.deepEqual(passEntry, { proof: 'e2e:pass-case', case: 'pass-case', executed: 1, failed: 0 });
  const passCpuLine = (passed.cpu ?? []).find(line => line.includes('e2e (pass-case):'));
  assert.ok(passCpuLine && /load \d+\.\d+ \/ \d+ cores/.test(passCpuLine),
    `trial cpu lines must record pass-case's real load and cores: ${JSON.stringify(passed.cpu)}`);
  const recordedCores = Number(/\/ (\d+) cores/.exec(passCpuLine)![1]);
  assert.equal(recordedCores, availableParallelism(), `e2e cpu line must record actual available cores (${availableParallelism()}), not coordinator share 2`);

  const parsed = mergeRecordBodySchema.parse({
    kind: 'trial', head: sha, baseTip: sha, mergeSha: sha, outcome: 'verdict', build: 'pass',
    tests: passed.tests, files: [], proofs: { 'e2e:pass-case': { executed: 1, failed: 0 } },
    durationMs: passed.durationMs, attempts: [],
    e2e: passed.e2e!.map(({ output: _o, screenshot: _s, ...rest }) => rest),
    cpu: passed.cpu,
  });
  assert.equal(parsed.kind, 'trial');

  // 2. Failing e2e step: trial result still records e2e load and cores in TrialRun.cpu so a starved step is visible.
  const failed = await runTrial({
    root, base: await temporaryDirectory('gy-4929-fail-base'), mergeSha: sha, changedFiles: tests,
    timeoutMs: 90_000, cores: 2, run, retries: 0, secretScan: false,
    e2eProofs: ['e2e:fail-case'], remote: { hosts: [] },
  });
  const failEntry = failed.e2e?.find(entry => entry.case === 'fail-case');
  assert.ok(failEntry, `expected fail-case in trial.e2e: ${JSON.stringify(failed.e2e)}`);
  assert.equal(failEntry.failed, 1);
  assert.ok((failed.cpu ?? []).some(line => line.includes('e2e (fail-case):') && /load \d+\.\d+ \/ \d+ cores/.test(line)),
    `failing trial cpu lines must include fail-case load and cores: ${JSON.stringify(failed.cpu)}`);
});
