import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessWorkers, startupOn, type HeadlessWorkers } from './helpers/headless-workers.js';
import { loopEffects, loopState } from './helpers/loop-fixture.js';
import { launchCooldownAttention } from '../src/cli/master-status.js';
import { checkAccountLive } from '../src/fleet.js';
import { daemonEffects } from '../src/daemon/effects-production.js';
import { loadMasterConfig } from '../src/master/config.js';
import { workerRunHandle } from '../src/master/dispatch.js';
import { workerLaunchHealth } from '../src/daemon/worker-launch-health.js';
import { itemFailures } from '../src/daemon/repeated-failure.js';
import { liveRun } from '../src/runner/registry.js';
import { coordinationSnapshot, type CoordinationRounds } from '../src/server/work-view.js';
import { runCycle, type Cycle } from '../src/daemon/cycle.js';
import type { DaemonState } from '../src/daemon/state.js';
import type { MasterConfig } from '../src/master/profiles.js';
import type { Work } from '../src/model.js';

// GY-5069: in 6 h, 112 attempts ended with the agent exiting code 0 or 1 while its lease was live, on four
// items, and each was charged to the item. A session that ends within two minutes of launch with no commit
// and no Mainworks call is a launch failure of its account on its host instead.
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const admin = { id: 'fixture-admin', role: 'admin' as const }, coordinator = { id: 'graphyard-master', role: 'coordinator' as const };
const minutes = (from: number, until: string) => Math.round((Date.parse(until) - from) / 60_000);

