import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeWriterIdle, mergeWriterStep } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { mergeStallMs } from '../src/model/merge-ledger.js';
import type { MergeRecordEvent } from '../src/merge-writer/executor.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { Work } from '../src/model/work.js';
import { cycleConfig, mergeTrialRunFixture, mergeWriterReadsFixture, testStageItem, workLedger } from './helpers/merge-writer-cycle.js';
import { until } from './helpers/until.js';

// GY-4780: a merge trial whose step stops advancing is aborted as a host fault — no refusal, no
// rework — and run again at once; a second stall of the same candidate goes to the Lead.

const start = Date.parse('2030-05-01T00:00:00Z');

/** The writer's own step over one item, under a fake clock; the first `stalls` trials reach `tests` and never advance, later ones pass. */
function harness(stalls: number) {
  const work: Work[] = [testStageItem('GY-1', 30, start)];
  const ledger = workLedger(work), events: MergeRecordEvent[] = [];
  const trials: { signal: AbortSignal | undefined; finished: boolean }[] = [];
  let clock = start;
  const reads = mergeWriterReadsFixture({ now: () => clock, parallel: 1, cores: 8,
    trial: async (_mergeSha, _files, _item, _baseTip, onStep, _onTiming, _heads, _share, signal) => {
      const trial = { signal, finished: false };
      trials.push(trial);
      onStep?.('tests');
      if (trials.length <= stalls) await new Promise(() => {});
      onStep?.('verdict');
      trial.finished = true;
      return mergeTrialRunFixture({ files: ['src/app.ts'], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } });
    },
    record: async (target, event) => { events.push(event); return ledger.record(target, event); } });
  const state = emptyDaemonState(cycleConfig());
  const effects = { mergeWriter: reads, persist: async () => {}, rework: async () => {} };
  const step = async (advanceMs = 1000) => { clock += advanceMs; await mergeWriterStep({ state, effects, now: () => clock, snapshot: { work }, performed: [] } as unknown as Cycle); };
  return { work, state, trials, events, step };
}

test('integration:stalled-trial-retried — a stalled trial is re-trialled at once with no strike; a second stall of the same candidate is reported to the Lead', async () => {
  const made = harness(2);
  await made.step();
  await until(() => made.trials.length === 1, 'the first trial starts', 20, 1);
  // Still inside the stall bound: the trial is making progress as far as anyone can tell, so it is left alone.
  await made.step(mergeStallMs - 60_000);
  assert.equal(made.trials.length, 1);
  assert.equal(made.trials[0]!.signal?.aborted, false, 'a trial inside the stall bound is untouched');

  // Its `tests` step has now gone the whole stall bound without advancing.
  await made.step(120_000);
  assert.equal(made.trials[0]!.signal?.aborted, true, 'the stalled trial is aborted');
  await until(() => made.trials.length === 2, 'the same trial starts again', 20, 1);
  assert.equal(made.events.filter(event => event.kind === 'intent').length, 1, 'the re-trial runs the same intent and merge commit');
  assert.equal(made.events.some(event => event.kind === 'refused'), false, 'no refusal is recorded');
  assert.equal(made.state.mergeWriter.reworks.length, 0, 'no rework is owed');
  const stall = Object.entries(made.state.actions).find(([key]) => key.startsWith('trial-stall:GY-1:'))?.[1];
  assert.match(stall?.detail ?? '', /tests/, 'the stalled step is recorded');
  assert.notEqual(stall?.kind, 'attention', 'one stall is not the Lead\'s to resolve');
  assert.equal(made.state.mergeWriter.inFlight?.key, 'GY-1', 'the head stays in flight');
  assert.equal(made.work[0]!.stage, 'build');

  // The re-trial stalls at the same step: it is not aborted again, and the Lead is told which step.
  await made.step(mergeStallMs + 60_000);
  assert.equal(made.trials.length, 2, 'no third trial');
  assert.equal(made.trials[1]!.signal?.aborted, false, 'the second stall is left for the Lead');
  const report = Object.entries(made.state.actions).find(([key]) => key.startsWith('trial-stall:GY-1:'))?.[1];
  assert.equal(report?.kind, 'attention');
  assert.equal(report?.state, 'failed');
  assert.match(report?.detail ?? '', /GY-1.*tests/);
});

test('integration:stalled-trial-retried — after one stall the re-trial lands the head and the stall report clears', async () => {
  const made = harness(1);
  await made.step();
  await until(() => made.trials.length === 1, 'the first trial starts', 20, 1);
  await made.step(mergeStallMs + 60_000);
  await until(() => made.trials[1]?.finished === true, 'the re-trial passes', 20, 1);
  await mergeWriterIdle(made.state);
  await made.step();
  assert.equal(made.work[0]!.stage, 'done', 'the re-trialled head merged');
  assert.equal(made.trials.length, 2);
  assert.equal(Object.keys(made.state.actions).some(key => key.startsWith('trial-stall:')), false, 'a finished trial clears the stall count');
});
