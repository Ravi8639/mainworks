import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { useTestStore } from './helpers/test-store.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { itemObservation } from './helpers/observation-fixture.js';
import { deliverThroughLedger } from './helpers/ledger-delivery.js';
import { api, apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import type { Engine } from '../src/engine.js';
import type { Principal, Work } from '../src/model.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
const operator: Principal = { id: 'owner', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'builder', role: 'worker' };
const token = 'snapshot-owner-' + 'x'.repeat(32);
let engine: Engine, url: string;
useTestStore('work-snapshot-open-only', { credentials: [{ ...operator, token }] }, ctx => { ({ engine, url } = ctx); });
const head = 'a'.repeat(40), base = 'b'.repeat(40), merge = 'c'.repeat(40);
const review = 'Detailed independent review. '.repeat(6000);

test('integration:work-snapshot-open-only — first load stays below 2 MB with 4,000 deliveries and 20 open items; details and subsequent reads remain complete', async () => {
  const root = await temporaryDirectory('snapshot-workload');
  let delivered!: Work;
  const open: Work[] = [];
  // Real creation, claim, submission, independent observation and ledger delivery writes.
  // Only the external checkout ancestry read is doubled by deliverThroughLedger.
  for (let n = 0; n < 4020; n++) {
    const workspace = await temporaryDirectory(`item-${n}`, root);
    let item = await lifecycle(engine, operator, { type: 'chore', title: `Snapshot workload ${n}`, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }] }, { claim: worker, workspace: { path: workspace }, submit: { pr: n + 1 } });
    item = await engine.observe(item.id, item.revision, itemObservation(item, head, base, { files: [], reviews: [{ reviewer: 'independent', sha: head, state: 'APPROVED', body: review }] }));
    if (n < 4000) delivered = await deliverThroughLedger(engine, item.id, merge);
    else open.push(item);
  }
  const read = async (suffix = '') => {
    const response = await fetch(`${url}/api/work-snapshot${suffix}`, { headers: { Authorization: `Bearer ${token}` } });
    const text = await response.text(); assert.equal(response.status, 200, text.slice(0, 300));
    return { bytes: Buffer.byteLength(text), body: JSON.parse(text) };
  };
  const first = await read();
  assert.ok(first.bytes < 2_000_000, `first snapshot is ${first.bytes} bytes`);
  assert.deepEqual(first.body.work.map((w: Work) => w.id).sort(), open.map(w => w.id).sort());
  assert.equal(first.body.counts.delivered, 4000);
  const detail = await apiOk(url, token, `work/${delivered.key}`);
  assert.equal(detail.stage, 'done');
  assert.equal(detail.observation.reviews[0].body, review);
  assert.equal(detail.mergeLedger.state, 'reconciled');
  assert.equal((await api(url, token, 'work/GY-999999')).status, 404);
  const target = open[0]!;
  await apiOk(url, token, `work/${target.id}/close`, { body: { kind: 'obsolete', reason: 'No longer needed' } });
  assert.equal((await api(url, token, `work/${target.id}/close`, { body: { kind: 'obsolete', reason: 'Again' } })).status, 409);
  const next = await read(`?since=${encodeURIComponent(first.body.cursor)}`);
  assert.ok(next.bytes < 2_000_000);
  assert.equal(next.body.work.length, 19);
  assert.ok(!next.body.work.some((w: Work) => w.id === target.id));
  assert.equal(next.body.counts.closed, 1);
  const closed = await read('?view=closed');
  assert.equal(closed.body.work.length, 4001);
  assert.ok(closed.body.work.some((w: Work) => w.id === delivered.id));
  assert.equal((await read('?since=expired-cursor')).body.work.length, 19);
});
