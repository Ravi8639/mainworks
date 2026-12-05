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
    await page.locator('.overview-more summary').click();
    await page.getByText('Onboarding', { exact: true }).click();
    await expect(page.locator('[data-first-run-step]')).toBeVisible();
  } finally { await plane.close(); }
});

import { overviewWorkload, verifyOverviewDelivery } from './overview-workload';
import { api, apiOk } from '../tests/helpers/api';

test('e2e:ui-overview — full workload, operator and viewer controls, failure and recovery', async ({ page, context }, testInfo) => {
  test.setTimeout(1_800_000);
  const plane = await openLivePlane(context, 'ui-overview-workload', { principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
    { id: 'viewer', role: 'reader', token: 'test-viewer' },
  ] });
  try {
    const workload = await overviewWorkload(plane.engine);
    const verification = await verifyOverviewDelivery(plane.engine, workload.recent);
    expect((await verification.observe(false)).verification.status).not.toBe('verified');
    const snapshot = await apiOk(plane.url, 'test-human-operator', 'work-snapshot', { headers: { 'X-Graphyard-View': 'dashboard' } });
    expect(snapshot.counts.delivered).toBe(4000);
    for (const token of ['test-human-operator', 'test-viewer']) {
      await signIn(page, '#overview', token);
      await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '5 Held', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '25 Queued', exact: true })).toBeVisible();
      await expect(page.locator('[data-overview-alert]')).toHaveCount(1);
      await expect(page.locator('[data-overview-alert]')).toContainText('Lead');
      await expect(page.locator('[data-goal="Reliable delivery"]')).toContainText('0 of 4031 verified live');
      for (const [width, height] of [[1280, 800], [390, 844]]) {
        await page.setViewportSize({ width, height });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        const bottom = await page.getByRole('region', { name: 'Active goals', exact: true }).evaluate(el => el.getBoundingClientRect().bottom);
        expect(bottom).toBeLessThan(height);
        await page.screenshot({ path: testInfo.outputPath(`overview-${token}-${width}.png`), fullPage: true });
      }
      for (const label of ['Building', 'In review', 'Queued', 'Held', 'Awaiting release']) {
        await page.getByRole('button', { name: new RegExp(`^\\d+ ${label}$`) }).click();
        await expect(page.getByRole('region', { name: 'Details', exact: true })).toContainText(label);
      }
      await page.locator('.overview-more summary').click();
      await expect(page.getByRole('button', { name: 'Onboarding', exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: 'Incidents and health' }).click();
      await expect(page.getByRole('region', { name: 'Factory health' })).toBeVisible();
      await page.getByRole('button', { name: 'Activity since last visit' }).click();
      await expect(page.getByRole('region', { name: 'Since you last looked' })).toBeVisible();
      const form = page.getByRole('form', { name: 'Tell the Lead' });
      if (token === 'test-human-operator') {
        await form.getByRole('textbox').fill('Keep release recovery first.');
        await form.getByRole('button', { name: 'Send', exact: true }).click();
        await expect(form).toContainText('Sent to the Lead.');
        const messages = await apiOk(plane.url, token, 'master/messages');
        expect(messages.messages.some((message: { text: string }) => message.text === 'Keep release recovery first.')).toBe(true);
      } else {
        await expect(form).toHaveCount(0);
        expect((await api(plane.url, token, 'master/messages', { body: { text: 'Forbidden steering' } })).status).toBe(403);
        expect((await api(plane.url, token, `work/${workload.held[0].id}/ready`, { body: {} })).status).toBe(403);
      }
      await page.getByRole('button', { name: 'Manager guide', exact: true }).click();
      await expect(page.getByRole('link', { name: /claude.ai\/artifact/ })).toHaveAttribute('target', '_blank');
      await page.getByRole('button', { name: 'Got it', exact: true }).click();
      await expect(page.getByRole('region', { name: 'First time here?' })).toHaveCount(0);
      await page.getByRole('button', { name: 'Work lists', exact: true }).click();
      await expect(page.getByRole('button', { name: 'View active work', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Open blocked work', exact: true }).click();
      await expect(page).toHaveURL(/work.*filter=blocked/);
      await page.goto('/?sign-in#overview');
    }
    expect((await verification.observe(true)).verification.status).toBe('verified');
    // The inverse action is a real ready write; a refused reader write above did not clear it.
    await workload.step('ready', workload.held[0], { reason: 'Recovery completed' });
    await signIn(page, '#overview', 'test-human-operator');
    await expect(page.locator('[data-goal="Reliable delivery"]')).toContainText('1 of 4031 verified live');
    await expect(page.getByRole('button', { name: '4 Held', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '26 Queued', exact: true })).toBeVisible();
    // Failed transport leaves the last known state visible; retry recovers without fabricated data.
    await page.route('**/api/work-snapshot?view=closed', route => route.fulfill({ status: 503, json: { error: 'Temporary read failure' } }));
    await page.getByRole('button', { name: /^0 Awaiting release$/ }).click();
    await expect(page.getByRole('region', { name: 'Details', exact: true })).toContainText('Could not load work.');
    await page.screenshot({ path: testInfo.outputPath('overview-failed-read.png'), fullPage: true });
    await page.unroute('**/api/work-snapshot?view=closed');
    await page.getByRole('button', { name: 'Close details', exact: true }).click();
    await page.getByRole('button', { name: /^0 Awaiting release$/ }).click();
    await expect(page.getByRole('region', { name: 'Details', exact: true })).toContainText('No changes.');
  } finally { await plane.close(); }
});
