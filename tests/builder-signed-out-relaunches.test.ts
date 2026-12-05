import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { headlessWorkers, startupOn, type HeadlessWorkers } from './helpers/headless-workers.js';
import { loggedOutAttention } from '../src/cli/master-status.js';
import { checkAccountLive } from '../src/fleet.js';
import { runLogTail } from '../src/headless-session.js';
import { loadMasterConfig } from '../src/master/config.js';
import { workerLaunchHealth } from '../src/daemon/worker-launch-health.js';
import { itemFailures } from '../src/daemon/repeated-failure.js';
import { loopState, loopEffects } from './helpers/loop-fixture.js';
import type { Cycle } from '../src/daemon/cycle.js';

async function createItem(workers: HeadlessWorkers, title: string) {
  const admin = { id: 'fixture-admin', role: 'admin' as const };
  const created = await workers.api(admin, 'POST', 'work', {
    title, why: 'Account faults must not count against work.', simplest: 'Move to the next account.',
    type: 'chore', priority: 1, criteria: [{ id: 'AC-1', text: 'The worker submits its change.', proofs: ['e2e:create-work-item'] }],
    policy: { checks: ['test'], review: false },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const ready = await workers.api(admin, 'POST', `work/${created.body.id}/ready`, { reason: 'Exercise Builder recovery' });
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  return workers.stored(created.body.id);
}

test('unit:builder-signed-out-relaunches — a Builder login refusal after startup moves the work without charging a failure, and a fresh login restores the account', { timeout: 120_000 }, async () => {
  const workers = await headlessWorkers('builder-signed-out');
  const coordinator = { id: 'graphyard-master', role: 'coordinator' as const };
  try {
    await workers.configure([
      { name: 'signed-out', kind: 'cursor', wait: true, smokePass: true,
        afterWait: `console.error("Authentication required. Please run 'agent login' first."); process.exit(1);` },
      { name: 'next', kind: 'codex' },
    ]);
    const work = await createItem(workers, 'Builder signed-out recovery');
    const launched = await workers.dispatch(work, startupOn(account => account === 'signed-out' ? join(workers.homes.get(account)!, 'started.json') : null));
    assert.equal(launched.runtime, 'cursor');
    await writeFile(join(workers.homes.get('signed-out')!, 'release'), '');
    let stopped = await workers.stored(work.id);
    for (let n = 0; n < 1000 && !stopped.capacity?.exhaustions.some(entry => entry.account === 'signed-out'); n++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      stopped = await workers.stored(work.id);
    }
    assert.ok(stopped.capacity?.exhaustions.some(entry => entry.account === 'signed-out'));
    assert.equal(stopped.containedFailures?.length ?? 0, 0, 'a signed-out account is not a failed worker step');
    assert.equal(stopped.pipeline?.reworkRounds ?? 0, 0);
    assert.equal(stopped.reworkRequested, false);
    assert.equal(stopped.blocker, null);
    const config = await loadMasterConfig(workers.root), state = loopState(config);
    const effects = loopEffects({ sessionScreen: async () => runLogTail(workers.root, launched.run!) });
    await workerLaunchHealth({ config, state, effects, clock: Date.now() } as Cycle, stopped, { ...stopped.sessions![0]!, state: 'finished' });
    assert.deepEqual(itemFailures(stopped, state.actions), [], 'the loop charges no strike');
    assert.deepEqual(state.launchBackoff, {}, 'another account of this runtime remains usable');
    const view = await workers.registry.snapshot(workers.hostId);
    assert.equal(view.accounts.find(account => account.name === 'signed-out')!.loggedIn, false);
    const lines = loggedOutAttention(view);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.text, /signed-out.*agent login/);
    const next = await workers.dispatch(stopped);
    assert.equal(next.runtime, 'codex');
    await workers.submitted(work.id, next.epoch);
    const doc = await workers.registry.document(coordinator);
    const account = doc.accounts.find(account => account.name === 'signed-out')!;
    const quota = await checkAccountLive(account, doc.runtimes.find(runtime => runtime.name === account.runtime)!);
    assert.equal(quota.loggedIn, true, 'a real successful runtime check restores sign-in');
    await workers.registry.observe(coordinator, { host: workers.hostId, observations: [{ account: account.name, quota }] }, crypto.randomUUID());
    assert.deepEqual(loggedOutAttention(await workers.registry.snapshot(workers.hostId)), []);
    const selected = await workers.registry.select(coordinator, { host: workers.hostId, role: 'worker', principal: 'worker-a', work: null, group: null, observations: [] }, crypto.randomUUID());
    assert.equal((selected.account as { name: string }).name, account.name, 'the restored account is selected again');
  } finally { await workers.stop(); }
});

test('unit:builder-signed-out-relaunches — runtime login refusals move through the eligible accounts, including when none remain', { timeout: 120_000 }, async () => {
  const workers = await headlessWorkers('builder-login-startup');
  try {
    const accounts = [
      { name: 'cursor-out', kind: 'cursor', failure: "Authentication required. Please run 'agent login' first." },
      { name: 'claude-expired', kind: 'claude', failure: 'Login expired · Please run /login' },
      { name: 'claude-out', kind: 'claude', failure: 'Not logged in · Please run /login' },
      { name: 'claude-key', kind: 'claude', failure: 'Invalid API key · Please run /login' },
      { name: 'codex-out', kind: 'codex', failure: 'Not logged in; run codex login' },
      { name: 'opencode-out', kind: 'opencode', failure: 'Please run opencode auth login' },
      { name: 'pi', kind: 'pi', failure: 'No API key found' },
      { name: 'muse-out', kind: 'muse', failure: 'missing meta credentials: run `muse login`' },
    ];
    await workers.configure([...accounts.map(account => ({ ...account, smokePass: true })), { name: 'next', kind: 'codex' }]);
    const work = await createItem(workers, 'Startup login recovery');
    const launched = await workers.dispatch(work, startupOn());
    assert.equal(launched.epoch, accounts.length + 1, JSON.stringify((await workers.stored(work.id)).capacity));
    const submitted = await workers.submitted(work.id, launched.epoch);
    assert.equal(submitted.containedFailures?.length ?? 0, 0);
    assert.equal(submitted.pipeline?.reworkRounds ?? 0, 0);
    const view = await workers.registry.snapshot(workers.hostId);
    for (const account of accounts) {
      assert.equal(await readFile(join(workers.homes.get(account.name)!, 'starts'), 'utf8'), '1');
      assert.equal(view.accounts.find(entry => entry.name === account.name)!.loggedIn, false);
      assert.equal(submitted.capacity?.exhaustions.filter(entry => entry.account === account.name).length, 1);
    }
    assert.equal(loggedOutAttention(view).length, accounts.length);
    await workers.configure([{ name: 'last', kind: 'cursor', failure: accounts[0]!.failure, smokePass: true }]);
    const last = await createItem(workers, 'No remaining signed-in account');
    await assert.rejects(workers.dispatch(last, startupOn()), /no further account/);
    const waiting = await workers.stored(last.id);
    assert.equal(waiting.lease, null);
    assert.equal(waiting.containedFailures?.length ?? 0, 0, 'no account remaining is still an account fault');
    assert.equal(waiting.pipeline?.reworkRounds ?? 0, 0);
    assert.equal(waiting.blocker, null);
  } finally { await workers.stop(); }
});
