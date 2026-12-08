import { test, expect, type Page } from '@playwright/test';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { emptyRegistry, fleetView, foldObservation, proposedRuntimes } from '../src/model/registry';
import { costSummary } from '../src/model/token-costs';
import { NOW, boardWork, realDeliveredWork } from './ui-board';
import { dashboardWork } from '../src/store/dashboard-snapshot';
import { dashboardCounts } from '../src/model/dashboard-snapshot';
import { goalName } from '../src/model/project-memory';
import { expectGoalTitlesRead, longGoalBoard } from './goal-titles';
import { installApiFixture, openSignedIn, signIn } from './signed-in';
import { serveXterm } from './xterm';
import { knowledgeAt } from '../src/architecture/knowledge';
import { PRIMARY_ROADS } from '../web/pages/map-town';
import { knowledgeOf, tangledRepository } from './map-world';
import { expectLabelsPlaced, expectedRoads, mainBuildings, noSideScroll, sceneState, shownRoads } from './map-scene';

// GY-3714: the pages an owner reads, opened over the seed fixture (browser-tests/ui-board.ts: work in
// every stage, a human-only request, agent sessions) plus a connected agent account, a week of usage
// and a declared application, at 1440 and 390 px. Each page shows its seeded items rather than its
// empty state, never scrolls sideways, and its visible text names no internal word. innerText leaves
// out the body of a closed Details fold, which is where internals belong.
const internal = /\b(?:trial|epoch|lease)s?\b/i;
const iso = (offset: number) => new Date(NOW + offset).toISOString();

const registry = (() => {
  const document = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: proposedRuntimes.filter(runtime => runtime.name === 'claude'),
    models: [{ name: 'opus', id: 'claude-opus-5' }],
    accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: 'build-1', home: '/home/agent/.coding_agents/claude-a' } }],
    roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 2 }, { name: 'reviewer', accounts: ['claude-a'], concurrency: 1 }],
    reason: 'pages seeded review',
  }, { actor: 'coordinator', at: iso(-3_600_000) }).registry;
  foldObservation(document.accounts[0], { loggedIn: true, state: 'available', usage: [], resetsAt: null, reason: null }, { actor: 'coordinator', at: iso(-60_000) });
  return document;
})();
const costs = costSummary([{ id: 'w', work: 'GY-18', role: 'worker', account: 'claude-a', runtime: 'claude', model: 'claude-fable-5-2', reported: true, input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0, at: iso(-3_600_000) }],
  registry, new Set(['GY-18']), NOW);
const delivery = { mode: 'rapid', previews: 'local', candidateMaxChanges: 5, productionVerification: true, applications: [{ id: 'web', kind: 'static', directory: 'dist' }], cases: { 'checkout-pays': 'web' } };
const seededPlanReview = {
  at: iso(-45 * 60_000),
  cause: `Goal "Ship checkout" has 2 open item(s) and none could move since ${iso(-90 * 60_000)}: each is held, blocked or waits on an unfinished item. Review the plan: unblock, split, reorder or drop items so the goal moves.`,
};

// What each page shows from the seed; Setup and Help hold no list, so only their empty state is checked.
const pages: [string, RegExp | null][] = [
  ['home', /Approve a spending cap/], ['work', /Cut the documentation to a short set/], ['item', /Cut the documentation to a short set/], ['lead', /Move sessions to Postgres/],
  ['agents', /claude-a/], ['workers', /Export monthly reports as CSV/], ['costs', /\$\d/], ['setup', null], ['environments', /web · static site in dist/], ['guide', null],
];

async function open(page: Page, id: string) {
  if (id === 'item') {
    await page.evaluate(() => { location.hash = 'work'; });
    await page.getByRole('link', { name: /Cut the documentation to a short set/ }).first().click();
  } else await page.evaluate(hash => { location.hash = hash; }, id);
  const fact = id === 'home' ? page.getByRole('region', { name: 'Changes by state' }) : page.locator('main .page-fact').first();
  await expect(fact, `${id} shows its primary fact`).toBeVisible({ timeout: 15_000 });
  await expect(fact, `${id} finishes reading`).not.toHaveText(/…$/, { timeout: 15_000 });
}

