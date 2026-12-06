import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import type { Store } from '../src/store.js';
import type { Principal, Work } from '../src/model.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { goalReviewStep } from '../src/daemon/goal-review.js';
import { runGoalReview, type GoalReviewInput, type GoalReviewPorts } from '../src/goal-review.js';
import { goalAnchor, goalDelivered, goalItems, goalReviewLine, goalReviewViewports, goalShotName } from '../src/model/goal-review.js';

// GY-5104: when a deploy makes a goal's last open item live, the loop launches one goal review that opens
// the goal's pages on the install's own running dashboard at 1280x800 and 390x844, judges them against
// the goal's stated outcome, keeps the screenshots on the goal and files each shortfall as an item under
// it. The goal is delivered only once a review finds none. Over a real control plane: the review, its
// screenshots and the filed items are real writes; only the browser and the model are stood in for.

const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
useTestStore('goal-review-on-live-install', { repository: 'owner/project', credentials }, ctx => { ({ store, url } = ctx); });
const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
const all = async () => (await store.pool.query('SELECT document FROM work_items')).rows.map(row => row.document as Work);

const goal = 'Readable map of Mainworks';
const outcome = 'The owner reads the whole Map of Mainworks at a glance on a laptop and a phone.';
const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

async function insertDone(key: string, title: string, mergeSha: string, fields: Partial<Work> = {}) {
  const work = workFixture({ id: randomUUID(), key, title, goal, why: `${title} helps the owner.`, stage: 'done', ready: true, criteria: [{ id: 'AC-1', text: `Item criterion of ${key}`, proofs: ['unit:x'] }],
    delivery: { mergedAt: new Date().toISOString(), mergeSha, authorizationRevision: 1 }, ...fields });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  return work;
}

