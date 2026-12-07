import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { headlessWorkers, startupOn, type HeadlessWorkers } from './helpers/headless-workers.js';
import { brokenShellAttention } from '../src/cli/master-status.js';
import { checkAccountLive } from '../src/fleet.js';
import { loadMasterConfig } from '../src/master/config.js';
import { itemFailures } from '../src/daemon/repeated-failure.js';
import { loopState } from './helpers/loop-fixture.js';
import { patchEnv } from './helpers/env.js';

// GY-5186: Muse's shell tool runs in its own bubblewrap sandbox, and the session confinement's
// Landlock boundary forbids the mounts a nested sandbox makes: `bubblewrap setup failed before
// command execution: bwrap: Failed to make / slave: Operation not permitted`. On vishrog (GY-5025)
// and omarchypc (cortex GY-17) a Builder on Muse lost its attempt to that, and Muse was removed by
// hand. A confined launch turns Muse's own sandbox off, and Muse's live account check now asks for
// a shell command under that same confinement before any session is chosen on it: a host where the
// shell still fails holds Muse there, naming the error, and the item starts elsewhere.

const coordinator = { id: 'graphyard-master', role: 'coordinator' as const };
const refusal = 'bwrap: Failed to make / slave: Operation not permitted';
const shellRequest = 'Run the shell command echo "$MAINWORKS_SHELL_CHECK" and reply with exactly what it printed.';

/**
 * Muse's shell tool in the stand-in, placed before its worker flow: for the check's request it runs
 * the command in its own bubblewrap sandbox, which the session confinement refuses, or directly once
 * the launch turned that sandbox off (`--disable-sandbox`) and `turnsOff` says this Muse honors it.
 * It records where and how it ran in Muse's own data directory, the one place a confined Muse writes.
 */
const shellTool = (turnsOff: boolean) => String.raw`if (args.some(arg => arg.includes('MAINWORKS_SHELL_CHECK'))) {
  const data = process.env.XDG_DATA_HOME ?? join(process.env.HOME, '.local', 'share');
  fs.mkdirSync(join(data, 'muse'), { recursive: true });
  const direct = TURNS_OFF && args.includes('--disable-sandbox');
  fs.appendFileSync(join(data, 'muse', 'shell-checks.log'), JSON.stringify({ home: process.env.HOME, sandboxOff: args.includes('--disable-sandbox'), direct, request: args.find(arg => arg.includes('MAINWORKS_SHELL_CHECK')) }) + '\n');
  try {
    const run = direct ? ['/bin/sh', '-c', 'echo "$MAINWORKS_SHELL_CHECK"'] : ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--', '/bin/sh', '-c', 'echo "$MAINWORKS_SHELL_CHECK"'];
    console.log(execFileSync(run[0], run.slice(1), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim());
  } catch (error) {
    const tick = String.fromCharCode(96);
    console.log('I could not run the shell command: ' + tick + 'echo "$MAINWORKS_SHELL_CHECK"' + tick + ' failed before starting: ' + tick + 'bubblewrap setup failed before command execution: ' + String(error.stderr).trim() + tick + '.');
  }
  process.exit(0);
}`.replace('TURNS_OFF', String(turnsOff));

async function createItem(workers: HeadlessWorkers, title: string) {
  const admin = { id: 'fixture-admin', role: 'admin' as const };
  const created = await workers.api(admin, 'POST', 'work', {
    title, why: 'A shell that cannot start is a host fault, not the item.', simplest: 'Check the shell under the confinement before choosing the account.',
    type: 'chore', priority: 1, criteria: [{ id: 'AC-1', text: 'The worker submits its change.', proofs: ['e2e:create-work-item'] }],
    policy: { checks: ['test'], review: false },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await workers.api(admin, 'POST', `work/${created.body.id}/ready`, { reason: 'Exercise the Muse shell check' })).status, 200);
  return workers.stored(created.body.id);
}

