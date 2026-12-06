import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrapGate, runDiagnostics } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { flowNumbers } from '../src/flow-numbers.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-5101: the post-verify sweep reruns a failing case once before filing; a pass on the rerun is a flake that files nothing,
// a second failure files one item naming the host and its load during both runs, and cases failing on one assertion share one item.

const verified = 'b'.repeat(40), swept = 'a'.repeat(40);
const cases = ['flaky', 'broken', 'login', 'board'];
const failures: Record<string, string> = { broken: 'step 1 open the page: expected 200, received 500', login: 'step 2 sign in: locator.click: Timeout 30000ms exceeded', board: 'step 2 sign in: locator.click: Timeout 30000ms exceeded' };

test('unit:sweep-reruns-before-filing — a sweep case that passes its rerun files nothing and counts as a flake; one failing twice files once naming the host and its load in both runs; two failing on one assertion share one item', async () => {
  const filed: { key: string; title: string; description: string }[] = [], ran: string[][] = [];
  const reads = mergeWriterReadsFixture({
    now: () => Date.parse('2026-12-06T13:40:00Z'),
    git: async args => args[0] === 'ls-tree' ? cases.map(id => `${id}.json`).join('\n') : '',
    trial: async (_commit, _files, item) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      if (!proofs.length) return mergeTrialRunFixture(); // the sweep's affected tests pass
      ran.push(proofs);
      // The first run fails every case; the rerun fails all but `flaky`.
      const failing = (id: string) => id in failures || (id === 'flaky' && ran.length === 1);
      return mergeTrialRunFixture({ e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: failing(proof.slice(4)) ? 1 : 0,
        ...(failing(proof.slice(4)) ? { failingStep: failures[proof.slice(4)] ?? 'step 1 load: net::ERR_TIMED_OUT' } : {}) })) } as unknown as Partial<MergeTrialRun>);
    },
    createWork: async (input, key) => { filed.push({ key, title: input.title, description: input.description }); return { key: `GY-${filed.length}` }; },
  });
  const loads = [{ host: 'builder-7', cores: 24, load: 88.4 }, { host: 'builder-7', cores: 24, load: 61.2 }];
  const record = { ...bootstrapGate('owner/project', verified), swept, diagnosticsAt: new Date(reads.now()).toISOString() };

  const failed = await runDiagnostics({ ...batchGatePorts({ ...reads, git: reads.git! }, []), hostLoad: () => loads.shift()! }, record);

  assert.deepEqual(ran.map(proofs => proofs.length), [4, 4], 'the catalog ran, then its four failing cases reran once');
  assert.deepEqual(failed?.sort(), ['e2e:board', 'e2e:broken', 'e2e:login'], 'only the cases that failed twice are failures');
  assert.ok(!filed.some(entry => entry.description.includes('e2e:flaky')), 'the case that passed its rerun files nothing');
  assert.deepEqual(record.flakes?.map(flake => flake.file), ['e2e:flaky'], 'it is recorded as a flake');
  assert.deepEqual(flowNumbers([], 6, reads.now() + 1, record.flakes).flakyChecks.map(check => check.check), ['e2e:flaky'], 'and counted as one in the flow numbers');

  assert.equal(filed.length, 2, 'one item for the case failing twice, one for the two sharing an assertion');
  const broken = filed.find(entry => entry.key === 'diagnostic:e2e:broken');
  assert.ok(broken, 'the case failing twice files its own item');
  assert.match(broken.description, /builder-7/, 'naming the host');
  assert.match(broken.description, /88\.4 on 24 cores during the first run and 61\.2 during the rerun/, 'and its load average during both runs');
  const shared = filed.find(entry => entry !== broken)!;
  assert.match(shared.description, /e2e:login/);
  assert.match(shared.description, /e2e:board/);
  assert.match(shared.description, /locator\.click: Timeout 30000ms exceeded/, 'naming the assertion they share');
  assert.match(shared.description, /builder-7.*88\.4.*61\.2/s, 'and the host load');
});
