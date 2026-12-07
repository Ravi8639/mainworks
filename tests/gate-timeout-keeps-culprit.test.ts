import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { afterGateRevert, gatePushHold } from '../src/daemon/gate-revert-hold.js';
import type { MergeRecordEvent, MergeTrialRun } from '../src/merge-writer/executor.js';
import { revertMergeCommit, tipRevertsMerge } from '../src/merge-writer/serve-revert.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import { TrialTimeoutError } from '../src/merge-writer/trial-log.js';
import type { Work } from '../src/model.js';
import { gateWorld, passingTrial } from './helpers/gate-world.js';
import { git } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5284: on 2026-12-07 the gate bisected e2e:smoke to GY-5117, then its revert trial ran past the
// 56-minute bound and timed out. The retry on newest main dropped the verdict, lifted the push hold and
// bisected for 2 h again while main stayed red. A revert that times out now keeps its culprit: the next
// run on a tip that still holds the culprit's merge starts with that revert, under the same push hold.

const check = 'build';
const item = (key: string): Work => workFixture({ key, title: `${key} change`, description: `${key} change`, criteria: [{ id: 'AC-1', text: 'works', proofs: ['unit:works'] }], mergeLedger: null });
const failing = { ...passingTrial, build: 'fail' } as MergeTrialRun;

/** What the gate asked its runner: a check on a commit, or the trial of a culprit's revert. */
type Call = { check: string } | { revert: string };
type World = Awaited<ReturnType<typeof gateWorld>>;

/**
 * Main past its verified base holds GY-1, GY-2 and GY-3 as merges, and `check` fails on every commit
 * holding GY-2's merge unless that commit reverts it. The gate runs as the loop's own step over the
 * coordinator checkout, its checks answering from git and each of GY-2's revert trials answered by `trial`.
 */