test('e2e:muse-shell-checked-before-dispatch — a Muse whose shell cannot start under the session confinement is held by its live check, with the shell error, before any item is dispatched to it; one whose shell runs there is chosen again', { timeout: 120_000 }, async t => {
  // Muse keeps its state under the XDG directories of its account home; no inherited XDG variable moves them.
  patchEnv({ XDG_DATA_HOME: undefined, XDG_CONFIG_HOME: undefined }, t);
  const workers = await headlessWorkers('muse-shell-check', 120, 'muse-shell-check', false);
  try {
    await workers.configure([
      { name: 'muse', kind: 'muse', wait: true, smokePass: true },
      { name: 'next', kind: 'codex' },
    ]);
    const museHome = workers.homes.get('muse')!, executable = join(museHome, 'bin/muse'), checks = join(museHome, '.local/share/muse/shell-checks.log');
    const muse = async (shell: string) => writeFile(executable, (await readFile(executable, 'utf8')).replace("fs.appendFileSync(home + '/starts', '1');", `${shell}\nfs.appendFileSync(home + '/starts', '1');`));
    const ran = async () => (await readFile(checks, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    await muse(shellTool(false));
    // As a fresh install registers Muse: an account no live check has passed yet.
    await workers.registry.mutate(coordinator, 'account.set', { account: { enabled: true, maxSessions: null, name: 'muse', runtime: 'muse', model: 'fixture', credential: { host: workers.hostId, home: museHome } }, reason: 'a Muse account never checked' }, randomUUID());
    // The loop confines each session against its own coordinator checkout; the check takes the same root.
    const probe = { coordinatorRoot: workers.root };

    // This host's Muse cannot start its shell under the confinement: its sandbox is refused there.
    const work = await createItem(workers, 'Muse shell fails under confinement');
    const launched = await workers.dispatch(work, undefined, { accounts: ['muse', 'next'], probe });
    assert.equal(launched.runtime, 'codex', 'the item starts on the next account, not on Muse');
    assert.equal(launched.epoch, 1);
    const first = await workers.submitted(work.id, launched.epoch);
    const shellError = `I could not run the shell command: \`echo "$MAINWORKS_SHELL_CHECK"\` failed before starting: \`bubblewrap setup failed before command execution: ${refusal}\`.`;
    const held = `muse is broken: its shell failed before running commands: ${shellError}; checked again within 30 minutes`;
    assert.deepEqual(launched.account?.skipped.map(skip => [skip.account, skip.reason]), [['muse', held]], 'selection passed Muse over with its shell error');
    assert.equal(first.pipeline?.attempts.length, 1, 'one attempt, on codex');
    assert.ok(first.sessions?.every(session => session.runtime === 'codex'), 'no Muse session was ever started for the item');
    assert.equal(existsSync(join(museHome, 'started.json')), false, 'Muse was never launched as a worker');

    // No strike, no hold and no blocker on the item: the runtime is held on the host.
    const config = await loadMasterConfig(workers.root), state = loopState(config);
    assert.deepEqual(itemFailures(first, state.actions), []);
    assert.deepEqual(state.launchBackoff, {});
    assert.equal(first.blocker, null);
    assert.equal(first.submission?.epoch, launched.epoch);

    const view = await workers.registry.snapshot(workers.hostId);
    const account = view.accounts.find(entry => entry.name === 'muse')!;
    assert.equal(account.quota, 'broken');
    assert.equal(account.reason, `shell failed before running commands: ${shellError}`);
    assert.equal(account.eligible, false);
    assert.equal(account.ineligible, held);
    assert.deepEqual(brokenShellAttention(view).map(line => [line.subject, line.text]), [['runtime muse', `The muse runtime cannot start its shell on ${workers.hostId}: ${shellError}`]]);
    assert.notEqual(view.accounts.find(entry => entry.name === 'next')!.quota, 'broken', 'another runtime stays eligible');

    // The check ran where a session runs: under the session confinement, with Muse's own sandbox turned off, writing through Muse's state grant.
    assert.deepEqual((await ran()).map(check => [check.home, check.sandboxOff, check.direct, check.request]), [['/tmp/home', true, false, shellRequest]]);

    // The same Muse, unconfined, starts its sandbox and passes: only a check under the confinement can see this fault.
    const registry = await workers.registry.document(coordinator);
    const unconfined = await checkAccountLive(registry.accounts.find(entry => entry.name === 'muse')!, registry.runtimes.find(entry => entry.name === 'muse')!, { now: () => Date.now(), coordinatorRoot: null });
    assert.equal(unconfined.state, 'available', 'unconfined, the same shell command runs');
    const [, loose] = await ran();
    assert.deepEqual([loose.home, loose.sandboxOff, loose.direct], [museHome, false, false], 'an unconfined check carries no sandbox-off flag and keeps the account home');

    // A Muse whose shell runs under the confinement, as one that honors the sandbox-off flag, passes the same check once its hold is due and is chosen again.
    await muse(shellTool(true));
    const later = Date.now() + 31 * 60_000;
    const second = await createItem(workers, 'Muse shell runs under confinement');
    const again = await workers.dispatch(second, startupOn(account => account === 'muse' ? join(museHome, 'started.json') : null), { accounts: ['muse', 'next'], probe: { ...probe, now: () => later } });
    assert.equal(again.runtime, 'muse', 'the Muse whose shell runs under the confinement is chosen');
    assert.deepEqual(again.account?.skipped, []);
    await writeFile(join(museHome, 'release'), '');
    const done = await workers.submitted(second.id, again.epoch);
    assert.equal(done.pipeline?.attempts.length, 1);
    const restored = await workers.registry.snapshot(workers.hostId);
    assert.equal(restored.accounts.find(entry => entry.name === 'muse')!.quota, 'available');
    assert.equal(brokenShellAttention(restored).length, 0, 'the attention line is gone once the shell runs');
    const last = (await ran()).at(-1)!;
    assert.deepEqual([last.home, last.sandboxOff, last.direct], ['/tmp/home', true, true], 'the passing check was confined too, and ran its shell directly');
  } finally { await workers.stop(); }
});
