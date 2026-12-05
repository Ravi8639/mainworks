import { test, expect } from '@playwright/test';
import { openLivePlane, signIn } from './signed-in';

test('e2e:ui-overview — real Overview opens state details and unfinished onboarding', async ({ page, context }) => {
  test.setTimeout(120_000);
  const plane = await openLivePlane(context, 'ui-overview');
  try {
    await signIn(page, '#overview', 'test-human-operator');
    await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
    for (const label of ['Building', 'In review', 'Queued', 'Held', 'Awaiting release']) {
      await page.getByRole('button', { name: new RegExp(`^0 ${label}$`) }).click();
      await expect(page.getByRole('region', { name: 'Details', exact: true })).toContainText(label);
    }
    await page.getByText('Onboarding', { exact: true }).click();
    await expect(page.locator('[data-first-run-step]')).toBeVisible();
  } finally { await plane.close(); }
});
