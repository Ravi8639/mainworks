import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type DaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { masterProfile } from '../src/master/master-session.js';
import { recordObservedExhaustion } from '../src/master/environments.js';
import { selectFleetSession } from '../src/fleet.js';
import { fleetView, proposedRuntimes } from '../src/model/registry.js';
import { loopConfigWithToken, loopEffects, loopState } from './helpers/loop-fixture.js';
import { memoryRegistry } from './helpers/registry-fixture.js';

import { incidentsFromStatus } from '../src/model/incidents.js';
import { loggedOutAttention } from '../src/cli/master-status.js';
const HOST = 'machine-a';
const clock = Date.parse('2026-10-24T07:00:00Z'); // 00:00 in America/Los_Angeles (PDT, UTC-7)
const iso = (at: number) => new Date(at).toISOString();
const MASTER = 'graphyard-master-project';
const config = async () => (await loopConfigWithToken('master-limit', { cliPath: '/bin/graphyard' })).config;

/** The control plane's registry, in memory: a master role on claude-c and codex, concurrency 1, with the live session the spent pane runs under. */
async function registryFixture() {
  const accounts = [{ name: 'claude-c', runtime: 'claude' }, { name: 'codex', runtime: 'codex' }];
  const mem = memoryRegistry(undefined, { now: () => clock, sessionId: account => `session-${account}` });
  mem.mutate('apply', {
    runtimes: proposedRuntimes.filter(runtime => accounts.some(account => account.runtime === runtime.name)),
    models: [{ name: 'opus', id: null }],
    accounts: accounts.map(account => ({ name: account.name, runtime: account.runtime, model: 'opus', credential: { host: HOST, home: null } })),
    roles: [{ name: 'master', accounts: accounts.map(account => account.name), concurrency: 1 }],
    reason: 'fixture',
  });
  await mem.client.select({ host: HOST, role: 'master', principal: MASTER, work: null, observations: [] });
  return { client: mem.client, live: () => mem.live().map(entry => entry.account) };
}

interface Fixture {
  closed: string[]; launched: { handover: string }[]; exhausted: { account: string; reason: string; resetsAt: string | null }[]; ended: { session: string; reason: string }[];
  passing?: boolean; screen: string | null; launchError: Error | null; persisted: DaemonState | null;
}
const fixture = (): Fixture => ({ closed: [], launched: [], exhausted: [], ended: [], screen: null, launchError: null, persisted: null });

/** The loop's effects with a fixture Herdr showing the master pane, and the launch driven by the real account selection against the fixture registry. */
async function effectsFor(config: MasterConfig, agents: { name?: string; pane_id?: string; agent_status?: string }[], observed: Fixture, registry: Awaited<ReturnType<typeof registryFixture>>) {
  return loopEffects({
    snapshot: async () => ({ work: [], now: iso(clock) }),
    agents: () => agents, herdr: () => ({ agents, available: true }),
    closeSession: pane => { observed.closed.push(pane); },
    dispatch: async () => { throw new Error('no worker dispatch in this test'); },
    sessionScreen: async ({ pane }) => observed.screen !== null && pane === agents[0]?.pane_id ? observed.screen : null,
    masterSession: {
      launch: async handover => {
        if (observed.launchError) throw observed.launchError;
        observed.launched.push({ handover });
        const selected = (await selectFleetSession(config, 'master', { name: masterProfile }, { registry: registry.client, now: () => clock, runtime: { agents: [], available: true } }))!;
        return { agentName: MASTER, pane: 'pN', runtime: selected.account.kind, account: selected.account.name, session: selected.account.fleet.session };
      },
      // The production hold, on the fixture's own environment log beside the fixture credential file.
      exhaust: async (account, notice) => {
        observed.exhausted.push({ account, reason: notice.reason, resetsAt: notice.resetsAt });
        return recordObservedExhaustion(config, account, { at: iso(clock), reason: notice.reason, resetsAt: notice.resetsAt, role: 'master', profile: masterProfile, work: null }, observed.passing ? clock + 10 : clock, { registry: registry.client, smoke: async () => ({ ok: !!observed.passing, error: `${notice.reason}; resets at ${notice.resetsAt}` }) });
      },
      end: async (session, reason) => { observed.ended.push({ session, reason }); await registry.client.end(session, reason); },
    },
    persist: async state => { observed.persisted = structuredClone(state); },
  });
}


test('integration:expired-login-fails-over — a Lead login prompt holds the account, moves in one cycle, and clears its Home notice only after a fresh login works', async () => {
  const master = await config(), registry = await registryFixture(), observed = fixture();
  observed.screen = 'Login expired · Please run /login';
  const agents = [{ name: MASTER, pane_id: 'pM', agent_status: 'working' }];
  const state = loopState(master);
  state.master = { ...state.master, agentName: MASTER, pane: 'pM', runtime: 'claude', account: 'claude-c', session: 'session-claude-c', startedAt: iso(clock - 1000) };
  await runCycle(master, state, await effectsFor(master, agents, observed, registry), () => clock);
  const doc = await registry.client.document();
  assert.equal(doc.accounts[0]!.quota.loggedIn, false, 'the expired account is signed out');
  assert.equal(state.master.account, 'codex', 'another runtime launches in the same cycle');
  assert.deepEqual(observed.closed, ['pM']);
  const view = fleetView(doc, clock);
  const line = 'Claude sign-in expired on machine-a (claude-c): run /login there';
  assert.equal(loggedOutAttention(view)[0]?.text, line);
  assert.equal(incidentsFromStatus({ fleet: view }, [], clock).filter(entry => entry.broke === line).length, 1);
  await registry.client.observe({ host: HOST, observations: [{ account: 'claude-c', quota: { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null } }] });
  assert.equal((await registry.client.document()).accounts[0]!.quota.loggedIn, false, 'a stale login file cannot clear the hold');
  await registry.client.observe({ host: HOST, observations: [{ account: 'claude-c', quota: { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null, since: iso(clock + 1000) } }] });
  const restored = fleetView(await registry.client.document(), clock + 1000);
  assert.deepEqual(loggedOutAttention(restored), []);
  assert.ok(!incidentsFromStatus({ fleet: restored }, [], clock + 1000).some(entry => entry.broke.includes('sign-in expired')));
});
