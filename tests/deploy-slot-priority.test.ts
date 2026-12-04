// GY-4834: on 12-04 the deploy of 09c200d1 (trial-hang fixes) waited behind merge trials and the batch
// gate on an older main. A deploy of a verified commit takes the next heavy-job slot that frees, the
// ordinary slot or the deploy path's reserved one, ahead of every waiting merge trial and batch gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deployOnce, deployRecordPath } from '../src/deploy-watch.js';
import { acquireVerificationSlot, gateSlot, heldSlots, projectVariable, slotsDirectoryVariable, type HeldSlot } from '../src/master/verification-slots.js';
import { deployPorts } from './helpers/deploy-ports.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';
import { until } from './helpers/until.js';

const repository = 'owner/project', previous = 'a'.repeat(40);
process.env.MAINWORKS_LOCK_ROOT ??= await temporaryDirectory('deploy-slot-priority-locks');

test('e2e:deploy-takes-next-heavy-job-slot-ahead-of-merge-trials — with every heavy-job slot held by merge trials and a deploy waiting, the deploy takes the next slot that frees, ordinary or reserved, before any waiting merge trial or batch gate', { timeout: 60_000 }, async t => {
  const slots = await temporaryDirectory('deploy-slot-priority');
  await writeFile(join(slots, 'limit'), '2\n');
  patchEnv({ [slotsDirectoryVariable]: slots, [projectVariable]: repository, MAINWORKS_VERIFICATION_POLL_MS: '200' }, t);
  const queued = () => readdirSync(join(slots, 'queue')).length;
  const take = (label: string, reserved = false) => acquireVerificationSlot({ directory: slots, label, project: repository, reserved, pollMs: 10 });

  // Every slot held by merge trials: the reserved one by a batch gate, both ordinary ones by item trials.
  const order: string[] = [];
  const runDeploy = (commit: string) => deployOnce(join(slots, `${commit[0]}-deploy.json`), deployPorts(commit, previous, {
    restart: async () => { order.push(`deploy in slot ${heldSlots(slots).find(entry => entry.owner?.label === `deploy ${commit.slice(0, 12)}`)?.slot}`); },
  }), () => {});
  const waitFor = (label: string, slot: Promise<HeldSlot>) => slot.then(held => { order.push(`${label} in slot ${held.slot}`); return held; });

  // Part 1: an ordinary slot frees while a batch gate and a merge trial have waited longer than the deploy.
  const gate = await take('test merge batch-gate', true);
  let trial1 = await take('test merge GY-1');
  const trial2 = await take('test merge GY-2');
  const waitingGate = waitFor('batch gate', take('test merge batch-gate', true));
  const waitingTrial = waitFor('merge trial', take('test merge GY-3'));
  await until(() => queued() === 2, 'the batch gate and the merge trial queue');
  const deploy = runDeploy('b'.repeat(40));
  await until(() => queued() === 3, 'the deploy queues behind them');
  trial1.release();
  await until(() => order.length, 'someone takes the freed slot');
  assert.equal(order[0], 'deploy in slot 0', `the freed ordinary slot went to the deploy first: ${order.join(', ')}`);
  assert.equal(await deploy, 'deployed');

  // The deploy freed its slot; the waiting batch gate and merge trial take what frees after it.
  trial1 = await waitingGate;
  trial2.release();
  const third = await waitingTrial;

  // Part 2: the reserved slot frees while a batch gate polling far faster than the deploy waits for it.
  order.length = 0;
  const fastGate = waitFor('batch gate', take('test merge batch-gate', true));
  await until(() => queued() === 1, 'the next batch gate queues');
  const second = runDeploy('c'.repeat(40));
  await until(() => queued() === 2, 'the deploy queues behind it');
  gate.release();
  await until(() => order.length, 'someone takes the freed reserved slot');
  assert.equal(order[0], `deploy in slot ${gateSlot}`, `the freed reserved slot went to the deploy first: ${order.join(', ')}`);
  assert.equal(await second, 'deployed');
  (await fastGate).release();
  trial1.release(); third.release();
});