// GY-5330: the seeded Map — a 36-package repository whose links would tangle the base if all were drawn.
const seededMap = async () => {
  const { repo, document } = await knowledgeOf(tangledRepository(), 'pages-seeded-map');
  const knowledge = knowledgeAt(document, [], []);
  return {
    knowledge,
    architecture: { repository: 'seeded/map', served: repo.head, shown: repo.head, pending: null, rolledBackFrom: null, main: repo.head, knowledge },
    overlays: { revision: repo.head, buildings: [], figures: [], lobby: [], changed: [] },
  };
};

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — seeded pages show their items, fit and read plainly at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await serveXterm(page);
    await page.setViewportSize(viewport);
    const map = await seededMap();
    await openSignedIn(page, { board: true, hash: '', status: { project: { delivery }, setup: { lastReview: seededPlanReview } }, routes: { 'agent-registry': fleetView(registry, NOW), costs, architecture: map.architecture, 'architecture/overlays': map.overlays } });
    await expect(page.getByRole('heading', { name: 'Work', level: 1 })).toBeVisible({ timeout: 15_000 });
    const found: string[] = [];
    for (const [id, seeded] of pages) {
      await open(page, id);
      if (seeded) await expect(page.getByRole('main'), `${id} shows its seeded items`).toContainText(seeded);
      await expect(page.locator('main .empty'), `${id} is not in its empty state`).toHaveCount(0);
      if (id === 'lead') {
        const review = page.locator('[data-plan-review]');
        const summary = review.locator('summary');
        await expect(summary, `lead shows plan review at ${viewport.width} px`).toBeVisible({ timeout: 15_000 });
        await expect(summary).toContainText('Plan review');
        await expect(summary).toContainText('45m ago');
        await expect(summary).toContainText('Goal "Ship checkout" stalled (2 open)');
        const box = (await summary.boundingBox())!;
        expect(box.height, `plan review summary is one line at ${viewport.width} px`).toBeLessThan(40);
        expect(box.x, `plan review starts on screen at ${viewport.width} px`).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, `plan review ends on screen at ${viewport.width} px`).toBeLessThanOrEqual(viewport.width);
        const composer = (await page.locator('#lead-message').boundingBox())!;
        expect(box.y, `plan review does not overlap composer at ${viewport.width} px`).toBeGreaterThanOrEqual(composer.y + composer.height - 1);
        const cause = review.locator('.lead-plan-review-cause');
        await expect(cause, `plan review details start collapsed at ${viewport.width} px`).toBeHidden();
        await summary.click();
        await expect(cause, `plan review details expand on click at ${viewport.width} px`).toBeVisible();
        await expect(cause).toContainText('unblock, split, reorder or drop items');
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `lead expanded plan review never scrolls sideways at ${viewport.width} px`).toBeLessThanOrEqual(0);
        await summary.click();
        await expect(cause).toBeHidden();
      }
      const read = await page.evaluate(() => ({ sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth, text: document.body.innerText }));
      expect(read.sideways, `${id} never scrolls sideways at ${viewport.width} px`).toBeLessThanOrEqual(0);
      for (const line of read.text.split('\n')) if (internal.test(line)) found.push(`${id}: ${line.trim()}`);
    }
    expect(found, `internal words outside Details at ${viewport.width} px`).toEqual([]);

    // GY-5330 AC-2: the seeded Map at 1440 names every district and its largest buildings, and draws a bounded set of roads, not every linked pair.
    if (viewport.width !== 1440) return;
    await page.evaluate(() => { location.hash = 'map'; });
    await expect(page.locator('[data-map-canvas][data-camera]')).toHaveAttribute('data-camera', /^-?[\d.]+,-?[\d.]+$/, { timeout: 15_000 });
    await expect.poll(async () => (await sceneState(page)).buildings.length, { timeout: 15_000 }).toBe(map.knowledge.components.length);
    const tags = await expectLabelsPlaced(page, 'the seeded Map at 1440');
    const districts = new Set(map.knowledge.components.map(component => component.district));
    expect(new Set(tags.filter(tag => tag.kind === 'district').map(tag => tag.id)), 'every district is named').toEqual(districts);
    const main = await mainBuildings(page), named = tags.filter(tag => tag.kind === 'building').map(tag => tag.id);
    expect(named.length, 'the largest buildings are named on the whole base').toBeGreaterThanOrEqual(districts.size);
    for (const id of named) expect(main).toContain(id);
    const roads = await shownRoads(page);
    expect(expectedRoads(map.knowledge.edges).length, 'the seeded repository links more pairs than the base draws').toBeGreaterThan(PRIMARY_ROADS);
    expect(roads.length, 'the Map draws roads').toBeGreaterThan(0);
    expect(roads.length, 'the Map draws a bounded set of roads').toBeLessThanOrEqual(PRIMARY_ROADS);
    await noSideScroll(page, 'the seeded Map at 1440');
  });
}

