import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultChildRun } from '../src/child-runner.js';
import { heavyTrial } from '../src/daemon/cycle-merge-writer.js';
import { slotHolders, slotsDirectoryVariable, writeMachines } from '../src/master/verification-slots.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';
import { plannerCycleFixture, plannerMasterStatus } from './helpers/planner-fixture.js';
import { until } from './helpers/until.js';

import { idleHostSlotsWorkload } from './helpers/idle-host-slots.js';

test('integration:idle-host-slots-reclaimed — local-only holders yield both host slots after five minutes, waiting trials run, holders retake, and lead alarm clears', { timeout: 180_000 }, idleHostSlotsWorkload);

test('integration:idle-host-slots-reclaimed — live reservations with no host activity expire at five minutes', async t => {
  const slots = await temporaryDirectory('idle-host-accounting');
  const { tryTakeHostTrialSlot } = await import('../src/master/verification-slots.js');
  writeMachines(slots, [
    { name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 },
    { name: 'host-a', away: false, cores: 12, busy: 0, celsius: 40 },
  ]);
  const holders = await Promise.all(['GY-1', 'GY-2'].map(key => tryTakeHostTrialSlot(slots, `test merge ${key}`, undefined, 'local-only tests')));
  try {
    assert.ok(holders.every(Boolean));
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(299_000);
    assert.equal(await tryTakeHostTrialSlot(slots, 'test merge GY-3'), null, 'not reclaimed before five minutes');
    t.mock.timers.tick(61_000);
    const next = await tryTakeHostTrialSlot(slots, 'test merge GY-3');
    assert.ok(next, 'a live holder with no host step for six minutes returns its host slot');
    const other = await tryTakeHostTrialSlot(slots, 'test merge GY-4');
    assert.ok(other, 'both slots are reclaimed within one acquisition cycle');
    next.release(); other.release();
  } finally { t.mock.timers.reset(); for (const held of holders) held?.release(); }
});

test('integration:idle-host-slots-reclaimed — reclaimed holders retake a slot, running steps retain it, and failures return it', async t => {
  const slots = await temporaryDirectory('idle-host-retake');
  const { tryTakeHostTrialSlot, hostTrialSteps, reclaimIdleHostSlots } = await import('../src/master/verification-slots.js');
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }, { name: 'host-a', away: false, cores: 12, busy: 0, celsius: 40 }]);
  const original = await tryTakeHostTrialSlot(slots, 'test merge GY-1');
  assert.ok(original);
  const steps = hostTrialSteps(slots, 'test merge GY-1', 'host-a');
  try {
    steps.setStep('local-only tests');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(360_000);
    await reclaimIdleHostSlots(slots);
    assert.deepEqual(slotHolders(slots), []);
    const waiting = await Promise.all(['GY-2', 'GY-3'].map(key => tryTakeHostTrialSlot(slots, `test merge ${key}`)));
    assert.ok(waiting.every(Boolean));
    let ran = false;
    const next = steps.run('host-a', 'after local tests', async () => {
      ran = true;
      original.release();
      assert.ok(slotHolders(slots).some(holder => holder.label === 'test merge GY-1'), 'capacity retaken before host writes');
      await writeFile(join(slots, 'host-write'), 'ran');
      t.mock.timers.tick(360_000);
      await reclaimIdleHostSlots(slots);
      assert.ok(slotHolders(slots).some(holder => holder.label === 'test merge GY-1'), 'a running host step stays admitted beyond five minutes');
      throw new Error('host step failed');
    });
    const failed = assert.rejects(next, /host step failed/);
    await new Promise(done => setTimeout(done, 100));
    assert.equal(ran, false, 'original holder waits while both host slots are occupied');
    waiting.forEach(held => held?.release());
    await failed;
    assert.equal(await readFile(join(slots, 'host-write'), 'utf8'), 'ran');
  } finally { steps.close(); original.release(); t.mock.timers.reset(); }
  assert.deepEqual(slotHolders(slots), [], 'failure cleanup returns the retaken slot');
});

