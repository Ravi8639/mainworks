import { test, expect, type Page } from '@playwright/test';
import { openSignedIn } from './signed-in';
import { serveXterm } from './xterm';
import { dashboardCounts } from '../src/model/dashboard-snapshot';
import { statusLine } from '../src/model/incidents';

// e2e:factory-console-declutter — GY-4763 (AC-1, AC-2, AC-3):
// Verifies Home, Work and Lead as an engineer-first factory console at 1440x900 and 390x844.

const minute = 60_000, hour = 60 * minute;
const NOW = Date.parse('2026-12-03T15:00:00Z');
const NOW_ISO = new Date(NOW).toISOString();
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const sha = (seed: string) => seed.repeat(40).slice(0, 40);

function makeItem(n: number, title: string, fields: Record<string, unknown> = {}) {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    key: `GY-${n}`,
    title,
    description: title,
    type: 'feature',
    priority: 2,
    dependencies: [],
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }],
    policy: { checks: ['test'], review: true },
    policyRevision: 1,
    revision: 1,
    ready: true,
    epoch: 1,
    lease: null,
    gates: [],
    violations: [],
    workspaces: [],
    evidence: [],
    scenarioRequirements: [],
    sessions: [],
    candidate: null,
    submission: null,
    observation: null,
    blocker: null,
    reworkRequested: false,
    createdAt: at(-8 * hour),
    updatedAt: at(-5 * minute),
    stage: 'build',
    stageEnteredAt: at(-20 * minute),
    ...fields,
  };
}

const cpCandidate = (n: number, merged = false) => ({
  candidate: { sha: sha(String(n % 10)), baseSha: sha('b'), pr: n, branch: `graphyard/gy-${n}-1`, author: 'worker-a', createdAt: at(-30 * minute) },
  submission: { epoch: 1, pr: n },
  observation: { source: 'control-plane', sha: sha(String(n % 10)), baseSha: sha('b'), merged, mergeSha: merged ? sha(String((n + 3) % 10)) : null, checks: [], reviews: [], at: at(-10 * minute) },
});

const builder = (owner: string, displayName: string, runtime: string) => ({
  lease: { owner, epoch: 1, expiresAt: at(hour) },
  lastAssignment: { owner, epoch: 1, displayName, runtime, claimedAt: at(-15 * minute) },
});