test('unit:goal-review-on-live-install — the deploy that makes a goal\'s last item live launches one goal review on the running dashboard at both viewports; its screenshots are kept on the goal, each shortfall is filed under the goal, and the goal is delivered only once a review finds none', async () => {
  const { root } = await gitRepo({ label: 'goal-review-repo' });
  const shotsDir = await temporaryDirectory('goal-review-shots');
  const commit = (message: string) => { git(root, 'commit', '--allow-empty', '-q', '-m', message); return git(root, 'rev-parse', 'HEAD'); };
  const base = commit('base'), first = commit('GY-1'), last = commit('GY-2');

  const anchor = await insertDone('GY-1', goal, first, { why: outcome });
  const second = await insertDone('GY-2', 'Map columns fit 390 px', last, { stage: 'acceptance' as Work['stage'], delivery: undefined });

  // The stood-in browser and model, and the real control plane every write goes through.
  const captures: { goal: string; pages: string[] }[] = [], prompts: string[] = [];
  let answer = JSON.stringify({ shortfalls: [{ finding: 'The Map is an unreadable 270 px column at 1280 px.', screenshot: goalShotName('map', 1280) }] });
  const ports: GoalReviewPorts = {
    url: 'http://install.example',
    capture: async input => {
      captures.push(input);
      return Promise.all(input.pages.flatMap(page => goalReviewViewports.map(async ({ width }) => {
        const path = join(shotsDir, goalShotName(page, width));
        await writeFile(path, png);
        return { name: goalShotName(page, width), path };
      })));
    },
    judge: async prompt => { prompts.push(prompt); return `Reviewed.\n${answer}`; },
    createWork: async (body, requestId) => apiOk(url, tokenOf(admin), 'work', { body, key: requestId }),
    record: async (item, body, requestId) => apiOk(url, tokenOf(coordinator), `work/${item.id}/goal-review`, { body, key: requestId }),
  };
  const launched: string[] = [];
  const config = loopConfig({ cliPath: '/bin/graphyard' });
  const state = loopState(config);
  const cycle = async (served: string) => {
    const effects = loopEffects({ persist: async () => {}, servingCommit: () => served, goalReview: (input: GoalReviewInput) => { launched.push(input.goal); return runGoalReview(input, ports); },
      mergeWriter: mergeWriterReadsFixture({ serveRecord: async () => null, git: async args => git(root, ...args), gate: { root, repository: config.repository } }) } as unknown as Partial<DaemonEffects>);
    const runs = await goalReviewStep({ config, state, effects, snapshot: { work: await all(), now: new Date().toISOString() }, clock: Date.now(), log: () => {} } as unknown as Cycle);
    await Promise.all(runs);
  };

  // The first served commit is only remembered; a deploy that leaves an item of the goal open launches nothing.
  await cycle(base);
  await cycle(first);
  assert.deepEqual(launched, [], 'no review while an item of the goal is still open');

  // The last item merges and the deploy serving it makes the goal live: one review.
  await store.pool.query('UPDATE work_items SET document=$2 WHERE id=$1', [second.id, JSON.stringify({ ...second, stage: 'done', delivery: { mergedAt: new Date().toISOString(), mergeSha: last, authorizationRevision: 1 } })]);
  assert.equal(goalReviewLine(goalItems(await all(), goal)), 'Goal review waits for the deploy');
  await cycle(last);
  assert.deepEqual(launched, [goal], 'one goal review launch');
  assert.deepEqual(captures, [{ goal, pages: ['goals', 'map'] }], 'the goal on the Goals page, and the page its outcome names');
  assert.match(prompts[0]!, new RegExp(`The goal's stated outcome: ${outcome}`), 'judged against the goal\'s stated outcome');
  assert.match(prompts[0]!, /http:\/\/install\.example/, 'on the install\'s running dashboard');
  assert.doesNotMatch(prompts[0]!, /Item criterion of/, 'not against item criteria');

  // The review and its screenshots are kept on the goal; the shortfall is an item under the goal with its screenshot.
  const reviewed = (await stored(anchor.id)).goalReview!;
  const names = ['goals', 'map'].flatMap(page => [1280, 390].map(width => goalShotName(page, width)));
  assert.deepEqual([reviewed.state, reviewed.goal, [...reviewed.screenshots].sort(), reviewed.items.sort()], ['shortfalls', goal, [...names].sort(), ['GY-1', 'GY-2']]);
  for (const name of names) {
    const shot = await fetch(`${url}/api/work/${anchor.id}/product-review/screenshots/${name}`, { headers: { Authorization: `Bearer ${tokenOf(admin)}` } });
    assert.equal(shot.status, 200, `${name} is served on the goal`);
    assert.deepEqual(Buffer.from(await shot.arrayBuffer()), png);
  }
  assert.equal(reviewed.shortfalls.length, 1);
  const filed = (await all()).find(item => item.key === reviewed.shortfalls[0]!.key)!;
  assert.ok(filed, 'the shortfall names the item it filed');
  assert.equal(filed.goal, goal, 'filed under the goal');
  assert.match(filed.title, /unreadable 270 px column/);
  assert.match(filed.description, new RegExp(`Screenshot: ${goalShotName('map', 1280)}`), 'with its screenshot');
  assert.equal(filed.stage === 'done', false);

  // AC-2: not delivered while a shortfall stands; another deploy of unrelated work launches nothing more.
  assert.equal(goalDelivered(goalItems(await all(), goal)), false);
  assert.equal(goalReviewLine(goalItems(await all(), goal)), null, 'the filed item keeps the goal open');
  await cycle(commit('unrelated'));
  assert.deepEqual(launched, [goal], 'still one launch');

  // The shortfall's fix goes live: the goal is reviewed again, and with nothing short it is delivered.
  const fix = commit(filed.key);
  await store.pool.query('UPDATE work_items SET document=$2 WHERE id=$1', [filed.id, JSON.stringify({ ...filed, stage: 'done', delivery: { mergedAt: new Date().toISOString(), mergeSha: fix, authorizationRevision: 1 } })]);
  answer = JSON.stringify({ shortfalls: [] });
  await cycle(fix);
  assert.deepEqual(launched, [goal, goal], 'one review for the deploy that made the fix live');
  const items = goalItems(await all(), goal);
  assert.equal(goalAnchor(items)?.goalReview?.state, 'delivered');
  assert.equal(goalDelivered(items), true);
  assert.equal(goalReviewLine(items), 'Delivered');

  // A review that cannot open the dashboard says why and is not delivered.
  const failing = await runGoalReview({ goal, anchor: goalAnchor(items)!, items }, { ...ports, capture: async () => { throw new Error('the dashboard at http://install.example is unreachable'); } });
  assert.deepEqual([failing.state, failing.reason], ['could-not-run', 'the dashboard at http://install.example is unreachable']);
  assert.equal(goalDelivered(goalItems(await all(), goal)), false);
  assert.match(goalReviewLine(goalItems(await all(), goal))!, /^Goal review could not run: the dashboard/);

  // A launch whose first write the control plane refuses is not lost with the deploy that owed it: the next cycle tries again.
  const quiet = 'Quiet alerts', alertsSha = commit('GY-9');
  const alerts = workFixture({ id: randomUUID(), key: 'GY-9', title: quiet, goal: quiet, why: 'The owner hears only what needs them.', stage: 'done', delivery: { mergedAt: new Date().toISOString(), mergeSha: alertsSha, authorizationRevision: 1 } });
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [alerts.id, JSON.stringify(alerts)]);
  const record = ports.record;
  let refusals = 1;
  ports.record = async (item, body, requestId) => { if (refusals-- > 0) throw new Error('Mainworks refused work/goal-review (503)'); return record(item, body, requestId); };
  await cycle(alertsSha);
  assert.deepEqual(launched.slice(2), [quiet]);
  assert.equal((await stored(alerts.id)).goalReview, undefined, 'nothing recorded while refused');
  assert.ok(state.goalReview.pending.includes(quiet), 'the goal stays owed on the cursor');
  await cycle(alertsSha);
  assert.deepEqual(launched.slice(2), [quiet, quiet], 'tried again without a new deploy');
  assert.equal((await stored(alerts.id)).goalReview?.state, 'delivered');
  await cycle(alertsSha);
  assert.deepEqual(state.goalReview.pending, [goal], 'settled once its review stands; the goal whose review could not run stays owed');
  await cycle(alertsSha);
  assert.equal(launched.length, 4, 'and never again for the same items');
});