async function createItem(workers: HeadlessWorkers, title: string) {
  const created = await workers.api(admin, 'POST', 'work', {
    title, why: 'Launch faults must not count against work.', simplest: 'Cool the account.', type: 'chore', priority: 1,
    criteria: [{ id: 'AC-1', text: 'The worker submits its change.', proofs: ['e2e:create-work-item'] }], policy: { checks: ['test'], review: false },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const ready = await workers.api(admin, 'POST', `work/${created.body.id}/ready`, { reason: 'Exercise quick exits' });
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  return workers.stored(created.body.id);
}

/** One attempt on `account` through the real dispatch and `watch` supervisor: its runtime starts, then ends as its stub says once released. */
async function attempt(workers: HeadlessWorkers, work: Work, account: string) {
  const launched = await workers.dispatch(work, startupOn(name => name === account ? join(workers.homes.get(account)!, 'started.json') : null), { accounts: [account] });
  // The loop records the launch's initial head and runtime start on the session, as daemon/cycle.ts does.
  const profile = (await loadMasterConfig(workers.root)).workers[0]!;
  const handle = (outcome: string | null) => ({ ...workerRunHandle(work, profile, workers.hostId, { epoch: launched.epoch, run: launched.run!, runtime: launched.runtime!, account, outcome }),
    initialHead: launched.initialHead, runtimeStartedAt: launched.runtimeStartedAt });
  const recorded = await workers.api(coordinator, 'POST', `work/${work.id}/session`, handle(null));
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  await writeFile(join(workers.homes.get(account)!, 'release'), '');
  let item = await workers.stored(work.id);
  for (let n = 0; n < 2000 && (item.lease || liveRun(workers.agentName)); n++) { await new Promise(resolve => setTimeout(resolve, 15)); item = await workers.stored(work.id); }
  assert.equal(item.lease, null, 'the supervisor ended the attempt');
  const finished = await workers.api(coordinator, 'POST', `work/${work.id}/session`, handle('the agent process exited'));
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  const ended = coordinationSnapshot({ work: [await workers.stored(work.id)] }).work[0]!;
  return { item: ended, session: ended.sessions!.find(session => session.id === `${profile.principal}:${launched.epoch}`)!, epoch: launched.epoch };
}

async function fixture(label: string, accounts: { name: string; kind: string; afterWait?: string }[]) {
  const workers = await headlessWorkers(label, 120, `quick-${label}`, false);
  await workers.configure(accounts.map(account => ({ ...account, ...account.afterWait ? { wait: true } : {}, smokePass: true })));
  const config = await loadMasterConfig(workers.root), state = loopState(config);
  const health = async (item: Work, session: NonNullable<Work['sessions']>[number], clock = Date.now()) => {
    const effects = daemonEffects(workers.root, config, { snapshot: async () => ({ work: [item], now: new Date().toISOString() }), mutate: async () => { throw new Error('unexpected mutation'); } });
    return workerLaunchHealth({ config, state, effects, clock } as Cycle, item, session);
  };
  return { workers, config, state, health };
}

/** The loop's next cycle relaunches the item, on `healthy` among the accounts it did not exclude: returns those it excluded and the runtime the new attempt ran on. */
async function relaunch(workers: HeadlessWorkers, config: MasterConfig, state: DaemonState, item: Work, healthy: string) {
  let excluded: string[] = [], ran: string | null = null;
  const snapshot = async () => ({ work: [await workers.stored(item.id)], now: new Date().toISOString() });
  const production = daemonEffects(workers.root, config, { snapshot, mutate: async () => { throw new Error('unexpected mutation'); } });
  await runCycle(config, state, loopEffects({
    snapshot, registry: production.registry, sessionScreen: production.sessionScreen, sessionAccount: production.sessionAccount, worktreeState: production.worktreeState,
    recordSession: async (work, handle) => { const result = await workers.api(coordinator, 'POST', `work/${work.id}/session`, handle); assert.equal(result.status, 200, JSON.stringify(result.body)); },
    dispatch: async (_work, _profile, _agents, _snapshot, options) => {
      excluded = [...options?.exclude ?? []];
      assert.ok(!excluded.includes(healthy));
      const next = await workers.dispatch(await workers.stored(item.id), startupOn(), { accounts: [healthy] });
      ran = next.runtime ?? null;
      await workers.submitted(item.id, next.epoch);
      return next;
    },
  }));
  return { excluded, ran };
}

test('unit:quick-exit-cools-account — a quick exit 0 and a quick exit 1 with no commit and no CLI call cool the account on its host, charge no strike and relaunch elsewhere; lead status names each', { timeout: 300_000 }, async () => {
  const { workers, config, state, health } = await fixture('cools', [
    { name: 'quick-zero', kind: 'claude', afterWait: `console.log('Nothing to do here.'); process.exit(0);` },
    { name: 'quick-one', kind: 'codex', afterWait: `console.error('TypeError: cannot read properties of undefined'); process.exit(1);` },
    { name: 'next', kind: 'cursor' },
  ]);
  try {
    for (const [account, code, said] of [['quick-zero', 'code 0', 'Nothing to do here.'], ['quick-one', 'code 1', 'TypeError: cannot read properties of undefined']] as const) {
      const work = await createItem(workers, `Quick ${code}`);
      const ended = await attempt(workers, work, account);
      const now = Date.now();
      const reason = await health(ended.item, ended.session, now);
      assert.match(reason ?? '', new RegExp(`${ended.item.key} epoch ${ended.epoch}: the \\w+ session on ${account} ended \\d+s after launch \\(${code}\\) with no commit and no Mainworks call; it last said: .*${said}`));
      const cooled = state.launchCooldowns[`${account}@${workers.hostId}`];
      assert.ok(cooled, JSON.stringify(state.launchCooldowns));
      assert.equal(minutes(now, cooled.until), 15, 'the account is cooled down on the host for 15 minutes');
      assert.deepEqual(itemFailures(ended.item, state.actions), [], 'the attempt ends without a strike');
      assert.deepEqual(state.launchBackoff, {}, 'the item is not backed off');
      // AC-3: lead status names the cooled account and host, with its reason and end time.
      const line = launchCooldownAttention(state, now).find(entry => entry.subject === `account ${account} on ${workers.hostId}`);
      assert.ok(line, JSON.stringify(launchCooldownAttention(state, now)));
      assert.ok(line.text.includes(cooled.until) && line.text.includes(said), line.text);
      const next = await relaunch(workers, config, state, ended.item, 'next');
      assert.ok(next.excluded.includes(account), `the loop keeps ${account} off this host: ${JSON.stringify(next.excluded)}`);
      assert.notEqual(next.ran, ended.session.runtime, 'the item is relaunched on another account');
    }
    assert.deepEqual(launchCooldownAttention(state, Date.now() + 16 * 60_000), [], 'the cooldown ends after 15 minutes');
  } finally { await workers.stop(); }
});

test('unit:quick-exit-cools-account — a session that calls the CLI, commits or runs past two minutes is unaffected; three launch failures in an hour mark the account broken until its live check passes', { timeout: 300_000 }, async () => {
  const { workers, state, health } = await fixture('broken', [
    { name: 'calls-cli', kind: 'claude', afterWait: `try { execFileSync(process.execPath, [${JSON.stringify(launcher)}, 'status', process.argv.join(' ').match(/GY-\\d+/)[0]], { stdio: 'ignore' }); } catch {} process.exit(1);` },
    { name: 'commits', kind: 'claude', afterWait: `fs.writeFileSync('early.txt', 'x'); execFileSync('git', ['add', '-A']); execFileSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@example.invalid', 'commit', '-qm', 'early']); process.exit(1);` },
    { name: 'flaky', kind: 'codex', afterWait: `console.error('panic: runtime failed to start its model client'); process.exit(1);` },
  ]);
  try {
    for (const account of ['calls-cli', 'commits']) {
      const ended = await attempt(workers, await createItem(workers, `Unaffected ${account}`), account);
      const reason = await health(ended.item, ended.session);
      assert.doesNotMatch(reason ?? '', /no Mainworks call/, `${account}: ${reason}`);
      assert.deepEqual(state.launchCooldowns, {}, `${account} is not cooled`);
    }
    // A session that ran past two minutes before the same ending is unaffected too.
    const long = await attempt(workers, await createItem(workers, 'Unaffected long run'), 'flaky');
    const started = new Date(Date.parse((long.item as Work & CoordinationRounds).attemptEnd!.endedAt!) - 3 * 60_000).toISOString();
    await health(long.item, { ...long.session, startedAt: started, runtimeStartedAt: started });
    assert.deepEqual(state.launchCooldowns, {}, 'a session past two minutes is not cooled');

    for (let n = 1; n <= 3; n++) {
      const ended = await attempt(workers, await createItem(workers, `Flaky ${n}`), 'flaky');
      await health(ended.item, ended.session);
      assert.equal(state.launchCooldowns[`flaky@${workers.hostId}`]!.failures.length, n);
      const account = (await workers.registry.snapshot(workers.hostId)).accounts.find(entry => entry.name === 'flaky')!;
      assert.equal(account.quota === 'broken', n === 3, `after ${n} launch failures: ${account.quota}`);
      if (n === 3) assert.match(account.reason ?? '', /panic: runtime failed to start its model client/, 'the last output is the reason');
      await health(ended.item, ended.session);
      assert.equal(state.launchCooldowns[`flaky@${workers.hostId}`]!.failures.length, n, 'a later cycle does not count the same attempt again');
    }
    const doc = await workers.registry.document(coordinator);
    const flaky = doc.accounts.find(entry => entry.name === 'flaky')!;
    const quota = await checkAccountLive(flaky, doc.runtimes.find(runtime => runtime.name === flaky.runtime)!);
    assert.equal(quota.state, 'available', 'its live check passes');
    await workers.registry.observe(coordinator, { host: workers.hostId, observations: [{ account: flaky.name, quota }] }, crypto.randomUUID());
    assert.equal((await workers.registry.snapshot(workers.hostId)).accounts.find(entry => entry.name === 'flaky')!.quota, 'available', 'a passing live check clears broken');
  } finally { await workers.stop(); }
});
