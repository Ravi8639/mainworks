import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fakeHosts } from './helpers/fake-hosts.js';

const proof = 'integration:build-machine-slice-yields-cpu';

test(`${proof} — preparation persists the build user's slice weight, repairs its removal, and fails if systemd refuses it`, async () => {
  const hosts = await fakeHosts('build-slice', [{ name: 'box' }]);
  const dropin = join(hosts.host('box'), 'etc/systemd/system/user-1001.slice.d/50-mainworks-compute.conf');
  assert.equal(await readFile(dropin, 'utf8'), '[Slice]\nCPUWeight=20\n');
  assert.match(await readFile(join(hosts.host('box'), 'log'), 'utf8'), /systemctl daemon-reload/);
  assert.match(await readFile(join(hosts.host('box'), 'log'), 'utf8'), /systemctl set-property --runtime user-1001.slice CPUWeight=20/);
  await rm(dropin);
  await hosts.prepare('box');
  assert.equal(await readFile(dropin, 'utf8'), '[Slice]\nCPUWeight=20\n');
  await writeFile(join(hosts.host('box'), 'systemctl-refuse'), 'systemd refused write');
  await assert.rejects(hosts.prepare('box'), /systemd refused write/);
});

test(`${proof} — the installed probe, recorded readings and status report the slice; old helpers keep working and the repair command reapplies preparation`, async t => {
  const { defaultChildRun } = await import('../src/child-runner.js');
  const { addHost, probeHost, readHostReadings } = await import('../src/hosts.js');
  const { hostShimVerbs, missingTrialVerbs } = await import('../src/host-shim.js');
  const { outdatedShimAttention } = await import('../src/merge-writer/remote-shards.js');
  const { encodeLoopHosts, loopHosts } = await import('../src/model/loop-presence.js');
  const { patchEnv } = await import('./helpers/env.js');
  const { main } = await import('../src/cli/index.js');
  const hosts = await fakeHosts('slice-probe', [{ name: 'box', owner: true }]);
  await hosts.prepare('box');
  const home = join(hosts.root, 'operator');
  await mkdir(join(home, '.ssh'), { recursive: true });
  await writeFile(join(home, '.ssh/id_ed25519.pub'), hosts.publicKey);
  patchEnv({ HOME: home, PATH: `${hosts.bin}:${process.env.PATH}`, GRAPHYARD_CONFIG_HOME: join(hosts.root, 'config'), GRAPHYARD_PROBE_SAMPLE_SECONDS: '0' }, t);
  const file = join(hosts.root, 'config/hosts.json');
  const run = defaultChildRun;
  await addHost('gy-compute@box', { file, run });
  const probe = await probeHost('gy-compute@box', run);
  assert.equal(probe.ok && probe.sliceCpuWeight, 20);
  const weight = join(hosts.host('box'), 'sys/fs/cgroup/user.slice/user-1001.slice/cpu.weight');
  // Restoring the default kernel weight models an existing host not yet prepared with this release.
  await writeFile(weight, '100\n');
  let readings = await readHostReadings([], { file, run, local: 'box' });
  let remote = readings.filter(reading => !reading.local);
  assert.equal(remote[0]?.away, false, 'missing weight never removes compute capacity');
  let attention = outdatedShimAttention(loopHosts(encodeLoopHosts(remote))!);
  assert.equal(attention.length, 1);
  assert.match(attention[0]!.text, /box:.*CPU.*mainworks host add .*@box --prepare/);
  // Real CLI entrypoint, not a call to the preparation helper alone.
  await main(['host', 'add', 'vish@box', '--prepare']);
  const repaired = await probeHost('gy-compute@box', run);
  assert.equal(repaired.ok && repaired.sliceCpuWeight, 20);
  readings = await readHostReadings(readings, { file, run });
  remote = readings.filter(reading => !reading.local);
  attention = outdatedShimAttention(loopHosts(encodeLoopHosts(remote))!);
  assert.equal(attention.some(line => /CPU slice/.test(line.text)), false, 'repair clears the notice');
  // The real status entrypoint consumes the daemon's measured readings.
  const { masterStatusReport } = await import('../src/cli/master-status.js');
  const { emptyDaemonState, writeDaemonState } = await import('../src/daemon/state.js');
  const { loopConfig } = await import('./helpers/loop-fixture.js');
  const { gitRepo } = await import('./helpers/git-repo.js');
  const { root } = await gitRepo({ root: join(hosts.root, 'repo') });
  const config = loopConfig({ credentialFile: join(hosts.root, 'coordinator.token') });
  const state = emptyDaemonState(config);
  const status = async () => {
    state.hosts = await readHostReadings(state.hosts, { file, run, local: 'box' });
    await writeDaemonState(config, state);
    return masterStatusReport(root, config, async () => ({ work: [], now: new Date().toISOString() }), async () => '') as Promise<{ attention: { text: string }[] }>;
  };
  await writeFile(weight, '100\n');
  assert.equal((await status()).attention.filter(line => /box:.*CPU slice/.test(line.text)).length, 1);
  await hosts.prepare('box');
  assert.equal((await status()).attention.filter(line => /box:.*CPU slice/.test(line.text)).length, 0);
  const oldVerbs = hostShimVerbs.filter(verb => verb !== 'probe:3');
  assert.deepEqual(missingTrialVerbs({ shim: null, verbs: oldVerbs }), []);
  const older = await probeHost('gy-compute@box', async (command, args, options) => String(await run(command, args, options)).replace(/ probe:3/g, '').replace(/^slice-cpu-weight .*\n/gm, ''));
  assert.equal(older.ok, true, 'older helper still answers and is ready');
  assert.equal(older.sliceCpuWeight, undefined, 'absent measurement is not invented');
});