// GY-5348: every work snapshot the owner's pages read stays within a per-item budget, and the first
// load of Overview and Goals carries no done item. The seed's board plus 600 deliveries under a goal
// with open items, served as the control plane serves them: the default read is the open items in
// their board fields (dashboardWork) with counts over every item; view=closed is the done items,
// narrowed by after= and goal= as the server narrows them.
const perItemBytes = 8_192, envelopeBytes = 16_384;
test('e2e:pages-seeded-review — GY-5348: Overview, Goals, Work, Lead and Map read work snapshots within a per-item budget, and Overview and Goals read no done item', async ({ page }) => {
  test.setTimeout(180_000);
  await page.clock.setFixedTime(new Date(NOW));
  await page.routeWebSocket(/\/api\/terminal/, () => {});
  await serveXterm(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const template = realDeliveredWork()[0];
  const board = boardWork().map((w, n) => w.stage === 'done' ? w : { ...w, goal: n % 2 ? 'Ship checkout' : 'Calm orders' });
  const crowd = Array.from({ length: 600 }, (_, n) => ({ ...template, id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`, key: `GY-${2000 + n}`, title: `Delivered change ${n}`, goal: n % 2 ? 'Ship checkout' : 'Calm orders' }));
  const all = [...board, ...crowd];
  const counts = dashboardCounts(all, NOW, new Date(NOW).setHours(0, 0, 0, 0));
  let current = 'work';
  const reads: { page: string; query: string; bytes: number; items: number; done: number }[] = [];
  page.on('response', async response => {
    const url = new URL(response.url());
    if (url.pathname !== '/api/work-snapshot') return;
    const text = await response.text().catch(() => ''), body = JSON.parse(text || '{}') as { work?: { stage: string }[] };
    reads.push({ page: current, query: url.search, bytes: Buffer.byteLength(text), items: body.work?.length ?? 0, done: body.work?.filter(w => w.stage === 'done').length ?? 0 });
  });
  await installApiFixture(page, { board: true, status: { project: { delivery } }, routes: { 'agent-registry': fleetView(registry, NOW), costs }, onRoute: (route, path, url, fallback) => {
    if (path !== 'work-snapshot') return fallback();
    const view = url.searchParams.get('view'), after = url.searchParams.get('after'), goal = url.searchParams.get('goal');
    const work = view === 'closed'
      ? all.filter(w => w.stage === 'done' && (!after || Date.parse(w.delivery?.mergedAt ?? w.updatedAt) >= Date.parse(after)) && (!goal || (!!w.goal && goalName(w.goal) === goal)))
      : all.filter(w => w.stage !== 'done').map(w => dashboardWork(w));
    return route.fulfill({ json: { work, counts, now: new Date(NOW).toISOString(), cursor: new Date(NOW).toISOString(), jobs: [], view: view ?? 'dashboard' } });
  } });
  const landmarks: Record<string, () => ReturnType<Page['locator']>> = {
    home: () => page.getByRole('region', { name: 'Changes by state' }),
    goals: () => page.locator('.goal-row[data-goal="Ship checkout"]'),
    work: () => page.getByRole('heading', { name: 'Work', level: 1 }),
    lead: () => page.locator('#lead-message'),
    map: () => page.locator('main .page-fact').first(),
  };
  // Each page's first load: the dashboard opened at its address, signed in afresh.
  for (const [id, landmark] of Object.entries(landmarks)) {
    current = id;
    if (page.url().startsWith('http')) { await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); }); await page.goto('about:blank'); }
    await signIn(page, `#${id}`);
    await expect(landmark(), `${id} shows`).toBeVisible({ timeout: 15_000 });
    // The page's own reads, answered, before the next page opens.
    await page.waitForLoadState('networkidle');
  }
  expect(new Set(reads.map(read => read.page)), 'every page read the snapshot on its first load').toEqual(new Set(Object.keys(landmarks)));
  for (const read of reads) {
    const budget = envelopeBytes + perItemBytes * read.items;
    expect(read.bytes, `${read.page} ${read.query || 'snapshot'}: ${read.bytes} bytes for ${read.items} items, over ${perItemBytes} bytes an item`).toBeLessThanOrEqual(budget);
    if (read.page === 'home' || read.page === 'goals') expect(read.done, `${read.page} ${read.query || 'snapshot'} carried done items on its first load`).toBe(0);
  }
  expect(reads.filter(read => read.page === 'lead' && read.done > 0).length, 'Lead still reads its history').toBeGreaterThan(0);
});

// GY-5375: on the Goal page every item title wraps between words and shows its whole text at 1280 and 390 px,
// before and after a live poll moves the goal's items on.
for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:pages-seeded-review — long goal item titles read in full at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await page.setViewportSize(viewport);
    const goal = longGoalBoard();
    await openSignedIn(page, { board: true, hash: '#goals', routes: goal.routes });
    await expectGoalTitlesRead(page, viewport.width, 'on load');
    goal.moveOn();
    await expect(page.getByRole('region', { name: 'Goal items' }).locator('.goal-row .muted').first()).toContainText('In review', { timeout: 15_000 });
    await expectGoalTitlesRead(page, viewport.width, 'after a live update');
  });
}
