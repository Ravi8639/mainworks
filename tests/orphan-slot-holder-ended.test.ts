import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyDaemonState } from '../src/daemon/state.js';
import { mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { heldSlots, liveSlots, projectVariable, slotsDirectoryVariable, testMergeLabel } from '../src/master/verification-slots.js';
import { detachedLaunch, processIdentity, runAlive, runFiles, signalRun, type RunMeta } from '../src/runner/pi.js';
import { trialRunFiles, type TrialRunHandle } from '../src/merge-writer/trial-run.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { Work } from '../src/model.js';
import { withEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';
import { CycleWorld, cycleConfig, iso, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-4898: the loop ends orphan trial processes holding heavy-job slots (SIGTERM, then SIGKILL after 10s),
// never signals holders owned by an in-flight trial, a deploy, the batch gate or another project,
// and ends a parked item's trial processes so a parked trial takes no later local step or slot.

const start = Date.parse('2030-12-04T19:00:00Z');
const config = cycleConfig();
const slotsModule = fileURLToPath(new URL('../src/master/verification-slots.ts', import.meta.url));
const tsxLoader = fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url));

interface SpawnedHolder {
  child: ChildProcess;
  pid: number;
  readyFile: string;
  signalFile: string;
  grandchildPidFile: string;
  kill: () => void;
}

/** Spawns a detached process in its own process group that acquires a real flock-locked heavy-job slot. */
function spawnSlotHolder(options: {
  dir: string;
  name: string;
  slots: string;
  label: string;
  project: string;
  step: string;
  ignoreTerm?: boolean;
  reserved?: boolean;
}): SpawnedHolder {
  const readyFile = join(options.dir, `${options.name}.ready`);
  const signalFile = join(options.dir, `${options.name}.signals`);
  const grandchildPidFile = join(options.dir, `${options.name}.grandchild`);
  const script = `
    import { writeFileSync, appendFileSync } from 'node:fs';
    import { spawn } from 'node:child_process';
    import { acquireVerificationSlot } from ${JSON.stringify(slotsModule)};
    const ignoreTerm = ${JSON.stringify(Boolean(options.ignoreTerm))};
    process.on('SIGTERM', () => {
      appendFileSync(${JSON.stringify(signalFile)}, 'SIGTERM\\n');
      if (!ignoreTerm) process.exit(0);
    });
    const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"], { stdio: 'ignore' });
    writeFileSync(${JSON.stringify(grandchildPidFile)}, String(grandchild.pid));
    await acquireVerificationSlot({
      directory: ${JSON.stringify(options.slots)},
      label: ${JSON.stringify(options.label)},
      project: ${JSON.stringify(options.project)},
      step: ${JSON.stringify(options.step)},
      reserved: ${JSON.stringify(Boolean(options.reserved))},
      pollMs: 25,
    });
    writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
    setInterval(() => {}, 60000);
  `;
  const child = spawn(process.execPath, ['--import', tsxLoader, '--input-type=module', '-e', script], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, [slotsDirectoryVariable]: options.slots, [projectVariable]: options.project },
  });
  const kill = () => {
    if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ }
    }
  };
  return { child, pid: child.pid!, readyFile, signalFile, grandchildPidFile, kill };
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readSignals(file: string): string[] {
  try { return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; }
}