function factoryWorkload({ withOwnerAsk = true } = {}) {
  const sharedBlocker = 'Docker daemon unreachable on runner-2 while building trial image';
  const items = [
    // 1 merged item so Home renders (not first-run).
    makeItem(500, 'Shipped baseline telemetry', {
      goal: 'Bet 1', stage: 'done', stageEnteredAt: at(-45 * minute), ...cpCandidate(500, true),
      delivery: { mergedAt: at(-45 * minute), mergeSha: sha('5'), authorizationRevision: 1 },
    }),
    // 3 blocked items sharing the exact same root cause (different keys/timestamps normalized together).
    makeItem(501, 'Verify shard cache mount on remote host', {
      goal: 'Bet 2', stage: 'build', stageEnteredAt: at(-55 * minute), ...cpCandidate(501),
      blocker: `${sharedBlocker} (GY-501)`, blockedAt: at(-55 * minute),
    }),
    makeItem(502, 'Retry flaky e2e step on second runner', {
      goal: 'Bet 3', stage: 'test', stageEnteredAt: at(-40 * minute), ...cpCandidate(502),
      blocker: `${sharedBlocker} (GY-502)`, blockedAt: at(-40 * minute),
    }),
    makeItem(503, 'Warm trial base image before merge queue', {
      goal: 'Bet 4', stage: 'test', stageEnteredAt: at(-25 * minute), ...cpCandidate(503),
      blocker: `${sharedBlocker} (GY-503)`, blockedAt: at(-25 * minute),
    }),
    // 1 blocked item with a distinct blocker.
    makeItem(504, 'Rotate staging webhook signing secret', {
      goal: 'Bet 5', stage: 'build', stageEnteredAt: at(-35 * minute),
      blocker: 'Missing staging webhook secret in vault', blockedAt: at(-35 * minute),
    }),
    // 4 active / moving items across 1-item Bets to test dense Work table & Home active stations.
    makeItem(505, 'Stream live build logs into task view', {
      goal: 'Bet 6', stage: 'build', stageEnteredAt: at(-12 * minute), ...builder('worker-a', 'Juniper', 'Claude'),
    }),
    makeItem(506, 'Compact merge queue latency breakdown', {
      goal: 'Bet 7', stage: 'review', stageEnteredAt: at(-9 * minute), ...builder('worker-b', 'Milo', 'Codex'), ...cpCandidate(506),
      gates: [{ name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] }],
    }),
    makeItem(507, 'Deduplicate trial artifact uploads', {
      goal: 'Bet 8', stage: 'test', stageEnteredAt: at(-6 * minute), ...builder('worker-c', 'Wren', 'Claude'), ...cpCandidate(507),
    }),
    makeItem(508, 'Cache dependency graph across worktrees', {
      stage: 'ready', stageEnteredAt: at(-18 * minute),
    }),
    makeItem(509, 'Trim stale worktree refs after merge', {
      stage: 'ready', stageEnteredAt: at(-14 * minute),
    }),
    // 3 held items for Lead status rail.
    makeItem(510, 'Migrate legacy webhook archive', {
      goal: 'Bet 9', stage: 'ready', stageEnteredAt: at(-2 * hour), hold: true, holdReason: 'Waiting for v2 schema rollout',
    }),
    makeItem(511, 'Switch billing export to parquet', {
      goal: 'Bet 9', stage: 'ready', stageEnteredAt: at(-90 * minute), hold: true, holdReason: 'Paused until quarter close',
    }),
    makeItem(512, 'Enable multi-region failover probe', {
      stage: 'ready', stageEnteredAt: at(-70 * minute), hold: true, holdReason: 'Holding for staging DNS cutover',
    }),
  ];
  if (withOwnerAsk) {
    items.push(makeItem(513, 'Approve two additional Claude builder seats', {
      goal: 'Bet 1', stage: 'build', stageEnteredAt: at(-95 * minute),
      humanRequest: {
        id: '11111111-2222-4333-8444-555555555555',
        kind: 'money-or-accounts',
        needed: 'Approve two additional Claude builder seats',
        reason: 'Queue depth exceeds current builder seats',
        requestedBy: 'worker-a',
        epoch: 1,
        at: at(-95 * minute),
      },
      blocker: 'Waiting on a human-only decision (spending money or opening third-party accounts): Approve two additional Claude builder seats',
    }));
  }
  return items;
}

const account = (name: string, eligible: boolean) => ({
  name, enabled: true, eligible, quota: eligible ? 'available' : 'broken', loggedIn: true, smoke: null, held: [], resetsAt: null, roles: [{ role: 'worker' }],
});

const statusFixture = {
  actor: { id: 'operator', role: 'admin', sessionKind: 'human' },
  repository: 'fixture/repository',
  jobs: [],
  now: NOW_ISO,
  releaseCheck: { since: at(-45 * minute) },
  live: { commit: sha('c'), waiting: ['GY-500'] },
  app: { deployedAt: at(-2 * hour) },
  // Populated LOC vanity data to prove Home does NOT render it.
  codeSize: { source: 48210, tests: 91340, sourceChange: -120, testsChange: 440 },
  fleet: {
    accounts: [account('claude-a', false), account('claude-b', false), account('codex-a', true), account('codex-b', true)],
    roles: [{ role: 'worker', live: 3, limit: 6 }],
  },
  hosts: [{ host: 'runner-1', away: false }, { host: 'runner-2', away: false }],
};

