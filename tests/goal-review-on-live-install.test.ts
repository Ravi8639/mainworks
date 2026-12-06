import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import type { ChildRun } from '../src/child-runner.js';
import type { HeadlessExec } from '../src/headless-session.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { daemonStateSchema } from '../src/daemon/state.js';
import { goalReviewStep } from '../src/daemon/goal-review.js';
import type { GoalReviewInput } from '../src/goal-review.js';
import type { selectAccount } from '../src/master/environments.js';
import { goalReviewOnInstall } from '../src/master/goal-review.js';
import { goalAnchor, goalDelivered, goalItems, goalPages, goalReviewLine, goalReviewViewports, goalShotName, parseGoalReviewAnswer } from '../src/model/goal-review.js';
import type { Principal, Work } from '../src/model.js';
import type { Store } from '../src/store.js';

// GY-5104: when a deploy makes a goal's last open item live, the loop launches one goal review that opens
// the goal's pages on the install's own running dashboard at 1280x800 and 390x844, judges them against
// the goal's stated outcome, keeps the screenshots on the goal and files each shortfall as an item under
// it. The goal is delivered only once a review finds none.
//
// Over a real control plane: the loop's own step launches the review the loop runs, the board is read as
// the loop reads it, the verdict is the coordinator's write and each shortfall item the operator agent's —
// the identities an install gives the loop. Only the browser and the model are stood in for, each at its
// own boundary; the browser's own script runs for real in tests/goal-review-pages-capture.test.ts.

const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const operatorToken = `goal-review-operator-agent-${'z'.repeat(32)}`;
const credentials = [admin, coordinator].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const tokenOf = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, url: string;
useTestStore('goal-review-on-live-install', { repository: 'owner/project', credentials }, async ctx => {
  ({ store, url } = ctx);
  // The operator agent the loop files shortfall items as, set up as an install sets one up.
  await apiOk(url, tokenOf(admin), 'operator-agents', { body: { id: 'master-operator-agent', displayName: 'Master Operator Agent', capabilities: [], scope: { repositories: ['owner/project'], workItems: ['*'] }, token: operatorToken, reason: 'File the goal review\'s shortfall items' } });
});

