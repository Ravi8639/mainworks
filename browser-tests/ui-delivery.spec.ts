import { test, expect } from '@playwright/test';
import { openLivePlane, signInWithLink } from './signed-in';

test('e2e:ui-delivery — Delivery defaults to Releases with three independent facts', async ({ page, context }) => {
  const plane = await openLivePlane(context, 'ui_delivery');
  try {
    await signInWithLink(page, plane.url, 'delivery');
    await expect(page.getByRole('heading', { name: 'Delivery', exact: true })).toBeVisible();
    for (const label of ['Merged on main', 'Observed serving', 'Verified live']) {
      await expect(page.getByLabel(label, { exact: true })).toBeVisible();
    }
  } finally { await plane.close(); }
});