const flowFixture = {
  ageSeconds: 12,
  '24h': {
    attemptsPerHour: 11.4,
    firstPassYield: 0.72,
    trials: 25,
    flakyRate: 0.04,
    revertRate: 0,
    stations: {},
    rework: { review: 3, test: 2, acceptance: 1, merge: 0 },
  },
};

/** The same workload as a pull-request installation holds it: GitHub observed every candidate, so no observation names the control plane. */
function asPullRequests(items: ReturnType<typeof factoryWorkload>) {
  return items.map(item => {
    const { observation } = item as { observation?: Record<string, unknown> | null };
    if (!observation) return item;
    const { source: _source, ...rest } = observation;
    return { ...item, observation: rest };
  });
}

/** `openOnly` serves GY-4787's wire shape: the dashboard snapshot holds open items only beside the server's counts over every item, and closed rows load on demand. */
async function openConsole(page: Page, hash: string, { withOwnerAsk = true, viewport = { width: 1440, height: 900 }, pullRequests = false, openOnly = false } = {}) {
  const work = pullRequests ? asPullRequests(factoryWorkload({ withOwnerAsk })) : factoryWorkload({ withOwnerAsk });
  // Three merges today keep the Throughput rate above zero in every timezone, whatever the clock reads locally.
  const every = openOnly ? [...work, ...[514, 515].map(n => makeItem(n, `Shipped baseline ${n}`, { goal: 'Bet 1', stage: 'done', stageEnteredAt: at(-40 * minute), delivery: { mergedAt: at(-40 * minute), mergeSha: sha(String((n + 3) % 10)), authorizationRevision: 1 } }))] : work;
  const counts = openOnly ? dashboardCounts(every as never[], NOW, new Date(NOW).setHours(0, 0, 0, 0)) : undefined;
  await page.setViewportSize(viewport);
  await page.clock.setFixedTime(NOW);
  await serveXterm(page);
  await page.routeWebSocket(/\/api\/terminal/, ws => {
    ws.send(JSON.stringify({ type: 'hello', mode: 'control', session: { account: 'lead-claude', runtime: 'claude', pane: '1', state: 'working', since: at(-6 * minute) } }));
  });
  const notMoving = [
    { key: 'GY-501', title: 'Verify shard cache mount on remote host', stage: 'build', ageMs: 55 * minute, owner: 'nobody', blocker: 'Docker daemon unreachable on runner-2 while building trial image (GY-501)' },
    { key: 'GY-502', title: 'Retry flaky e2e step on second runner', stage: 'test', ageMs: 40 * minute, owner: 'nobody', blocker: 'Docker daemon unreachable on runner-2 while building trial image (GY-502)' },
    { key: 'GY-503', title: 'Warm trial base image before merge queue', stage: 'test', ageMs: 25 * minute, owner: 'nobody', blocker: 'Docker daemon unreachable on runner-2 while building trial image (GY-503)' },
    { key: 'GY-504', title: 'Rotate staging webhook signing secret', stage: 'build', ageMs: 35 * minute, owner: 'nobody', blocker: 'Missing staging webhook secret in vault' },
    { key: 'GY-508', title: 'Cache dependency graph across worktrees', stage: 'ready', ageMs: 75 * minute, owner: 'nobody' },
  ];
  const held = [
    { key: 'GY-510', title: 'Migrate legacy webhook archive', stage: 'ready', ageMs: 2 * hour, reason: 'Waiting for v2 schema rollout' },
    { key: 'GY-511', title: 'Switch billing export to parquet', stage: 'ready', ageMs: 90 * minute, reason: 'Paused until quarter close' },
    { key: 'GY-512', title: 'Enable multi-region failover probe', stage: 'ready', ageMs: 70 * minute, reason: 'Holding for staging DNS cutover' },
  ];
  await openSignedIn(page, {
    work,
    now: NOW_ISO,
    status: statusFixture,
    hash,
    onRoute: (route, path, url, fallback) => {
      if (path === 'flow') return route.fulfill({ json: flowFixture });
      if (openOnly && path === 'work-snapshot') {
        const closed = url.searchParams.get('view') === 'closed';
        return route.fulfill({ json: { work: closed ? every.filter(item => item.stage === 'done') : every.filter(item => item.stage !== 'done'), counts, now: NOW_ISO, jobs: [] } });
      }
      if (path === 'not-moving') return route.fulfill({ json: { notMoving, held } });
      if (path === 'home-visit') return route.fulfill({ json: { since: at(-3 * hour) } });
      if (path === 'typed-input') return route.fulfill({ json: { typed: [{ who: 'operator', text: 'Prioritize runner-2 recovery', at: at(-10 * minute) }] } });
      if (path === 'master/messages') return route.fulfill({ json: { messages: [] } });
      if (path.startsWith('events')) return route.fulfill({ json: [] });
      if (path.startsWith('agent-registry/history')) return route.fulfill({ json: [] });
      return fallback();
    },
  });
  return { counts };
}

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

