import { test, expect, type Page } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { withDatabase } from '../tests/helpers/postgres';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';

const settled = { timeout: 15_000 };
const noSideScroll = (page: Page) => page.evaluate(() => document.scrollingElement!.scrollWidth <= innerWidth);

// GY-5034: on an empty project the Lead page's History says no SRE action yet; once the control plane
// records two, they are listed newest first, one line each with what changed, why, the expected number
// and its before and after. The owner turns SRE actions off in Settings › More: the Lead page says so,
// the flip is listed, and an action is refused — at 1280 px and 390 px with no horizontal scroll.
test('unit:sre-action-log — the Lead page lists SRE actions newest first in one line each with an empty state, and the owner\'s off switch in Settings shows there as off', async ({ browser }) => {
  test.setTimeout(120_000);
  const site = await temporaryDirectory('sre-action-site');
  await symlink(process.env.GRAPHYARD_BROWSER_DIST!, join(site, 'dist'));
  const database = await withDatabase('sre_action_browser'); await database.init();
  const child = fork(resolve('tests/helpers/sre-action-plane.ts'), [(database.pool.options as { connectionString: string }).connectionString, site], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: { ...process.env, HOME: site },
  });
  const [{ url }] = await once(child, 'message') as [{ url: string }];
  const post = async (bearer: string, path: string, body: unknown) => fetch(`${url}/api/${path}`, { method: 'POST',
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(body) });
  const ok = async (bearer: string, path: string, body: unknown) => { const response = await post(bearer, path, body); expect(response.status, await response.clone().text()).toBe(200); return response.json() as Promise<any>; };
  const signIn = async (page: Page) => { await page.goto(`${url}/#sign-in=${(await ok('test-human-operator', 'sign-in-links', {})).code}&master`); };
  const openHistory = async (page: Page) => { await page.getByRole('tab', { name: 'History' }).click(); return page.getByRole('region', { name: 'SRE actions' }); };
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await signIn(page);
    let list = await openHistory(page);
    await expect(list).toContainText('No SRE actions yet; each setting the SRE changes shows here.', settled);
    await expect(list.locator('[data-sre-off]')).toHaveCount(0);

    // The control plane records two actions; the first gets its after value.
    const first = await ok('test-coordinator', 'sre-actions', { setting: 'Builder concurrency', from: '2', to: '3', reason: 'Builders queue for 40 minutes', metric: 'Merges an hour', before: 8.5 });
    await ok('test-coordinator', 'sre-actions/after', { action: first.actions[0].id, after: 9.5 });
    await ok('test-coordinator', 'sre-actions', { setting: 'Reviewer concurrency', from: '1', to: '2', reason: 'Reviews wait an hour', metric: 'Approval to live (minutes)', before: 42 });
    await page.reload();
    list = await openHistory(page);
    const rows = list.locator('li');
    await expect(rows).toHaveCount(2, settled);
    await expect(rows.nth(0).locator('span').first()).toHaveText('Reviewer concurrency 1 → 2 · Reviews wait an hour · Approval to live (minutes) 42 → …');
    await expect(rows.nth(1).locator('span').first()).toHaveText('Builder concurrency 2 → 3 · Builders queue for 40 minutes · Merges an hour 8.5 → 9.5');
    for (const row of await rows.all()) expect((await row.boundingBox())!.height, 'one line').toBeLessThan(40);
    expect(await noSideScroll(page), 'no horizontal page scroll at 1280 px').toBe(true);

    // The owner turns SRE actions off in Settings › More.
    await page.goto(`${url}/#sre`);
    await expect(page.getByLabel('Allow SRE actions')).toBeChecked(settled);
    await page.getByLabel('Allow SRE actions').click();
    await expect(page.getByLabel('Allow SRE actions')).not.toBeChecked(settled);
    expect((await post('test-coordinator', 'sre-actions', { setting: 'Builder concurrency', from: '3', to: '4', reason: 'More', metric: 'Merges an hour', before: 9.5 })).status).toBe(409);
    await page.goto(`${url}/#master/history`);
    list = page.getByRole('region', { name: 'SRE actions' });
    await expect(list.locator('[data-sre-off]')).toHaveText('SRE actions are off: none is recorded or applied until the owner turns them on in Settings › More.', settled);
    await expect(list.locator('li')).toHaveCount(3);
    await expect(list.locator('li').first().locator('span').first()).toHaveText('SRE actions turned off by operator');
    await context.close();

    // At 390 px the list and the off line fit with no horizontal scroll.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const small = await phone.newPage();
    await signIn(small);
    list = await openHistory(small);
    await expect(list.locator('[data-sre-off]')).toBeVisible(settled);
    await expect(list.locator('li')).toHaveCount(3);
    expect(await noSideScroll(small), 'no horizontal page scroll at 390 px').toBe(true);
    await phone.close();
  } finally {
    const ended = once(child, 'exit'); child.send('stop'); await ended; await database.close();
  }
});