test('integration:orphan-slot-holder-ended — AC-1 & AC-2: orphan trial holder ignoring SIGTERM is SIGKILLed and freed within two cycles while in-flight trial, deploy, batch gate and other-project holders are never signalled', { timeout: 60_000 }, async () => {
  const dir = await temporaryDirectory('orphan-slot-holder');
  const slots = join(dir, 'heavy-jobs');
  const runsRoot = join(dir, 'trial-runs');
  mkdirSync(slots, { recursive: true });
  mkdirSync(runsRoot, { recursive: true });
  writeFileSync(join(slots, 'limit'), '8');

  const cleanups: (() => void)[] = [];
  await withEnv({ [slotsDirectoryVariable]: slots, [projectVariable]: config.repository }, async () => {
    try {
    // 1. Orphan trial holder from an earlier loop: ignores SIGTERM, holds a slot for GY-999.
    const orphan = spawnSlotHolder({
      dir, name: 'orphan', slots,
      label: testMergeLabel('GY-999'), project: config.repository, step: 'local-only tests',
      ignoreTerm: true,
    });
    cleanups.push(orphan.kill);

    // 2. Deploy holder of the running loop.
    const deploy = spawnSlotHolder({
      dir, name: 'deploy', slots,
      label: 'deploy abcdef012345', project: config.repository, step: 'deploy',
      ignoreTerm: true,
    });
    cleanups.push(deploy.kill);

    // 3. Batch gate holder of the running loop.
    const gate = spawnSlotHolder({
      dir, name: 'gate', slots,
      label: testMergeLabel('batch-gate'), project: config.repository, step: 'batch gate',
      ignoreTerm: true, reserved: true,
    });
    cleanups.push(gate.kill);

    // 4. Another project's trial holder on the same host.
    const otherProject = spawnSlotHolder({
      dir, name: 'other-project', slots,
      label: testMergeLabel('OTHER-42'), project: 'other-owner/other-repo', step: 'merge trial',
      ignoreTerm: true,
    });
    cleanups.push(otherProject.kill);

    // Wait for all 4 standalone holders to acquire their slots.
    await until(
      () => [orphan, deploy, gate, otherProject].every(holder => existsSync(holder.readyFile)),
      'all four standalone holders acquire their heavy-job slots',
      15_000,
      50,
    );
    const orphanGrandchildPid = Number(readFileSync(orphan.grandchildPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(orphanGrandchildPid) && orphanGrandchildPid > 0, 'orphan spawned a child in its process group');

    // 5. In-flight trial of the running loop (GY-1): launched via launchTrialRun, holds a local heavy-job slot.
    const world = new CycleWorld(1, start);
    let inFlightHolder: SpawnedHolder | null = null;
    const reads: MergeWriterReads = mergeWriterReadsFixture({
      ...world.ports(),
      parallel: 2, cores: 8, memory: async () => null,
      launchTrialRun: (spec): TrialRunHandle => {
        const runDir = join(runsRoot, spec.key);
        mkdirSync(runDir, { recursive: true });
        writeFileSync(trialRunFiles(runDir).spec, JSON.stringify({ version: 1, ...spec, root: dir, base: dir, hidden: [], startedAt: iso(start) }));
        const holder = spawnSlotHolder({
          dir, name: `inflight-${spec.key}`, slots,
          label: testMergeLabel(spec.key), project: config.repository, step: 'local-only tests',
          ignoreTerm: true,
        });
        inFlightHolder = holder;
        cleanups.push(holder.kill);
        const meta: RunMeta = {
          version: 1, id: spec.key, command: process.execPath,
          pid: holder.pid, identity: processIdentity(holder.pid),
          containment: 'setsid', unit: null, startedAt: iso(start), timeoutMs: 60_000, exitGraceMs: 0,
        };
        writeFileSync(runFiles(runDir).meta, JSON.stringify(meta));
        return {
          directory: runDir,
          mergeSha: spec.mergeSha,
          trial: () => new Promise<MergeTrialRun>(() => {}),
          detach: () => {},
          cancel: () => { holder.kill(); },
        };
      },
      stopTrialRun: () => {},
    });

    const state = emptyDaemonState(config);
    const logs: string[] = [];
    let clock = start;
    const effects = { mergeWriter: reads, persist: async () => {}, rework: async (work: Work) => { work.reworkRequested = true; } };
    const runOneCycle = async () => {
      await mergeWriterStep({
        config, state, effects, now: () => clock,
        snapshot: { work: world.snapshot(), now: iso(clock) },
        performed: [], log: (line: string) => logs.push(line),
      } as unknown as Cycle);
    };

    // Cycle 1: launches GY-1's in-flight trial AND sees the orphan GY-999 holder, signalling it with SIGTERM.
    await runOneCycle();
    await until(() => inFlightHolder !== null && existsSync(inFlightHolder.readyFile), 'in-flight trial GY-1 acquires its heavy-job slot', 15_000, 50);

    // Orphan must receive SIGTERM on cycle 1, and because it ignores SIGTERM, remain alive for now.
    await until(() => readSignals(orphan.signalFile).includes('SIGTERM'), 'loop sends SIGTERM to orphan trial holder on cycle 1', 5_000, 50);
    assert.equal(orphan.child.exitCode, null, 'orphan ignoring SIGTERM is still alive right after SIGTERM');

    // Wait past the 10-second SIGTERM -> SIGKILL grace period and run cycle 2.
    await new Promise(resolve => setTimeout(resolve, 10_500));
    clock += 11_000;
    await runOneCycle();

    // AC-1: within two loop cycles, the orphan process (and its process group) is gone and its slot is free.
    await until(() => orphan.child.exitCode !== null || orphan.child.signalCode !== null, 'orphan process exits after SIGKILL', 5_000, 50);
    assert.equal(orphan.child.signalCode, 'SIGKILL', 'orphan that ignored SIGTERM was ended with SIGKILL');
    await until(() => !pidAlive(orphanGrandchildPid), 'orphan process group grandchild is also gone', 5_000, 50);
    await until(
      async () => !(await liveSlots(slots)).some(entry => entry.owner?.label === testMergeLabel('GY-999'))
        && !heldSlots(slots).some(entry => entry.owner?.label === testMergeLabel('GY-999')),
      'orphan trial slot is freed',
      5_000,
      50,
    );

    // AC-2: in-flight trial, deploy, batch gate, and another project's holder were NEVER signalled and still hold their slots.
    const protectedHolders = [
      { name: 'in-flight trial GY-1', holder: inFlightHolder!, label: testMergeLabel('GY-1') },
      { name: 'deploy', holder: deploy, label: 'deploy abcdef012345' },
      { name: 'batch gate', holder: gate, label: testMergeLabel('batch-gate') },
      { name: 'other project', holder: otherProject, label: testMergeLabel('OTHER-42') },
    ];
    const currentLive = await liveSlots(slots);
    for (const { name, holder, label } of protectedHolders) {
      assert.deepEqual(readSignals(holder.signalFile), [], `${name} holder was never signalled`);
      assert.equal(holder.child.exitCode, null, `${name} holder is still alive`);
      assert.equal(holder.child.signalCode, null, `${name} holder received no fatal signal`);
      assert.ok(currentLive.some(entry => entry.owner?.label === label && entry.owner?.pid === holder.pid), `${name} still holds its slot`);
    }
    } finally {
      for (const kill of cleanups) kill();
    }
  });
});

test('integration:orphan-slot-holder-ended — AC-3: parking an item ends its trial processes so a parked trial takes no later local step or slot', { timeout: 30_000 }, async () => {
  const dir = await temporaryDirectory('parked-trial-ended');
  const slots = join(dir, 'heavy-jobs');
  const runsRoot = join(dir, 'trial-runs');
  mkdirSync(slots, { recursive: true });
  mkdirSync(runsRoot, { recursive: true });
  writeFileSync(join(slots, 'limit'), '4');

  const cleanups: (() => void)[] = [];
  await withEnv({ [slotsDirectoryVariable]: slots, [projectVariable]: config.repository }, async () => {
    try {
    const world = new CycleWorld(1, start);
    const startedFile = join(dir, 'trial.started');
    const localStepFile = join(dir, 'trial.local-step');
    let trialMeta: RunMeta | null = null;
    let launchCount = 0;

    // A real detached trial process (via detachedLaunch, leading its own process group) that starts,
    // waits 1.5s, and THEN takes a later local step and acquires a heavy-job slot.
    const trialScript = `
      import { writeFileSync } from 'node:fs';
      import { acquireVerificationSlot } from ${JSON.stringify(slotsModule)};
      writeFileSync(${JSON.stringify(startedFile)}, String(process.pid));
      setTimeout(async () => {
        writeFileSync(${JSON.stringify(localStepFile)}, 'ran-local-step');
        await acquireVerificationSlot({
          directory: ${JSON.stringify(slots)},
          label: ${JSON.stringify(testMergeLabel('GY-1'))},
          project: ${JSON.stringify(config.repository)},
          step: 'local-only tests',
          pollMs: 25,
        });
        setInterval(() => {}, 60000);
      }, 1500);
    `;

    const reads: MergeWriterReads = mergeWriterReadsFixture({
      ...world.ports(),
      parallel: 1, cores: 8, memory: async () => null,
      launchTrialRun: (spec): TrialRunHandle => {
        launchCount++;
        const runDir = join(runsRoot, `${spec.key}-${launchCount}`);
        mkdirSync(runDir, { recursive: true });
        writeFileSync(trialRunFiles(runDir).spec, JSON.stringify({ version: 1, ...spec, root: dir, base: dir, hidden: [], startedAt: iso(start) }));
        const launch = detachedLaunch(runDir, `${spec.key}-${launchCount}`, process.execPath, ['--import', tsxLoader, '--input-type=module', '-e', trialScript], 'setsid');
        const child = spawn(launch.file, launch.args, {
          detached: true,
          stdio: 'ignore',
          env: { ...process.env, [slotsDirectoryVariable]: slots, [projectVariable]: config.repository },
        });
        child.unref();
        const meta: RunMeta = {
          version: 1, id: `${spec.key}-${launchCount}`, command: process.execPath,
          pid: child.pid ?? null, identity: child.pid ? processIdentity(child.pid) : null,
          containment: 'setsid', unit: null, startedAt: iso(start), timeoutMs: 60_000, exitGraceMs: 0,
        };
        trialMeta = meta;
        writeFileSync(runFiles(runDir).meta, JSON.stringify(meta));
        cleanups.push(() => signalRun(meta, 'SIGKILL'));
        let rejectTrial!: (error: Error) => void;
        const promise = new Promise<MergeTrialRun>((_, reject) => { rejectTrial = reject; });
        promise.catch(() => {});
        return {
          directory: runDir,
          mergeSha: spec.mergeSha,
          trial: (_onStep, _onTiming, signal) => {
            if (signal) {
              const abort = () => { signalRun(meta, 'SIGTERM'); rejectTrial(new Error('cancelled')); };
              if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
            }
            return promise;
          },
          detach: () => {},
          cancel: () => {
            signalRun(meta, 'SIGTERM');
            setTimeout(() => signalRun(meta, 'SIGKILL'), 2_000).unref();
            rejectTrial(new Error('cancelled'));
          },
        };
      },
      stopTrialRun: ref => {
        const meta = trialMeta;
        if (meta) signalRun(meta, 'SIGTERM');
      },
    });

    const state = emptyDaemonState(config);
    let clock = start;
    let parked = false;
    const effects = { mergeWriter: reads, persist: async () => {}, rework: async (work: Work) => { work.reworkRequested = true; } };
    const runOneCycle = async () => {
      clock += 5_000;
      const work = world.snapshot();
      if (parked) {
        work[0]!.humanRequest = {
          id: 'park-1',
          kind: 'goals-and-priorities',
          reason: 'Owner decision needed before landing GY-1',
          needed: 'Decide whether to ship GY-1',
          requestedBy: 'worker-1',
          epoch: 1,
          at: iso(clock),
          recommendation: 'Approve this plan',
          why: 'It unblocks the release.',
        };
      }
      await mergeWriterStep({
        config, state, effects, now: () => clock,
        snapshot: { work, now: iso(clock) },
        performed: [], log: () => {},
      } as unknown as Cycle);
    };

    // Cycle 1: GY-1's trial launches and starts running.
    await runOneCycle();
    await until(() => existsSync(startedFile), 'GY-1 detached trial process starts', 10_000, 25);
    assert.equal(launchCount, 1);

    // Park GY-1 on a human decision before its later local step runs.
    parked = true;

    // Cycle 2: loop sees GY-1 is parked and ends its trial's processes.
    await runOneCycle();
    await until(() => trialMeta !== null && !runAlive(trialMeta), 'parked item trial process group ends', 5_000, 25);

    // Wait past the 1.5s timer when the later local step and slot acquisition would have happened.
    await new Promise(resolve => setTimeout(resolve, 1_800));
    assert.equal(existsSync(localStepFile), false, 'parked trial took no later local step');
    assert.deepEqual(
      (await liveSlots(slots)).filter(entry => entry.owner?.label === testMergeLabel('GY-1')),
      [],
      'parked trial holds no heavy-job slot',
    );

    // Cycle 3: parked GY-1 is NOT queued or re-launched.
    await runOneCycle();
    assert.equal(launchCount, 1, 'parked item does not launch a new trial');
    } finally {
      for (const kill of cleanups) kill();
    }
  });
});
