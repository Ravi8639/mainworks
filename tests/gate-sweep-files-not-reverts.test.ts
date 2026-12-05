import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapGate, gateRecordPath, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { batchGateStep } from '../src/daemon/cycle-batch-gate.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const repository = 'owner/project';

test('unit:gate-sweep-files-not-reverts — a batch whose build and smoke pass is verified at once; a test its post-verify sweep finds failing is filed, never reverted', async () => {
  const { root: checkout, head: before } = await gitRepo({ label: 'gate-sweep-files-not-reverts', origin: true, files: {
    'graphyard.json': JSON.stringify({ gate: { core: ['smoke'] } }), 'e2e/cases/smoke.json': JSON.stringify({ id: 'smoke', steps: [] }) } });
  await writeFile(join(checkout, 'app.ts'), 'export const broken = true;\n');
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'break a test'); git(checkout, 'push', '-q', 'origin', 'HEAD:main');
  const head = git(checkout, 'rev-parse', 'HEAD'), file = gateRecordPath(checkout), now = Date.now();
  await writeGateRecord(file, { ...bootstrapGate(repository, before), diagnosticsAt: new Date(now).toISOString() });
  const trials: { files: string[]; proofs: string[] }[] = [], filed: string[] = [];
  const reads = mergeWriterReadsFixture({
    now: () => now, fetch: async () => head, holds: async () => true, gate: { root: checkout, repository },
    git: async (args, extra) => execFileSync('git', ['-C', checkout, ...args], { env: { ...env, ...extra }, encoding: 'utf8' }),
    trial: async (_commit, files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      trials.push({ files: [...files], proofs });
      return mergeTrialRunFixture({ tests: { passed: 0, failed: files.length ? ['tests/app.test.ts'] : [], files: files.length },
        e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as Partial<MergeTrialRun>);
    },
    push: async () => { throw new Error('the sweep never reverts'); },
    createWork: async (_input, key) => { filed.push(key); return { key: 'GY-90' }; },
  });
  const cycle = { state: emptyDaemonState({ url: 'http://127.0.0.1:1', repository } as never), effects: { mergeWriter: reads } as never,
    snapshot: { work: [], now: new Date(now).toISOString() } as never, performed: [], now: () => now, log: () => {} };

  const first = await batchGateStep(cycle);
  await first!.gate; await first!.diagnostics;
  assert.deepEqual(trials, [{ files: [], proofs: ['e2e:smoke'] }], 'the verdict ran the build and smoke, no test file');
  assert.equal(readGateRecord(file)!.verified, head, 'verified, so the deploy unit serves it');

  const second = await batchGateStep(cycle);
  await second!.gate; await second!.diagnostics;
  assert.deepEqual(trials.slice(1).map(trial => trial.files), [['app.ts'], []], 'the sweep runs the tests the change affects, then the catalog');
  assert.deepEqual(filed, ['diagnostic:test:tests/app.test.ts'], 'the failing test is filed once');
  const record = readGateRecord(file)!;
  assert.equal(record.verified, head);
  assert.equal(record.swept, head);
  assert.equal(record.diagnosticFailures?.['test:tests/app.test.ts']?.commit, head);
  assert.ok(!record.merges.some(merge => merge.reverted), 'nothing is reverted');
});
