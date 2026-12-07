import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Principal, Work } from '../src/model.js';
import type { Engine } from '../src/engine.js';
import type { Store } from '../src/store.js';
import { workerPrompt } from '../src/master/dispatch.js';
import { reviewPrompt, reviewRecordSchema, reviewRetryPrompt } from '../src/reviewer.js';
import { neededRework } from '../src/daemon/rework.js';
import { GoalSeam } from '../web/pages/goals.js';
import { api, apiOk } from './helpers/api.js';
import { observationFixture } from './helpers/observation-fixture.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5234: a goal's first item carries a seam spec — where the code goes, what to reuse, what is out
// of scope. The loop's snapshot read attaches it to each of the goal's items; the builder's prompt and
// the reviewer's criteria quote it, the goal page lists it, and a review that names a broken seam line
// as BLOCKING sends the item back to rework. A goal without one changes nothing.

const repository = 'owner/seams';
const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const master: Principal = { id: 'graphyard-master-seams-operator', role: 'operator-agent', scope: { repositories: [repository], workItems: ['*'] } };
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'s'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
const H = 'a'.repeat(40), B = 'b'.repeat(40);
const hashOf = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

let store: Store, engine: Engine, url: string;
useTestStore('goal-seam-spec', { repository, credentials }, ctx => {
  ({ store, engine, url } = ctx);
  engine.operatorAuthorizer = async (_db, _now, actor) => actor;
});

