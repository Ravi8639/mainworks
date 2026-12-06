import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../../src/child-runner.js';
import { heavyTrial } from '../../src/daemon/cycle-merge-writer.js';
import { slotHolders, slotsDirectoryVariable, writeMachines } from '../../src/master/verification-slots.js';
import { runTrial } from '../../src/merge-writer/trial.js';
import { readShardHosts } from '../../src/merge-writer/remote-shards.js';
import { shardHosts, shardRepository } from './shard-hosts.js';
import { temporaryDirectory } from './temp-dirs.js';
import { patchEnv } from './env.js';
import { plannerCycleFixture, plannerMasterStatus } from './planner-fixture.js';
import { mergeGateConfigFixture } from './merge-writer-cycle.js';
import { until } from './until.js';

// The optional barrier holds only the waiting trials' remote writes, after their real build.
export async function idleHostSlotsWorkload(t: TestContext, holdWaitingWrites = false) {
  const image = 'mainworks-trial:idle-slots', host = 'gy-compute@host-a';
  const hosts = await shardHosts('idle-slots', ['host-a'], { [image]: `sha256:${'abcd'.repeat(16)}` });
  const slots = join(hosts.root, 'slots'), events = join(hosts.root, 'events'), localGo = join(hosts.root, 'local-go'), remoteGo = join(hosts.root, 'remote-go'), originalsGo = join(hosts.root, 'originals-go');
  await mkdir(slots);
  const machines = [
    { name: 'lead', local: true, away: false, cores: 12, busy: 0, celsius: 40 },
    { name: host, away: false, cores: 12, busy: 0, celsius: 40 },
  ];
  writeMachines(slots, machines);
  const npm = join(hosts.root, 'hosts/host-a/bin/npm');
  await writeFile(npm, '#!/bin/sh\nif [ "$1" = run ] && [ "$2" = build ]; then exec sh scripts/build.mjs; fi\nexit 0\n'); await chmod(npm, 0o755);
  const run: ChildRun = async (command, args, options) => {
    const env = { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}`, GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' };
    if (command === 'npm') return args[1] === 'build' ? defaultChildRun('sh', ['scripts/build.mjs'], { ...options, env, wrapper: undefined }) : '';
    return defaultChildRun(command, args, { ...options, env, ...(command === 'sh' && args[0]?.startsWith('scripts/') ? { wrapper: undefined } : {}) });
  };
  const read = async (names: readonly string[]) => (await readShardHosts(names, run, 12)).map(r => ({ ...r, cores: 12, busy: 0, steal: 0, celsius: 40, away: false }));
  const repos = await Promise.all(['GY-1', 'GY-2', 'GY-3', 'GY-4'].map(async (key, index) => {
    const checks = index < 2 ? [
      { check: 'test', command: 'sh scripts/tests.mjs', selection: { command: 'sh scripts/select.mjs' } },
      { check: 'after', command: 'sh scripts/after.mjs' },
    ] : [{ check: 'after', command: 'sh scripts/after.mjs' }];
    return shardRepository(`idle-${key}`, [], {
      'package.json': JSON.stringify({ name: `idle-${key}`, scripts: { build: 'sh scripts/build.mjs', test: 'sh scripts/tests.mjs' } }),
      'package-lock.json': JSON.stringify({ name: `idle-${key}`, lockfileVersion: 3, packages: {} }),
      'graphyard.json': mergeGateConfigFixture(checks),
      'scripts/build.mjs': 'printf built > built.marker\n',
      'scripts/select.mjs': 'printf "tests/local-docker.test.ts\\n"\n',
      'tests/local-docker.test.ts': '// docker: local-only workload\n',
      'scripts/tests.mjs': `while [ $# -gt 0 ]; do case "$1" in --durations) records="$2"; shift 2;; *) shift;; esac; done\nprintf '${key} local\\n' >> '${events}'\nwhile [ ! -e '${localGo}' ]; do sleep 0.02; done\nprintf '{"file":"tests/local-docker.test.ts","passed":true,"durationMs":1}\\n' > "$records"\n`,
      'scripts/after.mjs': `test -f built.marker || exit 9\n${index >= 2 && holdWaitingWrites ? `while [ ! -e '${localGo}' ]; do sleep 0.02; done\n` : ''}printf '${key} remote\\n' >> '${events}'\nwhile [ ! -e '${index < 2 ? originalsGo : remoteGo}' ]; do sleep 0.02; done\nprintf done > '${join(hosts.root, `${key}-done`)}'\n`,
    });
  }));
  const base = await temporaryDirectory('idle-slots-base');
  const f = await plannerCycleFixture({ label: 'idle-slots-loop', start: Date.now(), workers: 0, withPlanner: false });
  f.state.hosts = machines.map(m => ({ host: m.name, local: m.local, away: false, cores: m.cores, busy: 0, runs: 0, celsius: 40, steal: 0 }));
  const restore = patchEnv({ [slotsDirectoryVariable]: slots, GRAPHYARD_TRIAL_IMAGE: image, GRAPHYARD_VERIFICATION_POLL_MS: '1000' });
  const flights = f.state.mergeWriter.inFlights = [] as NonNullable<typeof f.state.mergeWriter.inFlights>;
  const jobs: Promise<Awaited<ReturnType<typeof runTrial>>>[] = [];
  const launch = (index: number) => {
    const key = `GY-${index + 1}`, repo = repos[index]!;
    const flight = { key, id: key, head: repo.sha, startedAt: new Date().toISOString(), step: 'starting', stepStartedAt: new Date().toISOString() };
    flights.push(flight);
    const step = (value: string) => { flight.step = value; flight.stepStartedAt = new Date().toISOString(); };
    const job = heavyTrial(key, step, undefined, trialHost => runTrial({ root: repo.root, base, mergeSha: repo.sha, key, changedFiles: ['src/index.ts'], timeoutMs: 55 * 60_000, run, cores: 12, secretScan: false, trialHost, slotsDirectory: slots, onStep: step, remote: { hosts: [host], read } }));
    job.catch(() => {}); jobs.push(job); return job;
  };
  const lines = async () => existsSync(events) ? (await readFile(events, 'utf8')).split('\n') : [];
  try {
    launch(0); launch(1);
    let early: Awaited<ReturnType<typeof runTrial>> | Error | undefined;
    for (const job of jobs) void job.then(result => { early = result; }, error => { early = error; });
    await until(async () => { if (early) throw early instanceof Error ? early : new Error('trial ended before local step: ' + early.logTail); return (await lines()).filter(line => line.endsWith(' local')).length === 2; }, 'two real trials are running local-only steps', 90_000, 30);
    launch(2); launch(3);
    await until(() => flights.slice(2).every(flight => flight.step.includes('waiting for a host heavy-job slot')), 'two trials wait for the occupied host', 10_000, 20);
    await f.cycle();
    assert.equal((await plannerMasterStatus(f.config, f.state, [])).stallAlarm, null);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(6 * 60_000); f.advance(6);
    await f.cycle();
    const report = await plannerMasterStatus(f.config, f.state, []);
    assert.match(report.stallAlarm ?? '', /host-a/, 'idle host is a stall alarm');
    for (const key of ['GY-1', 'GY-2', 'GY-3', 'GY-4']) assert.ok(report.stallAlarm?.includes(key), `alarm names ${key}`);
    assert.match(report.stallAlarm!, /local-only/);
    t.mock.timers.reset();
    await until(async () => { const written = await lines(); return ['GY-3 remote', 'GY-4 remote'].every(line => written.includes(line)); }, 'waiting trials start within the cycle', 10_000, 20);
    f.state.hosts[1]!.runs = 1;
    await f.cycle();
    assert.equal((await plannerMasterStatus(f.config, f.state, [])).stallAlarm, null, 'first cycle with a host shard clears the alarm');
    await writeFile(localGo, '');
    await new Promise(done => setTimeout(done, 100));
    assert.ok(!(await lines()).some(line => /^GY-[12] remote$/.test(line)), 'original holders cannot run on a full host');
    await writeFile(remoteGo, '');
    await until(async () => { const written = await lines(); return ['GY-1 remote', 'GY-2 remote'].every(line => written.includes(line)); }, 'original holders resume on the host', 30_000, 20);
    assert.deepEqual(slotHolders(slots).filter(holder => holder.host === 'host-a').map(holder => holder.label).sort(), ['test merge GY-1', 'test merge GY-2'], 'both original holders retook host slots before their host writes');
    await writeFile(originalsGo, '');
    const results = await Promise.all(jobs);
    for (const result of results) { assert.equal(result.build, 'pass', result.logTail); assert.deepEqual(result.tests.failed, [], result.logTail); }
    for (const key of ['GY-1', 'GY-2', 'GY-3', 'GY-4']) assert.ok(existsSync(join(hosts.root, `${key}-done`)), `${key} completed its host step`);
    assert.deepEqual(slotHolders(slots), []);
  } finally {
    t.mock.timers.reset();
    await writeFile(localGo, ''); await writeFile(remoteGo, ''); await writeFile(originalsGo, '');
    await Promise.allSettled(jobs); restore();
  }
}