test(`${proof} — on a cgroup-v2 host the prepared build user saturates one CPU while the factory answers within 5 s and reconciles within 10 s`, { timeout: 420_000 }, async t => {
  const { buildSliceHost } = await import('./helpers/build-slice-host.js');
  const { withDatabase } = await import('./helpers/postgres.js');
  const { until } = await import('./helpers/until.js');
  const { api } = await import('./helpers/api.js');
  const host = await buildSliceHost(t);
  assert.equal(await host.weight(), 20, 'real kernel slice weight after preparation');
  await host.reboot();
  await until(async () => await host.weight().catch(() => 0) === 20, 'persistent drop-in reapplied after reboot', 15_000, 100);
  const { hostShimDigest } = await import('../src/host-shim.js');
  const { parseHostProbe } = await import('../src/hosts.js');
  const probe = await host.exec(['sudo', '-H', '-u', 'gy-compute', 'env', 'SSH_ORIGINAL_COMMAND=probe', 'GRAPHYARD_PROBE_SAMPLE_SECONDS=0', `/usr/local/bin/graphyard-host-shim-${hostShimDigest}`]);
  assert.equal(parseHostProbe(probe)?.sliceCpuWeight, 20, 'installed helper reads the kernel value');
  const store = await withDatabase('slice-cpu');
  t.after(() => store.close());
  const token = 'slice-test-' + 'a'.repeat(32);
  await writeFile(join(host.root, 'server.mjs'), `
import { main } from '/workspace/src/server/main.ts';
import { writeFileSync } from 'node:fs';
process.env.DATABASE_URL = ${JSON.stringify(store.pool.options.connectionString)};
process.env.MAINWORKS_PRINCIPALS = ${JSON.stringify(JSON.stringify([{ id: 'test-admin', role: 'admin', token }]))};
process.env.HOST = '127.0.0.1';
const instance = await main({port: 0});
writeFileSync('/fixture/server-url', 'http://127.0.0.1:' + instance.http.address().port);
`);
  const cpu = /^Cpus_allowed_list:\s*(\d+)/m.exec(await host.exec(['cat', '/proc/self/status']))![1]!;
  await host.exec(['systemd-run', '--unit=factory-server', '-p', `CPUAffinity=${cpu}`, '-p', 'WorkingDirectory=/workspace',
    '/usr/local/bin/node', '--import', '/workspace/node_modules/tsx/dist/loader.mjs', '/fixture/server.mjs']);
  await until(async () => !!(await readFile(join(host.root, 'server-url'), 'utf8').catch(() => '')), 'real factory server starts', 30_000, 100);
  const url = await readFile(join(host.root, 'server-url'), 'utf8');
  await host.exec(['systemd-run', '--unit=build-load', `--slice=user-${host.uid}.slice`, '--uid=gy-compute', '-p', `CPUAffinity=${cpu}`, '-p', 'RuntimeMaxSec=90',
    '/bin/sh', '-c', 'for i in $(seq 16); do sh -c "while :; do :; done" & done; wait']);
  const pid = (await host.exec(['systemctl', 'show', 'build-load.service', '-p', 'MainPID', '--value'])).trim();
  assert.match(await host.exec(['cat', `/proc/${pid}/status`]), new RegExp(`Uid:\\s+${host.uid}\\s+${host.uid}`));
  assert.match(await host.exec(['cat', `/proc/${pid}/cgroup`]), new RegExp(`/user.slice/user-${host.uid}.slice/`));
  assert.equal(await host.weight(), 20);
  const usage = async () => Number(/^usage_usec (\d+)/m.exec(await host.exec(['cat', `/sys/fs/cgroup/user.slice/user-${host.uid}.slice/build-load.service/cpu.stat`]))![1]);
  const before = await usage(), started = Date.now();
  for (let i = 0; i < 3; i++) {
    const from = performance.now();
    const response = await api(url, token, 'status', { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    assert.ok(performance.now() - from < 5_000, 'request bound under active contention');
  }
  let tick: { at: string; ms: number } | undefined;
  await until(async () => {
    tick = (await api(url, token, 'slowest-query', { signal: AbortSignal.timeout(5_000) })).body.lastReconcile;
    return !!tick && Date.parse(tick.at) >= started;
  }, 'a fresh reconciliation completes while the burn is still running', 15_000, 200);
  assert.ok(tick!.ms < 10_000, `reconciliation took ${tick!.ms} ms`);
  assert.equal((await host.exec(['systemctl', 'is-active', 'build-load'])).trim(), 'active');
  assert.ok((await usage()) - before > 100_000, 'the build user actually consumed CPU during the measurements');
  await host.exec(['systemctl', 'stop', 'build-load']);
  assert.equal(await host.weight(), 20, 'stopping a workload keeps the user slice policy');
});