const all = async () => (await store.pool.query('SELECT document FROM work_items')).rows.map(row => row.document as Work);
const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
const events = async (id: string) => (await store.pool.query('SELECT actor, kind FROM events WHERE work_id=$1 ORDER BY seq', [id])).rows as { actor: string; kind: string }[];
/** The loop's own read of the board: the coordination view, with the loop's credential. */
const coordination = async () => {
  const response = await fetch(`${url}/api/work-snapshot`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}`, 'X-Graphyard-View': 'coordination' } });
  assert.equal(response.status, 200);
  return await response.json() as { work: Work[]; now: string };
};

const finding = 'The Map is an unreadable 270 px column at 1280 px.';

test(`unit:goal-review-on-live-install — the deploy that makes a goal's last item live launches one goal review on the running dashboard at both viewports; its screenshots are kept on the goal, each shortfall is filed under the goal, and the goal is delivered only once a review finds none`, { timeout: 120_000 }, async () => {
  const { root } = await gitRepo({ label: 'goal-review-repo' });
  const scratch = await temporaryDirectory('goal-review-loop');
  const credentialFile = join(scratch, 'coordinator.token');
  await writeFile(credentialFile, tokenOf(coordinator), { mode: 0o600 });
  const commit = (message: string, committerDate?: string) => {
    if (committerDate) process.env.GIT_COMMITTER_DATE = committerDate;
    try { git(root, 'commit', '--allow-empty', '-q', '-m', message); } finally { delete process.env.GIT_COMMITTER_DATE; }
    return git(root, 'rev-parse', 'HEAD');
  };
  // One merge from before this week; the rest are this week's.
  const settled = commit('settled imports', new Date(Date.now() - 8 * 24 * 3_600_000).toISOString());
  const base = commit('base'), first = commit('GY-1'), last = commit('GY-2');
  const merged = (mergeSha: string) => ({ mergedAt: new Date().toISOString(), mergeSha, authorizationRevision: 1 });
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  const goal = 'Readable map of Mainworks', outcome = 'The owner reads the whole Map of Mainworks at a glance on a laptop and a phone.';
  const item = (key: string, title: string, extra: Partial<Work> = {}) => workFixture({ id: randomUUID(), key, title, goal, why: `${title} helps the owner.`, stage: 'done', ready: true,
    criteria: [{ id: 'AC-1', text: `Item criterion of ${key}`, proofs: ['unit:x'] }], delivery: merged(base), ...extra });
  const other = (key: string, title: string, mergeSha: string) => workFixture({ id: randomUUID(), key, title, goal: title, why: `${title} helps the owner.`, stage: 'done', delivery: merged(mergeSha) });
  const anchor = item('GY-1', goal, { why: outcome, delivery: merged(first) });
  const lastItem = item('GY-2', 'Map columns fit 390 px', { stage: 'acceptance' as Work['stage'], delivery: undefined });
  const quiet = other('GY-9', 'Quiet alerts', base), deploys = other('GY-7', 'Clear deploys', base), imports = other('GY-8', 'Settled imports', settled);
  const insert = async (...work: Work[]) => { for (const entry of work) await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [entry.id, JSON.stringify(entry)]); };
  const deliver = (work: Work, mergeSha: string) => store.pool.query('UPDATE work_items SET document=$2 WHERE id=$1', [work.id, JSON.stringify({ ...work, stage: 'done', delivery: merged(mergeSha) })]);
  await insert(anchor, lastItem, quiet, deploys, imports);

  // The stood-in browser and model, each doing what the real one does at its boundary: the capture writes
  // every page at both viewports and reports what it measured; the judge answers from the prompt it was given.
  const captures: { url: string; pages: string[]; viewports: string[] }[] = [], prompts: string[] = [], lines: string[] = [];
  let hold: Promise<void> | null = null, release: (() => void) | undefined, captured = () => {}, dashboardDown = false, refusals = 0, skew = 0;
  let answer = (prompt: string) => /"(?:Quiet alerts|Clear deploys)"/.test(prompt) ? JSON.stringify({ shortfalls: [] })
    : `Reviewed.\n${JSON.stringify({ shortfalls: [{ finding, screenshot: goalShotName('map', 1280) }] })}`;
  const run: ChildRun = async (command, args) => {
    assert.equal(command, process.execPath, 'the capture is the loop\'s own child process');
    assert.ok(args![0]!.endsWith('scripts/goal-review-pages.mjs'), `the capture runs the goal review's script: ${args![0]}`);
    const arg = (name: string) => args![args!.indexOf(name) + 1]!;
    assert.equal((await readFile(arg('--token-file'), 'utf8')).trim(), tokenOf(coordinator), 'signed in with the loop\'s own credential');
    const pages = arg('--pages').split(','), out = arg('--out');
    captures.push({ url: arg('--url'), pages, viewports: arg('--viewports').split(',') });
    if (arg('--goal') === 'Quiet alerts') { captured(); await hold; }
    if (dashboardDown) throw new Error('node scripts/goal-review-pages.mjs exited with code 1: Target page, context or browser has been closed');
    const shots: string[] = [], notes: Record<string, string> = {};
    for (const page of pages) for (const { width } of goalReviewViewports) {
      const name = goalShotName(page, width);
      await writeFile(join(out, name), png);
      shots.push(name);
      if (page === 'map' && width === 390) notes[name] = 'the page scrolls 40 px sideways at 390 px';
    }
    return JSON.stringify({ shots, notes });
  };
  const headless: HeadlessExec = async (_command, args, options) => {
    const prompt = options.stdin ?? args.find(arg => arg.includes('You are the goal reviewer')) ?? args.at(-1) ?? '';
    prompts.push(prompt);
    return answer(prompt);
  };
  const select: typeof selectAccount = async () => ({ account: { name: 'goal-review', kind: 'claude', environment: {} } as never, health: null, skipped: [], release: async () => true });
  const mutate = async (path: string, body: unknown, requestId?: string) => {
    if (refusals > 0) { refusals--; throw new Error(`Mainworks refused ${path} (503)`); }
    return apiOk(url, tokenOf(coordinator), path, { body, key: requestId });
  };
  const createWork = (body: unknown, requestId: string) => apiOk(url, operatorToken, 'work', { body, key: requestId });

  const config = loopConfig({ url, credentialFile, cliPath: '/bin/graphyard' });
  const state = loopState(config);
  const launched: string[] = [];
  const cycle = async (served: string, wait = true) => {
    const snapshot = await coordination();
    const effects = loopEffects({
      persist: async () => {},
      servingCommit: () => served,
      goalReview: (input: GoalReviewInput) => { launched.push(input.goal); return goalReviewOnInstall(root, config, input, { run, headless, select, mutate, createWork }); },
      mergeWriter: mergeWriterReadsFixture({ serveRecord: async () => null, git: async args => git(root, ...args), gate: { root, repository: config.repository } }),
    } as unknown as Partial<import('../src/daemon/effects.js').DaemonEffects>);
    const runs = await goalReviewStep({ config, state, effects, snapshot: { work: snapshot.work, now: snapshot.now }, clock: Date.parse(snapshot.now) + skew, log: (line: string) => lines.push(line) } as unknown as Cycle);
    return wait ? Promise.all(runs) : runs;
  };

  // The loop's first read of what is served owes one review to each goal it already serves live, merged
  // this week — one at a time — and none to one merged before this week.
  hold = new Promise<void>(resolve => { release = resolve; });
  const capturing = new Promise<void>(resolve => { captured = resolve; });
  const [quietRun] = await cycle(base, false);
  await capturing;
  assert.deepEqual(launched, ['Quiet alerts'], 'a goal the install already serves live is owed one review, found by its merge this week');
  assert.ok(lines.some(line => line.includes('goal review of "Quiet alerts" launched')), 'the launch is logged');
  assert.deepEqual(daemonStateSchema.parse(JSON.parse(JSON.stringify(state))).goalReview.pending, ['Quiet alerts', 'Clear deploys'], 'the goals a deploy made live are kept on the loop\'s cursor as it is persisted');
  assert.deepEqual((await coordination()).work.find(work => work.key === 'GY-9')!.goalReview?.state, 'running', 'the board shows the review running');

  // While it runs, a deploy that leaves the map goal's last item open launches nothing, and the other live goal waits.
  await cycle(first);
  assert.deepEqual(launched, ['Quiet alerts']);
  release!(); hold = null;
  await quietRun;
  assert.equal((await stored(quiet.id)).goalReview?.state, 'delivered');
  await cycle(first);
  assert.deepEqual(launched, ['Quiet alerts', 'Clear deploys'], 'the next owed goal is reviewed once the first settles');
  assert.equal((await stored(deploys.id)).goalReview?.state, 'delivered');
  await cycle(first);
  assert.deepEqual(launched, ['Quiet alerts', 'Clear deploys'], 'and never again for the same items');
  assert.deepEqual(state.goalReview.pending, [], 'each settled review leaves the cursor');
  assert.equal((await stored(imports.id)).goalReview, undefined, 'a goal merged before this week rests unreviewed');

  // The last item merges and the deploy serving it makes the goal live: one review.
  await deliver(lastItem, last);
  assert.equal(goalReviewLine(goalItems((await coordination()).work, goal)), 'Goal review waits for the deploy');
  await cycle(last);
  assert.deepEqual(launched, ['Quiet alerts', 'Clear deploys', goal], 'one goal review launch');
  assert.deepEqual(captures.at(-1), { url, pages: ['goals', 'map'], viewports: ['1280x800', '390x844'] }, 'the goal on the Goals page and the page its outcome names, on the install\'s running dashboard, at both viewports');
  const prompt = prompts.at(-1)!, escapedUrl = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(prompt, new RegExp(`The goal's stated outcome: ${outcome}`), 'judged against the goal\'s stated outcome');
  assert.match(prompt, new RegExp(`running dashboard at ${escapedUrl}`), 'on the install\'s running dashboard, with its own repository and data');
  assert.doesNotMatch(prompt, /Item criterion of/, 'not against any item\'s criteria');
  const names = ['goals', 'map'].flatMap(page => [1280, 390].map(width => goalShotName(page, width)));
  for (const name of names) assert.ok(prompt.includes(`- ${name}: `), `${name} is read by the judge`);
  assert.match(prompt, /goal-review-map-390\.png: \S+ \(the page scrolls 40 px sideways at 390 px\)/, 'with what the capture measured of each page');
  assert.deepEqual(await readdir(join(root, '.mainworks-goal-review')), [], 'the screenshots leave the checkout once they are kept on the goal');

  // The review and its screenshots are kept on the goal; the shortfall is an item under the goal with its screenshot.
  const reviewed = (await stored(anchor.id)).goalReview!;
  assert.deepEqual([reviewed.state, reviewed.goal, [...reviewed.screenshots].sort(), [...reviewed.items].sort()] as unknown[], ['shortfalls', goal, [...names].sort(), ['GY-1', 'GY-2']]);
  for (const name of names) {
    const shot = await fetch(`${url}/api/work/${anchor.id}/product-review/screenshots/${name}`, { headers: { Authorization: `Bearer ${tokenOf(coordinator)}` } });
    assert.equal(shot.status, 200, `${name} is served on the goal`);
    assert.deepEqual(Buffer.from(await shot.arrayBuffer()), png);
  }
  assert.equal(reviewed.shortfalls.length, 1);
  const filed = (await all()).find(work => work.key === reviewed.shortfalls[0]!.key)!;
  assert.ok(filed, 'the shortfall names the item it filed');
  assert.equal(filed.goal, goal, 'filed under the goal');
  assert.equal(filed.title, `Goal review: ${finding}`);
  assert.match(filed.description, new RegExp(`Screenshot: ${goalShotName('map', 1280)}`), 'with its screenshot');
  assert.deepEqual([filed.stage, filed.ready, filed.criteria], ['backlog', false, []], 'a draft the Lead writes criteria for');
  assert.deepEqual((await events(filed.id)).map(event => [event.actor, event.kind]), [['master-operator-agent', 'create']], 'filed as the master\'s operator-agent identity, which states its reason');
  assert.deepEqual((await events(anchor.id)).slice(-2).map(event => [event.actor, event.kind]), [['graphyard-master', 'goal-review.recorded'], ['graphyard-master', 'goal-review.recorded']], 'the review is history on the goal, recorded as the coordinator');

  // Not delivered while a shortfall stands; another deploy launches nothing more for the goal while its item is open.
  assert.equal(goalDelivered(goalItems(await all(), goal)), false);
  assert.equal(goalReviewLine(goalItems(await all(), goal)), null, 'the filed item keeps the goal open');
  await cycle(commit('unrelated'));
  assert.equal(launched.length, 3, 'still one launch for the goal');

  // The fix goes live: the first review cannot open the dashboard and says so, so the goal is not delivered.
  const fix = commit(filed.key);
  await deliver(filed, fix);
  dashboardDown = true;
  await cycle(fix);
  assert.deepEqual(launched.slice(3), [goal], 'one review for the deploy that made the fix live');
  const notRun = [goalReviewLine(goalItems(await all(), goal)), (await stored(anchor.id)).goalReview?.reason] as string[];
  assert.deepEqual(notRun, ['Goal review could not run', 'node scripts/goal-review-pages.mjs exited with code 1: Target page, context or browser has been closed'], 'a review that could not open the dashboard says so, and why');
  assert.equal(goalDelivered(goalItems(await all(), goal)), false);
  assert.ok((state.goalReview.pending as string[]).includes(goal), 'the goal stays owed on the cursor');
  await cycle(fix);
  assert.equal(launched.length, 4, 'and is not run again at once');

  // An hour later it is tried again without a new deploy, and with nothing short the goal is delivered.
  dashboardDown = false;
  answer = () => JSON.stringify({ shortfalls: [] });
  skew = 3_600_000;
  await cycle(fix);
  assert.deepEqual(launched.slice(3), [goal, goal]);
  const items = goalItems(await all(), goal);
  assert.deepEqual([goalAnchor(items)?.goalReview?.state, goalDelivered(items), goalReviewLine(items)], ['delivered', true, 'Delivered']);
  await cycle(fix);
  assert.equal(launched.length, 5, 'and never again for the same items');

  // A launch whose first write the plane refuses is not lost with the deploy that owed it: the next cycle tries again.
  const fast = other('GY-20', 'Fast search', commit('GY-20'));
  await insert(fast);
  const fastSha = fast.delivery!.mergeSha;
  refusals = 1;
  await cycle(fastSha);
  assert.deepEqual(launched.slice(5), ['Fast search']);
  assert.ok(lines.some(line => line.includes(`goal review of "Fast search" failed: Mainworks refused work/${fast.id}/goal-review (503)`)), 'the refused launch is logged with why');
  assert.equal((await stored(fast.id)).goalReview, undefined, 'nothing recorded while refused');
  assert.deepEqual(state.goalReview.pending, ['Fast search'], 'the goal stays owed on the cursor');
  await cycle(fastSha);
  assert.deepEqual(launched.slice(5), ['Fast search', 'Fast search'], 'tried again without a new deploy');
  assert.equal((await stored(fast.id)).goalReview?.state, 'delivered');
  await cycle(fastSha);
  assert.deepEqual(launched.slice(5), ['Fast search', 'Fast search'], 'and never again for the same items');
  assert.deepEqual(state.goalReview.pending, [], 'settled once its review stands');
});

