import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { masterStatusReport } from '../src/cli/master-status.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { PlannerInput } from '../src/daemon/planner.js';
import { emptyDaemonState, writeDaemonState, type DaemonState } from '../src/daemon/state.js';
import { runPlanner } from '../src/master/planner.js';
import type { Principal } from '../src/model.js';
import { apiOk } from './helpers/api.js';
import { gitRepo } from './helpers/git-repo.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { adminToken, coordinatorToken, pipelineWorld } from './helpers/pipeline-world.js';
import { workerProfiles } from './helpers/planner-fixture.js';

const operator: Principal = { id: 'operator', role: 'admin' };

test('e2e:planner-global-wip-cap — running test install skips planner above default WIP cap (25), records skip reason in status, and passes all 26 open items when cap is raised', { timeout: 120_000 }, async () => {
  const world = await pipelineWorld('planner-global-wip-cap');
  try {
    // Seed 26 real open items (2 ready, 24 unreleased) and 2 closed/done items on the running Postgres control plane.
    const openKeys: string[] = [];
    for (let i = 1; i <= 26; i++) {
      const created = await world.engine.execute(
        operator,
        'create',
        null,
        {
          type: 'chore',
          title: `Open e2e backlog item ${i}`,
          criteria: i <= 2 ? [{ id: 'AC-1', text: 'Works', proofs: ['unit:declared', 'e2e:fixture'] }] : [],
        },
        randomUUID(),
      );
      openKeys.push(created.key);
      if (i <= 2) await world.engine.execute(operator, 'ready', created.id, {}, randomUUID());
    }
    for (let i = 1; i <= 2; i++) {
      const closed = await world.engine.execute(
        operator,
        'create',
        null,
        { type: 'chore', title: `Closed e2e item ${i}`, criteria: [] },
        randomUUID(),
      );
      await apiOk(world.url, adminToken, `work/${encodeURIComponent(closed.id)}/close`, {
        body: { reason: 'done for e2e fixture' },
      });
    }

    const credentialFile = join(world.root, 'coordinator.token');
    await writeFile(credentialFile, coordinatorToken, { mode: 0o600 });

    const workers = workerProfiles(4);
    const config = { ...world.config, credentialFile, workers };

    const now = Date.now();
    const state = emptyDaemonState(config);
    state.lock = {
      id: 'lock',
      pid: process.pid,
      host: config.hostId,
      startedAt: new Date(now).toISOString(),
      heartbeatAt: new Date(now).toISOString(),
    };
    state.projectMemory.brief = {
      markdown: '## Problem\nKeep WIP bounded while showing the Planner the full open backlog.',
      updatedAt: new Date(now).toISOString(),
      by: 'lead',
      why: 'seed',
      history: [],
    };

    const operatorAgentToken = `planner-wip-operator-agent-${'z'.repeat(32)}`;
    await apiOk(world.url, adminToken, 'operator-agents', {
      key: 'e2e-provision-wip-operator-agent',
      body: {
        id: 'master-operator-agent',
        displayName: 'Master Operator Agent',
        capabilities: [],
        scope: { repositories: [config.repository], workItems: ['*'] },
        token: operatorAgentToken,
        reason: 'Provision operator-agent identity for planner-global-wip-cap e2e test',
      },
    });

    const masterApi = (path: string, body?: unknown) =>
      apiOk(world.url, body === undefined ? coordinatorToken : operatorAgentToken, path, { body });

    let launches = 0;
    const prompts: string[] = [];
    const plannerOutput = JSON.stringify([
      { title: 'Distinct new work item', why: 'Does not duplicate any open item.', simplest: 'Smallest change.' },
    ]);

    let activeConfig = config;
    let clock = now;
    let resolvePersistedSkip!: () => void;
    const persistedSkip = new Promise<void>(resolve => { resolvePersistedSkip = resolve; });
    const effects = loopEffects({
      snapshot: async () => ({ ...(await masterApi('work-snapshot')), now: new Date(clock).toISOString() }),
      agents: () => [{ name: config.masterAgentName, pane_id: 'pLead', agent_status: 'idle' }],
      herdr: () => ({ agents: [{ name: config.masterAgentName, pane_id: 'pLead', agent_status: 'idle' }], available: true }),
      credentials: async () => Object.fromEntries(workers.map(w => [w.name, { available: true, reason: null }])),
      persist: async (next: DaemonState) => {
        const skipped = next.planner?.result.startsWith('Skipped:');
        await writeDaemonState(activeConfig, next);
        if (skipped) resolvePersistedSkip();
      },
      masterSession: {
        wake: async () => {},
        launch: async () => ({
          agentName: config.masterAgentName,
          pane: 'pLead',
          runtime: 'codex',
          account: 'account',
          session: 'lead-session',
        }),
      },
      planner: (input: PlannerInput) =>
        runPlanner(world.root, activeConfig, input, {
          flow: async () => masterApi('flow'),
          select: async () => ({
            account: { name: 'planner-acct', kind: 'claude', environment: {} } as any,
            health: null,
            skipped: [],
            release: async () => true,
          }),
          headless: async (_command, args, opts) => {
            launches += 1;
            prompts.push(opts.stdin ?? args.at(-1) ?? '');
            return plannerOutput;
          },
          createWork: payload => masterApi('work', payload),
        }),
    } as Partial<Parameters<typeof loopEffects>[0]>);

    // 1. With 26 open items and default cap (25), cycle skips planner and records skip reason.
    await runCycle(activeConfig, state, effects, () => clock);
    assert.equal(launches, 0, 'planner does not launch when 26 open items exceed default cap 25');
    assert.match(state.planner?.result ?? '', /^Skipped:.*26.*25/, `records clear skip reason (got: ${state.planner?.result})`);

    const { root: repoRoot } = await gitRepo({ label: 'planner-wip-status' });
    await persistedSkip;
    const status = await masterStatusReport(
      repoRoot,
      activeConfig,
      (path: string) => (path === 'work-snapshot' ? masterApi('work-snapshot') : Promise.resolve({ messages: [] })) as any,
      async () => '',
    );
    assert.equal(
      (status.planner as { lastRun?: { result?: string } }).lastRun?.result,
      state.planner?.result,
      'master status exposes skip reason in planner.lastRun.result',
    );

    // 2. Raise configured plannerWipCap to 30 and advance past hold window: planner launches and sees all 26 open items.
    activeConfig = { ...config, run: { ...config.run, plannerWipCap: 30 } };
    clock += 31 * 60_000;
    await runCycle(activeConfig, state, effects, () => clock);
    assert.equal(launches, 1, `planner launches once configured cap (30) allows 26 open items (state.planner=${JSON.stringify(state.planner)})`);
    assert.equal(prompts.length, 1, 'captured planner prompt');
    for (let i = 0; i < openKeys.length; i++) {
      assert.ok(
        prompts[0]!.includes(`${openKeys[i]}: Open e2e backlog item ${i + 1}`),
        `planner prompt includes ${openKeys[i]} (${i + 1} of 26)`,
      );
    }

    const snapshot = await masterApi('work-snapshot');
    const drafts = snapshot.work.filter((item: { origin?: string }) => item.origin === 'planner');
    assert.equal(drafts.length, 1, 'planner filed its draft on the real Postgres control plane');
  } finally {
    await world.close();
  }
});