test('e2e:factory-console-declutter — AC-1: Home renders compact Needs You strip, 4 KPI tiles, Active/Bottlenecks split above the fold without lime CTA bars or LOC prose', async ({ page }) => {
  test.setTimeout(90_000);
  await openConsole(page, '#home', { withOwnerAsk: true, viewport: { width: 1440, height: 900 } });
  await expect(page.getByRole('heading', { name: 'Home', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

  // Compact inline Needs You strip is visible when owner asks exist.
  const needsStrip = page.locator('[data-needs-you-strip]');
  await expect(needsStrip).toBeVisible();
  await expect(needsStrip).toContainText('Approve two additional Claude builder seats');
  expect((await needsStrip.boundingBox())!.height, 'Needs You strip stays compact').toBeLessThan(160);

  // 4 scannable KPI tiles (Throughput, First-Pass Yield, Release, Fleet/Compute) above the fold.
  for (const kpi of ['throughput', 'yield', 'release', 'fleet'] as const) {
    const tile = page.locator(`[data-kpi="${kpi}"]`);
    await expect(tile).toBeVisible();
    const box = await tile.boundingBox();
    expect(box!.y + box!.height, `KPI tile ${kpi} fits above the 900px fold`).toBeLessThanOrEqual(900);
  }
  await expect(page.locator('[data-kpi="yield"]')).toContainText('72%');

  // Active and Bottlenecks lists above the fold, grouping blocked items by shared root cause.
  const active = page.locator('[data-home-active]');
  const bottlenecks = page.locator('[data-home-bottlenecks]');
  await expect(active).toBeVisible();
  await expect(bottlenecks).toBeVisible();
  expect((await active.boundingBox())!.y, 'Active list starts above the fold').toBeLessThan(820);
  expect((await bottlenecks.boundingBox())!.y, 'Bottlenecks list starts above the fold').toBeLessThan(820);
  const groups = bottlenecks.locator('[data-bottleneck-group]');
  await expect(groups).toHaveCount(2);
  await expect(groups.first()).toContainText('3');
  await expect(groups.first().locator('.home-bottleneck-reason')).toHaveText('Docker daemon unreachable on runner-2 while building trial image');
  await expect(groups.first().locator('.home-bottleneck-reason')).not.toContainText('GY-');
  await expect(groups.first().locator('.home-bottleneck-items')).toContainText('GY-501');
  await expect(page.locator('[data-building-now]')).toHaveCount(0);
  for (const title of ['Stream live build logs into task view', 'Compact merge queue latency breakdown', 'Deduplicate trial artifact uploads']) {
    await expect(active.getByRole('button', { name: title, exact: true })).toBeVisible();
    expect((await page.locator('main').innerText()).split(title)).toHaveLength(2);
  }

  // No LOC vanity prose anywhere on Home.
  const bodyText = await page.locator('main').innerText();
  expect(bodyText).not.toMatch(/48,210|91,340|\bCode\s+[\d,]+\s+lines\b/i);

  // No full-width lime CTA bars (no filled CTA button wider than 360px at 1440px).
  const widestButton = await page.locator('main button:visible:not(.text-button)').evaluateAll(buttons =>
    Math.max(0, ...buttons.map(btn => btn.getBoundingClientRect().width)));
  expect(widestButton, 'no full-width CTA bar on Home').toBeLessThan(360);

  await noSideScroll(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await noSideScroll(page);
});

test('e2e:factory-console-declutter — AC-1 inverse: Home omits Needs You strip when no owner asks exist', async ({ page }) => {
  test.setTimeout(90_000);
  await openConsole(page, '#home', { withOwnerAsk: false, viewport: { width: 1440, height: 900 } });
  await expect(page.getByRole('heading', { name: 'Home', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-needs-you-strip]')).toHaveCount(0);
  await expect(page.locator('[data-kpi="throughput"]')).toBeVisible();
  await noSideScroll(page);
});

test('e2e:factory-console-declutter — AC-1 over the open-only snapshot (GY-4787): Home opens past first run and Throughput counts today\'s merges from the server counts, not the rows on screen', async ({ page }) => {
  test.setTimeout(90_000);
  const { counts } = await openConsole(page, '#home', { withOwnerAsk: false, openOnly: true });
  await expect(page.getByRole('heading', { name: 'Home', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  // The snapshot carries no shipped row, so only the counts can carry today's three merges into the tile.
  expect(counts?.mergedToday).toBe(3);
  await expect(page.locator('[data-kpi="throughput"] .kpi-value')).toHaveText(statusLine({}, [], [], NOW, counts).mergesPerHour.toFixed(1));
});

test('e2e:factory-console-declutter — AC-2: Work omits PR column in control-plane mode, renders Bets as compact tags/filters, and shows >= 6 rows above the fold at 1440x900', async ({ page }) => {
  test.setTimeout(90_000);
  await openConsole(page, '#work', { withOwnerAsk: false, viewport: { width: 1440, height: 900 } });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

  // No PR column in control-plane mode.
  await expect(page.locator('.work-table thead th', { hasText: /^PR$/ })).toHaveCount(0);
  await expect(page.locator('.work-table [data-col="pr"]')).toHaveCount(0);

  // No 1-item Bet wrapper cards; Bets render as compact filter chips and inline tags.
  await expect(page.locator('section.goal-group')).toHaveCount(0);
  const betFilters = page.locator('[data-goal-filter]');
  expect(await betFilters.count()).toBeGreaterThanOrEqual(4);
  expect(await page.locator('.work-table [data-goal-tag]').count()).toBeGreaterThanOrEqual(4);

  // At least 6 work rows completely above the 900px fold at 1440x900.
  const rowsAboveFold = await page.locator('.work-table [data-row]').evaluateAll(rows =>
    rows.filter(row => {
      const box = row.getBoundingClientRect();
      return box.height > 0 && box.bottom <= 900;
    }).length);
  expect(rowsAboveFold, 'at least 6 work rows visible above the fold at 1440x900').toBeGreaterThanOrEqual(6);

  // Clicking a Bet filter chip narrows to that Bet; clicking again restores all rows.
  const totalBefore = await page.locator('.work-table [data-row]').count();
  await page.locator('[data-goal-filter="Bet 2"]').click();
  await expect(page.locator('.work-table [data-row]')).toHaveCount(1);
  await expect(page.locator('.work-table [data-row="GY-501"]')).toBeVisible();
  await page.locator('[data-goal-filter="Bet 2"]').click();
  await expect(page.locator('.work-table [data-row]')).toHaveCount(totalBefore);

  await noSideScroll(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await noSideScroll(page);
});

test('e2e:factory-console-declutter — AC-2 inverse: Work keeps its PR column for pull-request items, even when the visible rows have opened none yet', async ({ page }) => {
  test.setTimeout(90_000);
  await openConsole(page, '#work', { withOwnerAsk: false, pullRequests: true, viewport: { width: 1440, height: 900 } });
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

  // A pull-request installation keeps the column, each row linking its pull request.
  const prHeading = page.locator('.work-table thead th', { hasText: /^PR$/ });
  await expect(prHeading).toHaveCount(1);
  await expect(page.locator('[data-row="GY-506"] [data-col="pr"] a')).toHaveAttribute('href', 'https://github.com/fixture/repository/pull/506');

  // Up next rows have opened no pull request yet: the column stays, a dash in each, rather than vanishing with the filter.
  await page.locator('[data-filter="up-next"]').click();
  const waiting = page.locator('.work-table [data-row]');
  await expect(waiting).toHaveCount(5);
  expect(await waiting.evaluateAll(rows => rows.map(row => row.getAttribute('data-row')))).toEqual(['GY-510', 'GY-511', 'GY-512', 'GY-508', 'GY-509']);
  await expect(waiting.locator('[data-col="pr"]')).toHaveText(['—', '—', '—', '—', '—']);
  await expect(prHeading).toHaveCount(1);
});

test('e2e:factory-console-declutter — AC-3: Lead displays unclipped full-height conversation beside a collapsible status rail', async ({ page }) => {
  test.setTimeout(90_000);
  await openConsole(page, '#lead', { withOwnerAsk: true, viewport: { width: 1440, height: 900 } });
  await expect(page.getByRole('heading', { name: 'Lead', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });

  // Not moving and Held live inside the status rail, not squashing the conversation from above.
  const rail = page.locator('aside.lead-rail');
  await expect(rail).toBeVisible();
  await expect(rail.locator('[data-not-moving]')).toBeVisible();
  await expect(rail.locator('[data-held]')).toBeVisible();

  const layout = await page.evaluate(() => {
    const conv = document.querySelector('.lead-conversation')!.getBoundingClientRect();
    const feed = document.querySelector('.lead-feed')!.getBoundingClientRect();
    const box = document.querySelector('.lead-box')!.getBoundingClientRect();
    const railRect = document.querySelector('aside.lead-rail')!.getBoundingClientRect();
    return {
      convTop: conv.top,
      convHeight: conv.height,
      feedHeight: feed.height,
      boxBottom: box.bottom,
      railLeft: railRect.left,
      convWidth: conv.width,
      scrollHeight: document.documentElement.scrollHeight,
      clientHeight: document.documentElement.clientHeight,
    };
  });
  expect(layout.convTop, 'conversation starts near top, not pushed down by Not moving/Held').toBeLessThan(260);
  expect(layout.convHeight, 'conversation gets full usable vertical height').toBeGreaterThanOrEqual(580);
  expect(layout.feedHeight, 'conversation feed is unclipped and tall').toBeGreaterThanOrEqual(450);
  expect(layout.boxBottom, 'message composer stays inside the viewport').toBeLessThanOrEqual(900);
  expect(layout.scrollHeight, 'Lead page does not scroll document').toBe(layout.clientHeight);

  // Collapsing the status rail hides it and widens the feed column; expanding restores it.
  const toggle = page.locator('[data-rail-toggle]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const feedWidthBefore = (await page.locator('.lead-feed-col').boundingBox())!.width;
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(rail).toBeHidden();
  const feedWidthAfter = (await page.locator('.lead-feed-col').boundingBox())!.width;
  expect(feedWidthAfter, 'collapsing status rail gives conversation full width').toBeGreaterThan(feedWidthBefore + 150);
  await toggle.click();
  await expect(rail).toBeVisible();

  await noSideScroll(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await noSideScroll(page);
});