test('unit:goal-review-on-live-install — a judge that answers no JSON fails its review, one that names a screenshot never taken gets the first, and a goal naming no page is reviewed on the Goals page alone', () => {
  assert.throws(() => parseGoalReviewAnswer('The Map looks cramped at 1280 px.', ['goal-review-goals-1280.png']), /the goal reviewer's answer has no shortfalls list/);
  assert.throws(() => parseGoalReviewAnswer('{"verdict": "approve"}', ['goal-review-goals-1280.png']), /the goal reviewer's answer has no shortfalls list/);
  assert.throws(() => parseGoalReviewAnswer('{"shortfalls": [{"finding": "Cramped.", ', ['goal-review-goals-1280.png']), /the goal reviewer answered no \{"shortfalls": \[\.\.\.\]\} JSON object/);
  assert.deepEqual(parseGoalReviewAnswer('I read all four.\n{"shortfalls": [{"finding": " Cramped. ", "screenshot": "goal-review-map-390.png"}, {"finding": "Unreadable.", "screenshot": "never-taken.png"}]}\nDone.', ['goal-review-goals-1280.png', 'goal-review-map-390.png']),
    [{ text: 'Cramped.', screenshot: 'goal-review-map-390.png' }, { text: 'Unreadable.', screenshot: 'goal-review-goals-1280.png' }], 'the last answer counts, a blank finding is dropped, and a screenshot never taken falls back to the first');
  assert.deepEqual(goalPages('Quiet deploys', 'Ship without noise', [{ key: 'GY-1', title: 'Ship it' }]), ['goals']);
  assert.deepEqual(goalPages('Map and settings', null, [{ key: 'GY-1', title: 'Read the map' }]), ['goals', 'map', 'settings']);
});
