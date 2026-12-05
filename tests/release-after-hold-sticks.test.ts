import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { loopConfigWithToken, loopState } from './helpers/loop-fixture.js';
import { runAutonomyCommand, type AutonomyDependencies } from '../src/master/autonomy.js';
import type { Store } from '../src/store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { mergeRecordKey, type MergeRecordEvent, type MergeTrialRun } from '../src/merge-writer/executor.js';
import { mergeWriterIdle, mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { cycleConfig, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { apiOk } from './helpers/api.js';
import { until } from './helpers/until.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-4742: `mainworks master release` right after `mainworks master hold` of an item with a
// running merge trial raced with the trial cancel's `merge-writer.trial` / `merge-writer.refused`
// writes (and `hold`-woken `github.observed` writes). Because `master release` did not retry on
// `Task revision changed`, the release failed and the item stayed held.
const repository = 'owner/release-after-hold';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'master-loop', role: 'coordinator', sessionKind: 'ai' };
const implementer: Principal = { id: 'implementer', role: 'worker', sessionKind: 'ai' };
const roster = [operator, coordinator, implementer];
const credentials = roster.map(principal => ({ ...principal, token: `release-hold-${principal.id}-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
const master = { id: 'master-operator', token: `master-operator-${'r'.repeat(32)}`, capabilities: [] };
let store: Store, engine: Engine, url: string;
let masterRoot: string, checkout: string, credentialDirectory: string, config: MasterConfig;

const call = (credential: string, path: string, body?: unknown, key?: string) =>
  apiOk(url, credential, path, { body, ...(key ? { idempotencyKey: key } : {}) });
const reload = async (id: string) => (await call(token(operator), `work/${id}`)) as Work;
const readyEvents = async (work: Work) =>
  (await store.pool.query(`SELECT actor FROM events WHERE work_id=$1 AND kind='ready' ORDER BY seq`, [work.id])).rows.map(row => row.actor);

function racing(race: (read: number) => Promise<void> = async () => {}) {
  let reads = 0;
  const dependencies: AutonomyDependencies = {
    readSecret: async () => '',
    agents: () => [],
    daemonLock: async () => null,
    coordinator: async path => {
      const result = await call(token(coordinator), path);
      if (path === 'work-snapshot') await race(++reads);
      return result;
    },
  };
  return { dependencies, reads: () => reads };
}

/** Creates a released, submitted, control-plane-observed item ready for a merge trial. */
async function submittedItem(title: string): Promise<{ work: Work; head: string; baseTip: string }> {
  let work = await call(master.token, 'work', {
    why: 'w', simplest: 's', title, type: 'chore', description: `Why ${title}`,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works', 'e2e:fixture'] }],
    policy: { checks: ['test'], review: false },
    reason: 'Operator goal',
  }) as Work;
  work = await engine.execute(operator, 'ready', work.id, { reason: 'Ready for implementation' }, randomUUID());
  work = await engine.execute(implementer, 'claim', work.id, {}, randomUUID());
  const baseTip = git(checkout, 'rev-parse', 'refs/remotes/origin/main');
  const branch = `graphyard/${work.key.toLowerCase()}-${work.epoch}`;
  const tree = await temporaryDirectory(`wt-${work.key.toLowerCase()}`);
  git(checkout, 'worktree', 'add', '-q', '-b', branch, tree, 'refs/remotes/origin/main');
  await writeFile(join(tree, `${work.key.toLowerCase()}.txt`), `${title}\n`);
  git(tree, 'add', '-A');
  git(tree, 'commit', '-q', '-m', title);
  const head = git(tree, 'rev-parse', 'HEAD');
  await call(token(implementer), `work/${work.id}/workspace`, { epoch: work.epoch, host: 'test', path: tree, branch });
  work = await call(token(implementer), `work/${work.id}/submit`, { epoch: work.epoch, head }) as Work;
  return { work, head, baseTip };
}

useTestStore('release-after-hold-sticks', { repository, credentials }, async ctx => {
  ({ store, engine, url } = ctx);
  masterRoot = await temporaryDirectory('release-hold-root');
  ({ root: checkout } = await gitRepo({ root: join(masterRoot, 'checkout'), files: { 'README.md': '# Fixture\n' }, origin: true }));
  engine.gitRunner = gitRunnerFor(checkout);
  engine.baseBranch = 'main';
  await writeFile(join(masterRoot, '.gitignore'), '.graphyard/\n');
  await call(token(operator), 'operator-agents', {
    id: master.id, displayName: master.id, capabilities: master.capabilities,
    scope: { repositories: [repository], workItems: ['*'] }, token: master.token,
    reason: 'Onboarding provisions agent identities',
  });
  ({ directory: credentialDirectory, config } = await loopConfigWithToken(
    'release-hold-credentials',
    { url, repository, hostId: 'release-hold-host', masterAgentName: 'graphyard-master-release' },
    token(coordinator),
  ));
  const operatorToken = join(credentialDirectory, 'master-operator.token');
  await writeFile(operatorToken, master.token, { mode: 0o600 });
  config = { ...config, operatorAgent: { id: master.id, credentialFile: operatorToken } };
});

test('integration:release-after-hold-sticks — holding an item with a stub running trial and releasing it before the cancel finishes leaves hold unset once the cancel settles', async () => {
  const { work, head, baseTip } = await submittedItem('Cancel race');
  const mergeSha = head;
  let trialStarted = false;
  let trialAborted = false;
  let trialRecordStarted = false;
  let allowTrialRecord!: () => void;
  const trialRecordGate = new Promise<void>(resolve => { allowTrialRecord = resolve; });

  const state = loopState(cycleConfig());
  let clock = Date.now();
  const reads: MergeWriterReads = mergeWriterReadsFixture({
    baseBranch: 'main',
    parallel: 1,
    cores: 4,
    memory: async () => null,
    fetch: async () => baseTip,
    holds: async () => false,
    merge: async () => ({ mergeSha, files: [`${work.key.toLowerCase()}.txt`], added: [], addedOrModified: [] }),
    push: async () => 'rejected',
    record: async (item, event: MergeRecordEvent) => {
      if (event.kind === 'trial') {
        trialRecordStarted = true;
        await trialRecordGate;
      }
      return call(token(coordinator), `work/${item.id}/merge-record`, event, mergeRecordKey(item, event));
    },
    trial: (_sha, _files, _item, _base, _onStep, _onTiming, _heads, _share, signal) =>
      new Promise<MergeTrialRun>((_resolve, reject) => {
        trialStarted = true;
        const onAbort = () => { trialAborted = true; reject(signal?.reason ?? new Error('cancelled')); };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      }),
  });
  const step = async () => {
    clock += 1000;
    const snapshot = await call(token(coordinator), 'work-snapshot');
    await mergeWriterStep({
      state,
      effects: { mergeWriter: reads, persist: async () => {}, rework: async () => {} },
      now: () => clock,
      snapshot: { ...snapshot, work: snapshot.work.filter((entry: Work) => entry.id === work.id) },
      performed: [],
    } as unknown as Cycle);
  };

  // Start the stub merge trial and confirm its intent is recorded.
  await step();
  await until(() => trialStarted, 'stub trial starts', 5_000, 5);
  assert.equal((await reload(work.id)).mergeLedger?.state, 'intent');

  // Hold the item while its trial is running.
  const held = await runAutonomyCommand(checkout, config, 'hold', [work.key, 'Cancel stalled trial'], racing().dependencies) as Work;
  assert.equal(held.hold, true);

  // Trigger the loop cycle that sees the hold and aborts the running trial; its cancel record is in flight.
  await step();
  await until(() => trialAborted && trialRecordStarted, 'stub trial cancel starts recording', 5_000, 5);

  // Release the item BEFORE the cancel has finished recording merge-writer.trial; between the CLI's
  // snapshot read and its POST /ready, the cancel completes and writes merge-writer.trial (bumping
  // the revision). The release must still succeed and leave hold unset once the cancel settles.
  const run = racing(async read => {
    if (read !== 1) return;
    allowTrialRecord();
    await mergeWriterIdle(state);
    await until(async () => (await reload(work.id)).revision > held.revision, 'cancel writes merge-writer.trial', 5_000, 10);
  });
  let released: Work;
  try {
    released = await runAutonomyCommand(checkout, config, 'release', [work.key, 'Re-trial after cancel'], run.dependencies) as Work;
  } finally {
    allowTrialRecord();
    await mergeWriterIdle(state);
  }
  assert.equal(released.hold, undefined, 'master release returns with hold unset');

  // Complete the cancel settlement (reconcile the unpushed intent -> merge-writer.refused).
  await step();
  const after = await reload(work.id);
  assert.equal(after.hold, undefined, 'hold remains unset after the trial cancel settles');
  assert.equal(after.holdReason, undefined);
  assert.equal(after.heldBy, undefined);
  assert.equal(after.mergeLedger?.state, 'refused', 'cancelled intent settled as refused/requeued');
  assert.equal(run.reads(), 2, 'stale revision triggered one reload and retry');
  assert.deepEqual(await readyEvents(work), [operator.id, master.id], 'exactly one release recorded after hold');
});

test('integration:release-after-hold-sticks — releasing before the cancel writes merge-writer.trial and merge-writer.refused still leaves hold unset', async () => {
  const { work, head, baseTip } = await submittedItem('Release before cancel writes');
  const mergeSha = head;
  let trialStarted = false;
  let trialAborted = false;
  let trialRecordStarted = false;
  let allowTrialRecord!: () => void;
  const trialRecordGate = new Promise<void>(resolve => { allowTrialRecord = resolve; });

  const state = loopState(cycleConfig());
  let clock = Date.now();
  const reads: MergeWriterReads = mergeWriterReadsFixture({
    baseBranch: 'main',
    parallel: 1,
    cores: 4,
    memory: async () => null,
    fetch: async () => baseTip,
    holds: async () => false,
    merge: async () => ({ mergeSha, files: [`${work.key.toLowerCase()}.txt`], added: [], addedOrModified: [] }),
    push: async () => 'rejected',
    record: async (item, event: MergeRecordEvent) => {
      if (event.kind === 'trial') {
        trialRecordStarted = true;
        await trialRecordGate;
      }
      return call(token(coordinator), `work/${item.id}/merge-record`, event, mergeRecordKey(item, event));
    },
    trial: (_sha, _files, _item, _base, _onStep, _onTiming, _heads, _share, signal) =>
      new Promise<MergeTrialRun>((_resolve, reject) => {
        trialStarted = true;
        const onAbort = () => { trialAborted = true; reject(signal?.reason ?? new Error('cancelled')); };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      }),
  });
  const step = async () => {
    clock += 1000;
    const snapshot = await call(token(coordinator), 'work-snapshot');
    await mergeWriterStep({
      state,
      effects: { mergeWriter: reads, persist: async () => {}, rework: async () => {} },
      now: () => clock,
      snapshot: { ...snapshot, work: snapshot.work.filter((entry: Work) => entry.id === work.id) },
      performed: [],
    } as unknown as Cycle);
  };

  try {
    await step();
    await until(() => trialStarted, 'stub trial starts', 5_000, 5);
    await runAutonomyCommand(checkout, config, 'hold', [work.key, 'Cancel stalled trial'], racing().dependencies);
    await step();
    await until(() => trialAborted && trialRecordStarted, 'stub trial cancel starts recording', 5_000, 5);

    // Release commits BEFORE the cancel finishes writing merge-writer.trial / merge-writer.refused.
    const released = await runAutonomyCommand(checkout, config, 'release', [work.key, 'Re-trial after cancel'], racing().dependencies) as Work;
    assert.equal(released.hold, undefined);
  } finally {
    // Now let the cancel complete and settle.
    allowTrialRecord();
    await mergeWriterIdle(state);
    await step();
  }

  const after = await reload(work.id);
  assert.equal(after.hold, undefined, 'cancel settlement must not re-apply hold');
  assert.equal(after.holdReason, undefined);
  assert.equal(after.heldBy, undefined);
});

test('integration:release-after-hold-sticks — reload that finds the item already released or held for a different reason refuses without overwriting', async () => {
  const { work } = await submittedItem('Hold changed mid-release');
  await runAutonomyCommand(checkout, config, 'hold', [work.key, 'First hold reason'], racing().dependencies);

  // Another actor releases the item between read and write.
  const alreadyReleased = racing(async read => {
    if (read !== 1) return;
    const current = await reload(work.id);
    await engine.execute(operator, 'ready', work.id, { expectedRevision: current.revision, reason: 'Released elsewhere' }, randomUUID());
  });
  await assert.rejects(
    runAutonomyCommand(checkout, config, 'release', [work.key, 'Master release'], alreadyReleased.dependencies),
    new RegExp(`${work.key} is no longer held at revision \\d+; nothing was released`),
  );

  // Re-hold, then replace the hold with a different reason between read and write.
  await runAutonomyCommand(checkout, config, 'hold', [work.key, 'Original hold'], racing().dependencies);
  const changedHold = racing(async read => {
    if (read !== 1) return;
    let current = await reload(work.id);
    current = await engine.execute(operator, 'ready', work.id, { expectedRevision: current.revision, reason: 'Cleared' }, randomUUID());
    await engine.execute(operator, 'hold', work.id, { expectedRevision: current.revision, reason: 'New different hold' }, randomUUID());
  });
  await assert.rejects(
    runAutonomyCommand(checkout, config, 'release', [work.key, 'Master release'], changedHold.dependencies),
    new RegExp(`${work.key}'s hold changed at revision \\d+, so it was not released`),
  );
  assert.equal((await reload(work.id)).hold, true, 'the new hold stays standing');
  assert.equal((await reload(work.id)).holdReason, 'New different hold');
});