const goal = 'Faster trials';
const seam = 'Code goes in src/merge-writer/trial-cache.ts.\nReuse src/child-runner.ts for every process.\nOut of scope: the dashboard (web/).';
const create = (body: Record<string, unknown>) => apiOk(url, tokenOf(admin), 'work', { body: { reason: 'fixture', type: 'feature', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:goal-seam-spec'] }], ...body } }) as Promise<Work>;
const snapshot = async (view: string) => ((await apiOk(url, tokenOf(coordinator), `work-snapshot?view=${view}`)) as { work: Work[] }).work;
const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
const cli = '/opt/mainworks/bin/mainworks.mjs';
const builderPrompt = (work: Work) => workerPrompt({ cliPath: cli }, work, { principal: 'graphyard-claude-1' }, 1);
const plane = (work: Work) => ({ head: H, baseTip: B, ...(work.goalSeam ? { seam: work.goalSeam } : {}) });
const codeReview = (work: Work) => reviewPrompt({ repository, cliPath: cli }, { key: work.key, pr: 1, sha: H, baseSha: B, policyRevision: 1 }, undefined, undefined, work.criteria, undefined, ['src/a.ts'], null, null, null, plane(work));
const productReview = (work: Work) => reviewPrompt({ repository, cliPath: cli }, { key: work.key, pr: 1, sha: H, baseSha: B, policyRevision: 1 }, undefined, undefined, work.criteria, undefined, ['web/a.tsx'], null, null, null, { ...plane(work), product: true, noApp: true });
const lines = seam.split('\n');

test('e2e:goal-seam-spec — a goal\'s seam spec reaches the builder and reviewer of each of its items, shows on the goal page, a BLOCKING seam line sends the item to rework, and a goal without one changes nothing', async () => {
  // The Lead files the goal's first item with its seam, then a second item under the goal, and an item of a goal with none.
  const first = await create({ title: goal, goal, why: 'Trials finish sooner, so changes land sooner.', simplest: 'Cache the trial checkout.', seam });
  const second = await create({ title: 'Reuse the trial checkout', goal, why: 'A trial skips the clone.', simplest: 'Keep one checkout per base.' });
  const plain = await create({ title: 'Plain change', goal: 'Plain goal', why: 'Something users want.', simplest: 'One small edit.' });
  assert.equal((await stored(first.id)).seam, seam, 'the seam is stored on the goal\'s first item');

  // The loop's reads attach the goal's seam to each of its items, and to none of the other goal's.
  for (const view of ['coordination', 'bounded']) {
    const items = await snapshot(view);
    const by = (id: string) => items.find(item => item.id === id)!;
    assert.deepEqual([by(first.id).goalSeam, by(second.id).goalSeam, by(plain.id).goalSeam], [seam, seam, undefined], `${view} view`);
  }
  const items = await snapshot('coordination');
  const [firstItem, secondItem, plainItem] = [first, second, plain].map(created => items.find(item => item.id === created.id)!);

  // The builder's prompt quotes every seam line, for each item of the goal.
  for (const work of [firstItem, secondItem]) {
    const prompt = builderPrompt(work);
    for (const line of lines) assert.ok(prompt.includes(line), `${work.key}'s builder prompt names: ${line}`);
    assert.match(prompt, /Your goal's seam spec says where the code goes, what to reuse and what is out of scope; stay inside it/);
  }
  // The reviewer's request judges each seam line as a criterion, in the code review, its retry and the product review.
  for (const work of [firstItem, secondItem]) {
    for (const prompt of [codeReview(work), productReview(work)]) {
      for (const line of lines) assert.ok(prompt.includes(line), `${work.key}'s review request names: ${line}`);
      assert.match(prompt, /The goal's seam spec is a criterion too: .* A change that breaks one of its lines is REQUEST_CHANGES, with a BLOCKING: line naming the seam line it breaks\./s);
    }
    // The launch records the seam with its review inputs, so the launcher's re-prompt carries it too.
    const record = reviewRecordSchema.parse({ id: randomUUID(), key: work.key, pr: 1, sha: H, baseSha: B, policyRevision: 1, profile: 'review', agentName: 'review-1', pane: null, sessionDirectory: '/tmp/r', requestedAt: new Date().toISOString(), tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), state: 'pending', mode: 'control-plane',
      reviewInputs: { criteria: work.criteria, scenarioRequirements: work.scenarioRequirements, ...(work.goalSeam ? { seam: work.goalSeam } : {}) } });
    assert.equal(record.reviewInputs!.seam, seam);
    const retry = reviewRetryPrompt(repository, record, undefined, cli);
    for (const line of lines) assert.ok(retry.includes(line), `${work.key}'s retry prompt names: ${line}`);
  }

  // A goal without a seam changes nothing: the prompts are those of the same item with no goal at all.
  const { goal: _goal, ...goalless } = plainItem;
  assert.equal(builderPrompt(plainItem), builderPrompt(goalless as Work));
  assert.equal(codeReview(plainItem), codeReview(goalless as Work));
  assert.equal(productReview(plainItem), productReview(goalless as Work));
  assert.doesNotMatch(builderPrompt(plainItem) + codeReview(plainItem), /seam spec/);

  // One item's read carries its goal's seam too: the goal page reads it from the goal's first item, and
  // `review self` judges a builder's own diff by it; the other goal's item reads none.
  const read = await apiOk(url, tokenOf(admin), `work/${first.key}`) as Work;
  assert.equal(((await apiOk(url, tokenOf(admin), `work/${second.key}`)) as Work).goalSeam, seam);
  assert.equal(((await apiOk(url, tokenOf(admin), `work/${plain.key}`)) as Work).goalSeam, undefined);
  const page = renderToStaticMarkup(createElement(GoalSeam, { seam: read.goalSeam! }));
  assert.match(page, /<section class="panel goal-seam" aria-label="Seam spec"><h2>Seam spec<\/h2><ul>/);
  for (const line of lines) assert.ok(page.includes(`<li>${line}</li>`), `the goal page lists: ${line}`);

  // Revising the seam on the goal's first item reaches every item of the goal on the next read.
  const revised = `${seam}\nKeep the cache under .graphyard/trial-cache/.`;
  const current = await stored(first.id);
  await apiOk(url, tokenOf(admin), `work/${first.id}/requirements`, { body: { reason: 'tighten the seam', expectedPolicyRevision: current.policyRevision, criteria: current.criteria, dependencies: [], exclusiveResources: [], producerProofs: [], seam: revised } });
  assert.deepEqual((await snapshot('coordination')).filter(item => item.goal === goal).map(item => item.goalSeam), [revised, revised]);

  // A review naming a broken seam line as BLOCKING holds the head and sends the item back to rework.
  const candidate = { sha: H, baseSha: B, pr: 7, branch: 'graphyard/gy-seam-1', author: 'graphyard-claude-1' };
  await store.pool.query('UPDATE work_items SET document = document || $2::jsonb WHERE id=$1', [second.id, JSON.stringify({
    stage: 'review', ready: true, epoch: 1, candidate, submission: { epoch: 1, pr: 7 }, implementers: ['graphyard-claude-1'],
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'graphyard-claude-1' }],
    observation: observationFixture(candidate, { source: 'control-plane', protected: false, files: ['src/store/pools.ts'], scopeFiles: [{ path: 'src/store/pools.ts', status: 'modified', sha: 'c'.repeat(40), additions: 1, deletions: 0, binary: false }] }) })]);
  const token = randomBytes(32).toString('hex');
  const launched = await api(url, tokenOf(coordinator), `work/${second.id}/review-launch`, { body: { reviewer: 'review-claude-1', head: H, baseTip: B, tokenHash: hashOf(token), expiresAt: new Date(Date.now() + 3_600_000).toISOString() } });
  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  const body = `Reviewed head ${H} against base ${B}. AC-1 met.\nBLOCKING: src/store/pools.ts:3 — breaks the seam line "Code goes in src/merge-writer/trial-cache.ts.": the cache lives in the pool module`;
  const posted = await api(url, token, `work/${second.id}/review-verdict`, { body: { event: 'REQUEST_CHANGES', body, sha: H, token } });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const reviewed = await stored(second.id);
  const rework = neededRework(reviewed);
  assert.ok(rework, 'the standing change request calls for rework');
  assert.match(rework.reason, /BLOCKING: src\/store\/pools\.ts:3 — breaks the seam line "Code goes in src\/merge-writer\/trial-cache\.ts\."/);
  await engine.execute(master, 'rework', second.id, { previousWorkerStopped: true, binding: rework.binding, reason: rework.reason }, randomUUID());
  const returned = await stored(second.id);
  assert.equal(returned.reworkRequested, true, 'the item returns to a builder');
  assert.match(returned.lastRework?.reason ?? JSON.stringify(returned), /breaks the seam line/);
});
