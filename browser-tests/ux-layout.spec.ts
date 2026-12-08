import { test, expect } from '@playwright/test';
import { openSignedIn } from './signed-in';
import { expectEveryRoute, routes } from './routes';
import { ownerBar, pillWhole } from './status-pill';

// GY-3478: the UX standard's one mechanical check. Every page in the view registry, every Settings row and an item page,
// at phone and desktop width, as a reader and as an admin, scroll no wider than the window. At 1280 px the top bar carries the
// owner's real-sized status (GY-5369) and its status pill shows its whole text on every page.

for (const role of ['reader', 'admin']) for (const width of [390, 1280]) {
  test(`e2e:ux-layout — no page scrolls sideways at ${width} px as ${role}`, async ({ page }) => {
    test.setTimeout(120_000);
    expectEveryRoute();
    await page.setViewportSize({ width, height: 900 });
    await page.routeWebSocket(/\/api\/terminal/, () => {});
    await openSignedIn(page, { board: role, ...(width === 1280 ? ownerBar() : {}) });
    await expect(page.getByRole('main').getByRole('heading', { level: 1 }).first()).toBeVisible();
    const wide: string[] = [];
    for (const target of [...routes, 'GY-13']) {
      await page.evaluate(hash => { location.hash = hash; }, target);
      await expect(page.getByRole('main').getByRole('heading', { level: 1 }).first()).toBeVisible();
      await page.waitForTimeout(150);
      if (width === 1280) await pillWhole(page, target);
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
      if (scrollWidth !== clientWidth) wide.push(`${target}: ${scrollWidth} > ${clientWidth}`);
    }
    expect(wide, 'pages wider than the window').toEqual([]);
  });
}
