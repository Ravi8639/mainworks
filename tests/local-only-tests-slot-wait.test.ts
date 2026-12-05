import { randomUUID } from 'node:crypto';
import { Engine } from '../src/engine.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { withDatabase } from './helpers/postgres.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mergeWriterIdle, mergeWriterStep, mergeWriterSummary } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runChild } from '../src/child-runner.js';
import { acquireVerificationSlot, slotHolders, slotsDirectoryVariable, waitStep } from '../src/master/verification-slots.js';
import { currentMergeStep } from '../src/model/merge-ledger.js';
import type { Work } from '../src/model/work.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { cycleConfig, mergeWriterReadsFixture, mergeTrialRunFixture, sha, testStageItem, workLedger } from './helpers/merge-writer-cycle.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

const start = Date.parse('2030-05-01T00:00:00Z');

test('integration:local-only-tests-slot-wait — superseding a running trial frees its real heavy-job slot and starts the next waiter in that cycle', { timeout: 30_000 }, async t => {
  const slots = join(await temporaryDirectory('superseded-trial-slot'), 'slots');
  await mkdir(slots);
  await writeFile(join(slots, 'limit'), '1');
  const restore = patchEnv({ [slotsDirectoryVariable]: slots, GRAPHYARD_VERIFICATION_POLL_MS: '10' });
  t.after(restore);
  const store = await withDatabase('superseded-trial-slot');
  t.after(() => store.close());
  await store.init();
  const engine = new Engine(store, 120, 'owner/project');
  const operator = { id: 'operator', role: 'admin' as const }, worker = { id: 'worker', role: 'worker' as const };
  const repo = await gitRepo({ files: {
    'README.md': 'base',
    'package.json': JSON.stringify({ scripts: { build: 'true', test: 'true' } }),
    'graphyard.json': JSON.stringify({ e2e: { serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } }),
    'e2e/cases/fixture.json': JSON.stringify({ id: 'fixture', title: 'Fixture', target: 'any', steps: [{ kind: 'command', name: 'fixture', run: 'true' }] }),
  }, origin: true });
  const base = git(repo.root, 'rev-parse', 'HEAD');
  engine.gitRunner = gitRunnerFor(repo.root);
  engine.baseBranch = 'main';
  const work: Work[] = [];
  for (let n = 1; n <= 2; n++) {
    const branch = `graphyard/gy-${n}-1`;
    const path = await temporaryDirectory(`slot-worker-${n}`);
    git(repo.root, 'worktree', 'add', '-qb', branch, path, base);
    await writeFile(join(path, `change-${n}.txt`), 'change');
    git(path, 'add', '.'); git(path, 'commit', '-qm', `change ${n}`);
    work.push(await lifecycle(engine, operator, { type: 'chore', title: `Slot trial ${n}`, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works', 'e2e:fixture'] }] },
      { claim: worker, workspace: { path, branch }, submit: { head: git(path, 'rev-parse', 'HEAD') } }));
  }
  const old = work[0]!.candidate!.sha;
  const state = emptyDaemonState(cycleConfig());
  const ledger = workLedger(work), began: string[] = [];
  let childEnded = false;
  const reads = mergeWriterReadsFixture({ parallel: 1, cores: 8, memory: async () => null, now: () => start,
    trial: async (_merge, _files, item, _base, _step, _timing, heads, _share, signal) => {
      began.push(item.key);
      if (heads?.[0]?.head === old) {
        try { await runChild('sleep', ['60'], { signal }); }
        finally { childEnded = true; }
      }
      return mergeTrialRunFixture({ files: ['src/app.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } });
    }, record: ledger.record });
  const step = () => mergeWriterStep({ state, effects: { mergeWriter: reads, persist: async () => {}, rework: async () => {} }, now: () => start, snapshot: { work }, performed: [] } as unknown as Cycle);
  try {
    await step();
    await until(() => began.length === 1, 'old trial owns the slot', 5000, 10);
    assert.equal(slotHolders(slots)[0]?.label, 'test merge GY-1');
    // An unchanged head must keep running.
    await step();
    assert.equal(childEnded, false);
    await engine.execute(operator, 'rework', work[0]!.id, { reason: 'Replace the old head', previousWorkerStopped: true }, randomUUID());
    const claimed = await engine.execute(worker, 'claim', work[0]!.id, {}, randomUUID());
    const replacementPath = await temporaryDirectory('slot-worker-replacement');
    git(work[0]!.workspaces[0]!.path, 'checkout', '--detach', '-q');
    git(repo.root, 'worktree', 'add', '-q', replacementPath, 'graphyard/gy-1-1');
    await writeFile(join(replacementPath, 'replacement.txt'), 'replacement');
    git(replacementPath, 'add', '.'); git(replacementPath, 'commit', '-qm', 'replacement');
    await engine.execute(worker, 'workspace', claimed.id, { epoch: claimed.epoch, host: 'fixture', path: replacementPath, branch: 'graphyard/gy-1-1' }, randomUUID());
    work[0] = await engine.execute(worker, 'submit', claimed.id, { epoch: claimed.epoch, head: git(replacementPath, 'rev-parse', 'HEAD') }, randomUUID());
    assert.notEqual(work[0]!.candidate!.sha, old);
    await step();
    await until(() => began.length > 1, 'the same cycle starts a waiter after supersession', 3000, 10);
    await until(() => childEnded, 'the old trial child exits', 3000, 10);
    await mergeWriterIdle(state);
    assert.equal(began[1], 'GY-2', 'the next queued item takes the freed slot');
    for (let cycle = 0; cycle < 3; cycle++) { await step(); await mergeWriterIdle(state); }
    assert.equal(began.filter(key => key === 'GY-1').length, 2, 'the replacement head trials afresh after the waiter');
    assert.deepEqual(slotHolders(slots), [], 'no cancelled or completed trial keeps a slot');
    assert.equal(state.mergeWriter.reworks.length, 0);
  } finally {
    work[0]!.hold = true;
    await step();
    await mergeWriterIdle(state);
  }
});

test('integration:local-only-tests-slot-wait — a slot wait is never judged a silent running step', async () => {
  const work = testStageItem('GY-1', 30, start);
  const state = emptyDaemonState(cycleConfig());
  const step = 'waiting for a host heavy-job slot, held by GY-1, GY-2';
  state.mergeWriter.inFlight = { key: work.key, id: work.id, head: work.candidate!.sha, startedAt: new Date(start).toISOString(), step, stepStartedAt: new Date(start).toISOString() };
  const summary = mergeWriterSummary(state.mergeWriter, start + 40 * 60_000);
  assert.notEqual(summary.inFlight?.stalled, true);
  const { record } = workLedger([work]);
  await record(work, { kind: 'intent', head: work.candidate!.sha, baseTip: sha('base'), mergeSha: sha('merge'), risk: 'normal', at: new Date(start).toISOString() });
  await record(work, { kind: 'trial-step', head: work.candidate!.sha, step, at: new Date(start).toISOString() });
  assert.equal(currentMergeStep(work, start + 40 * 60_000)?.fresh, true);
  state.mergeWriter.inFlight.step = 'local-only tests on this machine';
  assert.equal(mergeWriterSummary(state.mergeWriter, start + 40 * 60_000).inFlight?.stalled, true);
  await record(work, { kind: 'trial-step', head: work.candidate!.sha, step: 'local-only tests on this machine', at: new Date(start).toISOString() });
  assert.equal(currentMergeStep(work, start + 40 * 60_000)?.fresh, false, 'a running test still has the silence bound');
});


test('integration:local-only-tests-slot-wait — the waiting step names all four trial holders within the step limit', async () => {
  const directory = await temporaryDirectory('four-trial-holders');
  const keys = ['GY-4789', 'GY-4818', 'GY-4675', 'GY-4725'];
  const held = [];
  try {
    for (const key of keys) held.push(await acquireVerificationSlot({ directory, slots: 4, label: `test merge ${key}`, project: 'cryptob1/graphyard' }));
    const step = waitStep(directory);
    for (const key of keys) assert.ok(step.includes(key), step);
    assert.ok(step.length <= 100);
  } finally { held.forEach(slot => slot.release()); }
});

for (const waitingAt of ['intent', 'pushed'] as const) test(`integration:local-only-tests-slot-wait — cancelling one head does not wait for a sibling recording ${waitingAt}`, { timeout: 15_000 }, async () => {
  const work = [testStageItem('GY-1', 30, start), testStageItem('GY-2', 20, start)];
  const state = emptyDaemonState(cycleConfig()), ledger = workLedger(work);
  let release!: () => void, recording = false, oldSignal: AbortSignal | undefined;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const reads = mergeWriterReadsFixture({ parallel: 2, cores: 8, memory: async () => null, now: () => start,
    record: async (item, event) => {
      if (item.key === 'GY-2' && event.kind === waitingAt) { recording = true; await pending; }
      return ledger.record(item, event);
    },
    trial: async (_merge, _files, item, _base, _step, _timing, _heads, _share, signal) => {
      if (item.key === 'GY-1') { oldSignal = signal; await new Promise(() => {}); }
      return mergeTrialRunFixture({ files: ['src/app.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } });
    },
  });
  const step = () => mergeWriterStep({ state, effects: { mergeWriter: reads, persist: async () => {}, rework: async () => {} }, now: () => start, snapshot: { work }, performed: [] } as unknown as Cycle);
  let cancellation: Promise<void> | undefined;
  try {
    await step();
    await until(() => recording && !!oldSignal, 'one trial runs while its sibling records outside trial()', 5000, 10);
    work[0]!.reworkRequested = true;
    let returned = false;
    cancellation = step().then(() => { returned = true; });
    await until(() => returned, 'cancellation returns without waiting for the unaffected sibling', 1000, 10);
    assert.equal(oldSignal!.aborted, true);
    assert.notEqual(work[1]!.stage, 'done');
  } finally {
    release();
    await cancellation;
    await mergeWriterIdle(state);
  }
  await step();
  assert.equal(work[1]!.stage, 'done', 'the unaffected sibling lands after its record succeeds');
  assert.equal(state.mergeWriter.reworks.length, 0);
});
