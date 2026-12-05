import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { account, architectureWorld, source } from './architecture-world';

// e2e:ui-architecture — GY-4979 AC-2. A real plane over a real checkout, the dashboard in a real
// browser at 1280x800 and 390x844, opened from Delivery → Architecture: an item claimed with no
// observed files, no worktree diff and no planned files waits in the lobby with its key and the
// reason; a reviewer session on a submitted head stands at the head's building; a Builder arriving
// while a building is selected and the map is zoomed moves no building and keeps the selection and
// the zoom. Nothing scrolls sideways; full-page screenshots are kept for product review.

const grace = account('worker-grace', 'Grace Hopper'), edsger = account('worker-edsger', 'Edsger Dijkstra');
const onePoll = { timeout: 7_000 };
const tile = (page: Page, name: string) => page.locator(`.building[data-building="${name}"]`);
const boxes = (page: Page) => page.locator('.building').evaluateAll(nodes => nodes.map(node => { const { x, y, width, height } = node.getBoundingClientRect(); return { name: node.getAttribute('data-building'), x, y, width, height }; }));
const shots = process.env.UI_REVIEW_SHOTS ? new URL('../verification/ui-review/after/', import.meta.url) : null;

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:ui-architecture — the lobby names an unplaced item and why, a reviewer stands at the head's building, and a figure moves no building, selection or zoom, at ${viewport.width} px`, async ({ page, context }) => {
    test.setTimeout(150_000);
    await page.setViewportSize(viewport);
    const map = await architectureWorld(context, `ui-architecture-${viewport.width}`);
    const { world } = map;
    try {
      const waiting = await map.unplaced('Rename the lease reader', edsger);
      const reviewed = await world.submit('Server answers the lease page', { 'src/server/a.ts': source('page') });
      await map.reviewing(reviewed);
      const next = await world.submit('Store keeps a second lease', { 'src/store/d.ts': source('second') });

      await map.signIn(page);
      await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Delivery' }).click();
      await page.getByRole('button', { name: 'Architecture', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Architecture', level: 1 })).toBeVisible({ timeout: 15_000 });

      // The lobby: the key and the reason.
      const lobby = page.getByRole('region', { name: 'Lobby' });
      await expect(lobby.locator(`[data-lobby="${waiting.key}"]`)).toContainText(`${waiting.key} Builder Edsger Dijkstra: No observed or planned files yet`, { timeout: 15_000 });
      await expect(page.locator(`[data-figure="${waiting.key}"]`)).toHaveCount(0);
      // The reviewer of the submitted head stands at its building.
      await expect(tile(page, 'src/server').locator(`[data-figure="${reviewed.key}"]`)).toContainText('Reviewer reviewer');

      // Select a building and zoom in; then a Builder arrives.
      await tile(page, 'src/store').click();
      await page.getByRole('button', { name: 'Close up' }).click();
      await expect(page.getByRole('region', { name: 'Component' })).toContainText('Nobody is changing it now.');
      const before = await boxes(page);
      expect(before.map(entry => entry.name)).toEqual(['(root modules)', 'src/merge-writer', 'src/server', 'src/store']);
      await map.reworkedBy(next, grace);
      await expect(tile(page, 'src/store').locator(`[data-figure="${next.key}"]`)).toContainText('Builder Grace Hopper', onePoll);
      expect(await boxes(page), 'no building moved or changed size').toEqual(before);
      await expect(tile(page, 'src/store')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('button', { name: 'Close up' })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('region', { name: 'Component' }).locator(`[data-working="${next.key}"]`)).toContainText('Builder Grace Hopper');

      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 'no sideways scroll').toBeLessThanOrEqual(0);
      if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: new URL(`architecture-${viewport.width}.jpg`, shots).pathname, fullPage: true, quality: 70 }); }
    } finally { await map.close(); }
  });
}
