import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { heavyTrial, mergeWriterStep } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState, type DaemonAction } from '../src/daemon/state.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { hostBench } from '../src/hosts.js';
import { mergeStallMs } from '../src/model/merge-ledger.js';
import { slotsDirectoryVariable, writeMachines, type Machine } from '../src/master/verification-slots.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { TrialRunRequest } from '../src/merge-writer/trial-run.js';
import { patchEnv } from './helpers/env.js';
import { CycleWorld, cycleConfig, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

// GY-4780: a merge trial on a build machine whose step stops advancing while it is not running on
// that machine (the tests step after every shard reported, a stuck image send) was left to its
// deadline: GY-4744 replaces only a step running on the host. The cycle that flags it stalled now
// cancels it and trials the head again at once, with no refusal and no bench; a second stall of
// the same candidate goes to the Lead.

const start = Date.parse('2030-07-01T00:00:00Z');
const machines: Machine[] = [
  { name: 'lead-box', local: true, away: false, cores: 6, busy: 0, celsius: 50 },
  { name: 'gy-compute@host-a', away: false, cores: 12, busy: 0, celsius: 50 },
];

test('integration:stalled-trial-retried — a trial stalled at a step not running on its build machine is re-trialled at once with no strike; a second stall of the same candidate is reported to the Lead', { timeout: 60_000 }, async () => {
  const slots = join(await temporaryDirectory('stalled-retried-slots'), 'heavy-jobs'), configHome = await temporaryDirectory('stalled-retried-config');
  writeMachines(slots, machines);
  const restore = patchEnv({ [slotsDirectoryVariable]: slots, GRAPHYARD_VERIFICATION_POLL_MS: '20', MAINWORKS_CONFIG_HOME: configHome });
  try {
    // Every launched run of GY-1 reaches its tests step and never advances past it.
    const world = new CycleWorld(1, start), launched: { spec: TrialRunRequest; cancelled?: string }[] = [];
    const reads = mergeWriterReadsFixture({ ...world.ports(), parallel: 1, cores: 8, memory: async () => null,
      withTrialSlot: (key, job, onStep, _heads, signal) => heavyTrial(key, onStep, signal, job),
      launchTrialRun: spec => {
        const record: { spec: TrialRunRequest; cancelled?: string } = { spec };
        launched.push(record);
        return { directory: `/runs/${spec.key}-${launched.length}`, mergeSha: spec.mergeSha, detach: () => {},
          trial: (onStep: (step: string) => void) => { onStep('tests'); return new Promise<MergeTrialRun>(() => {}); },
          cancel: reason => { record.cancelled = reason; } };
      } });
    const state = emptyDaemonState(cycleConfig()), actions: DaemonAction[] = [];
    let clock = start;
    const step = async (advanceMs = 1000) => { clock += advanceMs; await mergeWriterStep({ state, effects: { mergeWriter: reads, persist: async () => {} }, now: () => clock, snapshot: { work: world.snapshot() }, performed: actions } as unknown as Cycle); };
    const position = () => state.mergeWriter.inFlights?.find(entry => entry.key === 'GY-1') ?? null;

    await step();
    await until(() => position()?.step === 'tests', 'the launched trial reaches its tests step on host-a', 10_000, 5);
    assert.equal(position()?.host, 'host-a');

    // Inside the stall bound the trial may still be working: it is untouched.
    await step(mergeStallMs - 60_000);
    assert.deepEqual([launched.length, launched[0]!.cancelled], [1, undefined], 'a trial inside the stall bound is untouched');

    // Past the bound: cancelled and trialled again in the same cycle, charged to nothing, its host not benched.
    await step(120_000);
    await until(() => launched.length === 2, 'the head is trialled again in the cycle that flagged the stall', 10_000, 5);
    assert.match(launched[0]!.cancelled ?? '', /min in 'tests' on host-a without advancing.*trialled again at once/, 'the stalled run is cancelled naming the step');
    assert.equal(launched[1]!.spec.head, launched[0]!.spec.head, 'the same head is trialled again');
    assert.deepEqual(world.ledgerEvents.filter(row => row.kind !== 'merge.trial-step').map(row => row.kind), ['merge.intent', 'merge.trial', 'merge.refused', 'merge.intent'], 'the cancelled trial is recorded, its intent requeued and opened again');
    assert.match(actions.find(action => /without advancing/.test(action.detail))?.detail ?? '', /'tests' on host-a without advancing.*the head is not refused to rework/, 'one action records the stalled step and that the head is not refused');
    assert.deepEqual([state.mergeWriter.reworks, state.mergeWriter.refusals], [[], []], 'no rework, no refusal');
    assert.equal(state.mergeWriter.timeouts?.find(entry => entry.key === 'GY-1'), undefined, 'the stall uses none of the head timeout budget');
    assert.equal(await hostBench('gy-compute@host-a'), null, 'a step not running on host-a does not bench it');

    // The re-trial stalls at the same step: it is left to its deadline and the Lead is told the step.
    await until(() => position()?.step === 'tests', 'the re-trial reaches its tests step', 10_000, 5);
    await step(mergeStallMs + 60_000);
    await step();
    assert.deepEqual([launched.length, launched[1]!.cancelled], [2, undefined], 'no third trial: the second stall is not re-trialled');
    const report = state.actions['trial-stall:GY-1:' + launched[0]!.spec.head];
    assert.deepEqual([report?.kind, report?.state], ['attention', 'failed'], 'the second stall is reported to the Lead');
    assert.match(report?.detail ?? '', /GY-1: the merge trial stalled again, \d+ min at 'tests' on host-a/);
    assert.equal(actions.filter(action => action.kind === 'attention').length, 1, 'reported once');
  } finally { restore(); }
});
