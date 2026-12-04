import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mergeWriterIdle, mergeWriterStep, mergeWriterSummary } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runChild } from '../src/child-runner.js';
import { acquireVerificationSlot, slotHolders, slotsDirectoryVariable, waitStep } from '../src/master/verification-slots.js';
import { currentMergeStep } from '../src/model/merge-ledger.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { candidateOf, cycleConfig, mergeWriterReadsFixture, mergeTrialRunFixture, sha, testStageItem, workLedger } from './helpers/merge-writer-cycle.js';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

const start = Date.parse('2030-05-01T00:00:00Z');

test('integration:local-only-tests-slot-wait — superseding a running trial frees its real heavy-job slot and starts the next waiter in that cycle', { timeout: 30_000 }, async () => {
  const slots = join(await temporaryDirectory('superseded-trial-slot'), 'slots');
  await mkdir(slots);
  await writeFile(join(slots, 'limit'), '1');
  const restore = patchEnv({ [slotsDirectoryVariable]: slots, GRAPHYARD_VERIFICATION_POLL_MS: '10' });
  const work = [testStageItem('GY-1', 30, start), testStageItem('GY-2', 20, start)];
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
    const candidate = candidateOf('GY-1', sha('replacement'));
    work[0] = { ...work[0]!, candidate, observation: { ...work[0]!.observation!, candidate } };
    await step();
    await until(() => began.length > 1, 'the same cycle starts a waiter after supersession', 3000, 10);
    await until(() => childEnded, 'the old trial child exits', 3000, 10);
    await mergeWriterIdle(state);
    assert.ok(began.length > 1);
    assert.deepEqual(slotHolders(slots), [], 'no cancelled or completed trial keeps a slot');
    assert.equal(state.mergeWriter.reworks.length, 0);
  } finally {
    work[0]!.hold = true;
    await step();
    await mergeWriterIdle(state);
    restore();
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
