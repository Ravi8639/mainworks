import { mergeTrialRunFixture } from './helpers/merge-writer-cycle.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateHoldAttention, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { gateWorld, iso } from './helpers/gate-world.js';

// GY-4726: a batch-gate hold blaming a master (Graphyard) fault records the Graphyard commit the loop
// runs, and the next gate cycle after that commit changes runs the full gate again on the same tip.
// hello-huck/huck held 8268e9b8 for two days on a fault GY-4528 had fixed. A hold blaming the project
// still waits for main to move.

const featureMap = 'e2e:graphyard-feature-map';
const commit = (c: string) => c.repeat(40);

test('integration:master-fault-hold-reruns-on-new-graphyard — a tip held on a master fault records the serving Graphyard commit; the next cycle after that commit changes runs the full gate on the same tip and verifies it, while the same commit reruns nothing; a hold an older loop wrote without the commit reruns once; a hold blaming the project still waits for the tip to move', async () => {
  const yard = await gateWorld('master-fault-hold', {
    files: { 'graphyard.json': JSON.stringify({ featureMap: [] }), 'e2e/cases/smoke.json': '{}' },
  });
  // The Graphyard build the loop runs decides the feature-map check's result, as its e2e harness does:
  // the fault is fixed under b. A project fault fails the check on the tip alone, whatever build runs.
  let projectFault = false;
  const runs: { commit: string; files: readonly string[]; proofs: string[]; serving: string | null }[] = [];
  const reads = yard.reads({
    trial: async (commit, files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs), serving = cycle.state.release?.commit ?? null;
      runs.push({ commit, files: [...files], proofs, serving });
      const fails = proofs.filter(proof => proof === featureMap && (projectFault ? commit !== yard.verified : !serving?.startsWith('b')));
      return mergeTrialRunFixture({ e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: fails.includes(proof) ? 1 : 0 })) } as unknown as MergeTrialRun);
    },
    createWork: async () => ({ key: 'GY-99' }),
  });
  const cycle = yard.cycle(reads);
  const step = async () => { const flights = await batchGateStep(cycle); await flights?.gate; await flights?.diagnostics; };

  // Under Graphyard a the fault stands: the tip is held, and the hold names that commit.
  cycle.state.release = { commit: commit('a'), dirty: false };
  await step();
  const held = yard.record().held!;
  assert.equal(held.tip, yard.tip);
  assert.match(held.reason, /^Master fault: owner\/project/);
  assert.equal(held.serving, commit('a'), 'the hold records the serving Graphyard commit');
  const firstGate = runs.filter(run => run.commit === yard.tip)[0]!;
  assert.deepEqual(firstGate.proofs, [featureMap], 'the full gate ran on the tip: build, its cases and the affected tests');
  assert.match(gateHoldAttention(yard.record(), yard.now())[0]!.next, /Graphyard commit changes/);

  // The same commit reruns nothing.
  await step();
  assert.equal(runs.length, 3, 'one gate: the tip, its re-run and the verified-commit probe');

  // Graphyard now serves b: the next cycle runs the full gate on the same tip, which verifies.
  cycle.state.release = { commit: commit('b'), dirty: false };
  await step();
  assert.equal(yard.record().verified, yard.tip, 'the held tip verifies under the fixed Graphyard commit');
  assert.equal(yard.record().held, null, 'the hold clears');
  const rerun = runs.filter(run => run.commit === yard.tip).at(-1)!;
  assert.equal(rerun.serving, commit('b'));
  assert.deepEqual({ files: rerun.files, proofs: rerun.proofs }, { files: firstGate.files, proofs: firstGate.proofs }, 'the whole gate runs again on the same tip');
  await step();
  assert.equal(runs.length, 4, 'a verified tip reruns nothing');

  // A hold an older loop wrote names no commit: it reruns once and then stands, like any other.
  projectFault = false;
  cycle.state.release = { commit: commit('a'), dirty: false };
  await writeGateRecord(yard.file, { ...yard.bootstrap(), diagnosticsAt: iso(yard.now()), held: { tip: yard.tip, reason: held.reason, at: iso(yard.now()) } });
  await step();
  assert.equal(yard.record().held?.serving, commit('a'), 'the rerun records the commit the older hold lacked');
  assert.equal(runs.length, 7, 'the tip, its re-run and the probe ran once more');
  await step();
  assert.equal(runs.length, 7, 'then the same commit reruns nothing');

  // A hold blaming the project waits for the tip to move, whatever Graphyard serves.
  projectFault = true;
  await writeGateRecord(yard.file, { ...yard.bootstrap(), diagnosticsAt: iso(yard.now()), held: { tip: yard.tip, reason: `${yard.tip} fails ${featureMap} and no merged item in the batch is left to revert`, at: iso(yard.now()) } });
  cycle.state.release = { commit: commit('b'), dirty: false };
  await step();
  assert.equal(runs.length, 7, 'a project hold reruns nothing on a new Graphyard commit');
  assert.match(yard.record().held!.reason, /no merged item in the batch is left to revert/);
  assert.equal(yard.record().held!.serving, undefined, 'a project hold records no Graphyard commit');
  assert.match(gateHoldAttention(yard.record(), yard.now())[0]!.next, /^The hold clears when a merge moves main off the held tip/);
});