test('integration:idle-host-slots-reclaimed — loop names idle capacity, waiting trials and current holder steps, then clears on a shard', async () => {
  const slots = await temporaryDirectory('idle-host-alarm');
  const { tryTakeHostTrialSlot, hostTrialSteps } = await import('../src/master/verification-slots.js');
  const f = await plannerCycleFixture({ label: 'idle-host-alarm', workers: 0, withPlanner: false, start: Date.now() });
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }, { name: 'host-a', away: false, cores: 12, busy: 0, celsius: 40 }]);
  const held = await Promise.all(['GY-1', 'GY-2'].map(key => tryTakeHostTrialSlot(slots, `test merge ${key}`)));
  const steps = ['GY-1', 'GY-2'].map(key => hostTrialSteps(slots, `test merge ${key}`, 'host-a'));
  steps.forEach((holder, index) => holder.setStep(`local-only check ${index + 1}`));
  const restore = patchEnv({ [slotsDirectoryVariable]: slots });
  const abort = new AbortController();
  const local = await (await import('../src/master/verification-slots.js')).acquireVerificationSlot({ directory: slots, label: 'local-only workload' });
  const waiting: Promise<unknown>[] = [];
  try {
    f.state.hosts = [{ host: 'host-a', away: false, cores: 12, busy: 2, runs: 0, celsius: 40, steal: 0 }];
    f.state.mergeWriter.inFlights = [];
    for (const key of ['GY-3', 'GY-4']) {
      const flight = { key, id: key, head: 'a'.repeat(40), startedAt: new Date().toISOString(), step: 'starting', stepStartedAt: new Date().toISOString() };
      f.state.mergeWriter.inFlights.push(flight);
      const job = heavyTrial(key, step => { flight.step = step; }, abort.signal, async () => {});
      job.catch(() => {}); waiting.push(job);
    }
    await until(() => f.state.mergeWriter.inFlights!.every(flight => flight.step.includes('waiting for a host heavy-job slot')), 'real trial waits are recorded');
    await f.cycle(); f.advance(4); await f.cycle();
    assert.equal((await plannerMasterStatus(f.config, f.state, [])).stallAlarm, null);
    f.advance(1); await f.cycle();
    const alarm = (await plannerMasterStatus(f.config, f.state, [])).stallAlarm;
    assert.match(alarm ?? '', /host-a.*0 shards.*2 of 12 cores/);
    for (const text of ['GY-1 (local-only check 1)', 'GY-2 (local-only check 2)', 'GY-3', 'GY-4']) assert.ok(alarm?.includes(text), `${text} is named`);
    // The production boundary admits a real host write; its next host reading reports the running shard.
    await steps[0]!.run('host-a', 'test shard', async () => {
      await writeFile(join(slots, 'shard-started'), 'running');
      f.state.hosts[0]!.runs = existsSync(join(slots, 'shard-started')) ? 1 : 0;
      await f.cycle();
      assert.equal((await plannerMasterStatus(f.config, f.state, [])).stallAlarm, null);
    });
  } finally { abort.abort(new Error('finished')); await Promise.allSettled(waiting); local.release(); held.forEach(slot => slot?.release()); steps.forEach(step => step.close()); restore(); }
});

test('integration:idle-host-slots-reclaimed — a detached runner updates its project reservation instead of waiting for a second slot', async () => {
  const slots = await temporaryDirectory('idle-host-detached');
  const { tryTakeHostTrialSlot, heldJobEnvironment, projectVariable, currentSlotHolders } = await import('../src/master/verification-slots.js');
  const { runEnvironment } = await import('../src/runner/pi.js');
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }, { name: 'host-a', away: false, cores: 6, busy: 0, celsius: 40 }]);
  const original = await tryTakeHostTrialSlot(slots, 'test merge GY-1', 'acme/app');
  assert.ok(original);
  const restore = patchEnv({ [slotsDirectoryVariable]: slots, [projectVariable]: 'acme/app' });
  try {
    const code = `
      import { writeFile } from 'node:fs/promises';
      import { hostTrialSteps, slotHolders, projectVariable, slotsDirectoryVariable } from ${JSON.stringify(new URL('../src/master/verification-slots.ts', import.meta.url).href)};
      const directory = process.env[slotsDirectoryVariable];
      const steps = hostTrialSteps(directory, 'test merge GY-1', 'host-a', process.env[projectVariable]);
      try { await steps.run('host-a', 'detached host step', async () => {
        if (slotHolders(directory).length !== 1) throw new Error('took a second reservation');
        await writeFile(${JSON.stringify(join(slots, 'detached-write'))}, 'ran');
      }); } finally { steps.close(); }
    `;
    await defaultChildRun(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { env: runEnvironment(process.env, heldJobEnvironment()), timeoutMs: 10_000 });
    assert.equal(await readFile(join(slots, 'detached-write'), 'utf8'), 'ran');
    assert.equal(currentSlotHolders(slots)[0]?.step, 'detached host step');
  } finally { restore(); original.release(); }
});