async function world(label: string, trial: (revert: number, culpritSha: string, yard: World, state: object) => Promise<MergeTrialRun>) {
  const yard = await gateWorld(label, { change: async land => {
    await land.merge('gy-1', 'one.ts', 'one\n', 'GY-1: change', 'Merge GY-1: change');
    await land.merge('gy-2', 'two.ts', 'two\n', 'GY-2: change', 'Merge GY-2: change');
    return land.merge('gy-3', 'three.ts', 'three\n', 'GY-3: change', 'Merge GY-3: change');
  } });
  const { coordinator, tip } = yard, culpritSha = git(coordinator, 'rev-parse', `${tip}^1`);
  const calls: Call[] = [], pushes: string[] = [], relands: { key: string; title: string }[] = [], ledger: { item: string; event: MergeRecordEvent }[] = [];
  const broken = async (commit: string) => {
    const holds = await yard.git(['merge-base', '--is-ancestor', culpritSha, commit]).then(() => true, () => false);
    return holds && !await tipRevertsMerge(yard.git, commit, culpritSha);
  };
  const reads = yard.reads({
    trial: async (sha, _files, trialled, _base, onStep) => {
      onStep?.('install');
      if (trialled.key === gateTrialKey) { calls.push({ check: sha }); return await broken(sha) ? failing : passingTrial; }
      calls.push({ revert: trialled.key });
      return trial(calls.filter(call => 'revert' in call).length, culpritSha, yard, state);
    },
    push: async (sha, baseTip) => {
      try { git(coordinator, 'push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${sha}:refs/heads/main`); pushes.push(sha); return 'pushed' as const; }
      catch { return 'rejected' as const; }
    },
    createWork: async (input, key) => { relands.push({ key: key ?? '', title: input.title }); return { key: 'GY-9' }; },
    record: async (target, event) => { ledger.push({ item: target.key, event }); },
  });
  const cycle = yard.cycle(reads);
  cycle.snapshot.work = [item('GY-1'), item('GY-2'), item('GY-3'), item('GY-5')];
  const state = cycle.state;
  /** One loop cycle; a timed-out run's retry happens inside it, as in the loop. */
  const gate = async () => { const flight = (await batchGateStep(cycle))!; await flight.gate; await flight.diagnostics; };
  /** What the loop's standing lines say of the gate. */
  const notes = () => Object.values(cycle.state.actions).map(action => action.detail);
  return { ...yard, state, culpritSha, calls, pushes, relands, ledger, gate, notes };
}

/** The calls of the run that timed out, up to and including its revert trial. */
const timedOutRun = (calls: readonly Call[]) => { const end = calls.findIndex(call => 'revert' in call); return end < 0 ? [] : calls.slice(0, end + 1); };

test('integration:gate-timeout-keeps-culprit — a revert that times out keeps its culprit: the retry on the newer tip starts with that revert, bisects nothing, holds merge pushes until it lands, and the next cycle verifies main', { timeout: 60_000 }, async () => {
  let newer = '', released = false;
  /** The push hold standing at the start of each revert trial: the timed-out one's and the retry's. */
  const holds: ReturnType<typeof gatePushHold>[] = [];
  /** What the retry's revert trial finds: the record, main and the waiting merge push. */
  const retries: { culprit: unknown; main: string; released: boolean; held: string[] | undefined }[] = [];
  const yard = await world('gate-timeout-keeps-culprit', async (revert, _culpritSha, yard, state) => {
    holds.push(gatePushHold(state));
    if (revert === 1) {
      // The trial outruns the gate's bound; a merge lands on main meanwhile.
      newer = await yard.merge('gy-5', 'five.ts', 'five\n', 'GY-5: change', 'Merge GY-5: change');
      throw new TrialTimeoutError('tests', 56 * 60_000, '');
    }
    // A merge push arriving while the retry's revert trials: it waits on the hold.
    void afterGateRevert(state, 'GY-9').then(() => { released = true; });
    retries.push({ culprit: readGateRecord(yard.file)?.culprit, main: git(yard.origin, 'rev-parse', 'main'), released, held: gatePushHold(state)?.held });
    return passingTrial;
  });

  await yard.gate();

  const first = timedOutRun(yard.calls);
  assert.deepEqual(first.at(-1), { revert: 'GY-2' }, `the first run bisected ${check} to GY-2 and started its revert: ${JSON.stringify(yard.calls)}`);
  assert.ok(first.slice(2).some(call => 'check' in call && call.check === yard.culpritSha), `the bisect ran the check on GY-2's own merge: ${JSON.stringify(first)}`);
  assert.deepEqual(yard.calls.slice(first.length), [{ revert: 'GY-2' }], `the retry started with GY-2's revert: no check and no bisect step ran: ${JSON.stringify(yard.calls)}`);

  assert.deepEqual(retries.map(retry => retry.culprit), [{ sha: yard.culpritSha, check }], 'the timeout recorded the culprit whose revert it was reverting');
  const holding = 'the batch gate is landing its revert of GY-2; merges push to main once it lands or is abandoned';
  assert.deepEqual(holds.map(hold => hold?.reason), [holding, holding], 'merge pushes were held through the timed-out revert and the retry\'s');
  assert.deepEqual(retries.map(retry => retry.held), [['GY-9']], 'a merge push waits on the retry\'s revert');
  assert.deepEqual(retries.map(retry => retry.released), [false], 'and is still waiting while the revert trials');
  assert.deepEqual(retries.map(retry => retry.main), [newer], 'nothing was pushed for the timed-out revert; the retry finds the newer tip that still holds GY-2\'s merge');

  const record = readGateRecord(yard.file)!;
  assert.deepEqual([record.lastOutcome?.outcome, record.lastOutcome?.reason, record.lastOutcome?.tip], ['reverted', `reverted GY-2 for failing ${check}`, newer]);
  assert.equal(record.culprit, undefined, 'the landed revert ends the kept verdict');
  const revertSha = git(yard.origin, 'rev-parse', 'main');
  assert.deepEqual(yard.pushes, [revertSha], 'the gate pushed the one revert');
  assert.equal(git(yard.origin, 'rev-parse', `${revertSha}^`), newer, 'onto the newer tip');
  assert.match(git(yard.origin, 'log', '-1', '--format=%B', 'main'), new RegExp(`^Revert "Merge GY-2: change"\n\nThis reverts commit ${yard.culpritSha}\.$`));
  assert.deepEqual(git(yard.origin, 'ls-tree', '-r', '--name-only', 'main').split('\n'), ['five.ts', 'graphyard.json', 'one.ts', 'three.ts'], 'main keeps every other landing');
  assert.deepEqual(yard.relands, [{ key: `gate-reland:${yard.culpritSha}`, title: 'Re-land GY-2: GY-2 change' }], "GY-2's re-land is filed once");
  assert.deepEqual(yard.ledger.map(entry => entry.item), ['GY-2'], "the revert goes on GY-2's ledger");
  const event = yard.ledger[0]?.event;
  assert.deepEqual(event && { ...event, at: undefined }, { kind: 'serve-revert', outcome: 'reverted', reason: null, serve: newer, mergeSha: yard.culpritSha, revertSha, reland: 'GY-9', failingCase: check, failingStep: null, failingReason: `the batch gate's check ${check} failed`, at: undefined });
  assert.ok(event?.kind === 'serve-revert' && event.at);
  assert.equal(gatePushHold(yard.state), null, 'the hold lifts once the revert lands');
  assert.equal(released, true, 'so the held merge push went free');
  assert.deepEqual(yard.notes(), [
    `Batch gate on ${yard.tip.slice(0, 12)}: timeout: past 45 minutes; retrying now on the newest main`,
    `Batch gate on ${newer.slice(0, 12)}: reverted: reverted GY-2 for failing ${check}`,
  ], 'the loop said the run timed out and its retry reverted');

  // The next cycle verifies main as it stands: the kept verdict is gone, so nothing reverts twice.
  await yard.gate();
  const after = readGateRecord(yard.file)!;
  assert.deepEqual([after.verified, after.lastOutcome?.outcome, after.culprit], [revertSha, 'verified', undefined]);
  assert.deepEqual(yard.pushes, [revertSha], 'no second revert');
  assert.deepEqual(after.merges.filter(merge => merge.reverted).map(merge => merge.item), ['GY-2']);
});

test('integration:gate-timeout-keeps-culprit — when main already reverts the culprit by the retry, it records that revert and verifies the tip instead of pushing a second one', { timeout: 60_000 }, async () => {
  let landed = '';
  const yard = await world('gate-timeout-keeps-culprit-yields', async (_revert, culpritSha, yard) => {
    // Someone reverts GY-2 on main while the gate's own trial of that revert runs past its bound.
    const made = await revertMergeCommit(yard.git, { mergeSha: culpritSha, before: git(yard.coordinator, 'rev-parse', `${culpritSha}^1`), baseTip: yard.tip, subject: git(yard.coordinator, 'log', '-1', '--format=%s', culpritSha) });
    assert.ok('revertSha' in made, 'the outside revert applies cleanly');
    git(yard.coordinator, 'push', '-q', 'origin', `${made.revertSha}:refs/heads/main`);
    landed = made.revertSha;
    throw new TrialTimeoutError('tests', 56 * 60_000, '');
  });

  await yard.gate();

  const first = timedOutRun(yard.calls);
  assert.deepEqual(first.at(-1), { revert: 'GY-2' }, `the first run bisected ${check} to GY-2 and started its revert: ${JSON.stringify(yard.calls)}`);
  assert.deepEqual(yard.calls.slice(first.length), [{ check: landed }], `the retry went to the revert, found main already held it and verified that tip: ${JSON.stringify(yard.calls)}`);
  const record = readGateRecord(yard.file)!;
  assert.deepEqual([record.verified, record.lastOutcome?.outcome, record.culprit], [landed, 'verified', undefined]);
  assert.deepEqual(record.merges.filter(merge => merge.reverted).map(merge => merge.item), ['GY-2'], 'GY-2 is recorded reverted');
  assert.deepEqual([yard.pushes, yard.relands, yard.ledger, gatePushHold(yard.state)], [[], [], [], null], 'the gate pushed nothing, filed no re-land and holds no push');
  assert.equal(git(yard.origin, 'rev-parse', 'main'), landed, 'main holds the one revert');
});
