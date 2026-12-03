import { test, expect } from '@playwright/test';
import { openSignedIn } from './signed-in';
import { workFixture } from '../tests/helpers/work-fixture';
import { dashboardWork } from '../src/store/dashboard-snapshot';
import { dashboardCounts } from '../src/model/dashboard-snapshot';

for (const width of [390, 1280]) test(`e2e:smoke — compact dashboard and lazy item details at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const now = Date.now(), at = new Date(now).toISOString();
  const open = workFixture({ id: '00000000-0000-4000-8000-000000000001', key: 'GY-1', title: 'Open snapshot task', stage: 'backlog', description: 'Full open task description', createdAt: at, updatedAt: at, stageEnteredAt: at });
  const done = workFixture({ id: '00000000-0000-4000-8000-000000000002', key: 'GY-2', title: 'Delivered snapshot task', stage: 'done', description: 'Full delivered task description', createdAt: at, updatedAt: at, stageEnteredAt: at,
    delivery: { mergeSha: 'a'.repeat(40), mergedAt: at, authorizationRevision: 1 } });
  const work = [open, done], reads: string[] = [];
  await openSignedIn(page, { work, now, onRoute: async (route, path, url, fallback) => {
    reads.push(path + url.search);
    if (path === 'work-snapshot') {
      expect(route.request().headers()['x-graphyard-view']).toBe('dashboard');
      const closed = url.searchParams.get('view') === 'closed';
      return route.fulfill({ json: { work: closed ? [dashboardWork(done)] : [dashboardWork(open)], counts: dashboardCounts(work, now, new Date(now).setHours(0, 0, 0, 0)), now: at, cursor: at, jobs: [], view: closed ? 'closed' : 'dashboard' } });
    }
    return fallback();
  } });
  await expect(page.locator('[data-row="GY-1"]')).toBeVisible();
  await expect(page.locator('[data-row="GY-2"]')).toBeVisible();
  expect(reads.some(path => path === `work/${open.id}` || path === `work/${done.id}`)).toBe(false);
  await page.locator('[data-row="GY-1"] .card-open').click();
  await expect(page.getByRole('heading', { name: open.title, exact: true })).toBeVisible();
  expect(reads).toContain(`work/${open.id}`);
  // A deep link to a delivered item absent from the open snapshot resolves by key.
  await page.evaluate(() => { location.hash = '#GY-2'; });
  await expect(page.getByRole('heading', { name: done.title, exact: true })).toBeVisible();
  expect(reads).toContain('work/GY-2');
  expect(reads).toContain(`work/${done.id}`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(() => { location.hash = '#home'; });
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
});