test('integration:idle-host-slots-reclaimed — Builder retaking respects its host share and yields the retaken reservation', { timeout: 20_000 }, async t => {
  const { runBuilderTrial } = await import('../src/merge-writer/worker-check.js');
  const { hostTrialSteps, reclaimIdleHostSlots } = await import('../src/master/verification-slots.js');
  const { gitRepo } = await import('./helpers/git-repo.js');
  const repo = await gitRepo({ label: 'idle-builder-retake', files: { 'README.md': 'fixture\n' } });
  const slots = await temporaryDirectory('idle-builder-retake');
  writeMachines(slots, [{ name: 'lead', local: true, away: false, cores: 6, busy: 0, celsius: 40 }, { name: 'host-a', away: false, cores: 12, busy: 0, celsius: 40 }]);
  let begin!: () => void, finishOther!: () => void, entered = false, wrote = false;
  const beginSteps = new Promise<void>(resolve => { begin = resolve; });
  const otherDone = new Promise<void>(resolve => { finishOther = resolve; });
  const trial = (async (input: Parameters<typeof import('../src/merge-writer/executor.js').runMergeTrial>[0]) => {
    if (input.key === 'GY-2') { entered = true; await otherDone; }
    else {
      const steps = hostTrialSteps(input.slotsDirectory, input.localSlot!, input.trialHost, undefined, input.signal, input.onStep, input.yieldHost!.retake);
      try {
        await beginSteps;
        await Promise.all([1, 2].map(n => steps.run('host-a', 'host write', async () => { wrote = true; await writeFile(join(slots, `write-${n}`), 'done'); })));
        input.yieldHost!.release('waiting for local capacity');
        assert.equal(slotHolders(slots).length, 0, 'yield returns the actual retaken reservation');
        await input.yieldHost!.retake();
      } finally { steps.close(); }
    }
    return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, logTail: 'done', files: [], proofs: {}, durationMs: 0 };
  }) as NonNullable<Parameters<typeof runBuilderTrial>[0]['trial']>;
  const run = (key: string) => runBuilderTrial({ root: repo.root, base: slots, baseBranch: 'main', head: repo.head, work: { key, criteria: [] }, slots, pollMs: 10, trial });
  const first = run('GY-1');
  first.catch(() => {}); // Keep the early failure for the final awaited result.
  let second: ReturnType<typeof run> | undefined;
  try {
    await until(() => slotHolders(slots).length === 1, 'first Builder acquired its reservation');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.timers.tick(360_000);
    await reclaimIdleHostSlots(slots);
    second = run('GY-2');
    await until(() => entered, 'second Builder takes the reclaimed capacity');
    begin();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(wrote, false, 'the returning Builder must wait for the half-host share even with a free host slot');
    finishOther(); await second; await first;
    assert.equal(await readFile(join(slots, 'write-1'), 'utf8'), 'done');
    assert.equal(await readFile(join(slots, 'write-2'), 'utf8'), 'done');
    assert.deepEqual(slotHolders(slots), [], 'completion releases the final Builder reservation');
  } finally { begin(); finishOther(); await Promise.allSettled([first, ...(second ? [second] : [])]); t.mock.timers.reset(); }
});
