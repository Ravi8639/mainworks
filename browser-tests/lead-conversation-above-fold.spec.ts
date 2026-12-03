import { test, expect, type Locator } from '@playwright/test';
import { buildDemoState, demoAnswer, NOW, at } from '../scripts/docs-media-demo.mjs';
import { deriveNotMoving } from '../src/daemon/stall-alarm';
import { installApiFixture, signIn } from './signed-in';
import { serveXterm } from './xterm';

for (const width of [1280, 390]) test(`e2e:lead-conversation-above-fold at ${width}px`, async ({ page }, info) => {
  const state = buildDemoState('static');
  const open = state.work.find((w: any) => w.stage === 'build')!;
  const done = state.work.find((w: any) => w.stage === 'done')!;
  state.work = Array.from({ length: 4030 }, (_, n) => ({
    ...(n < 30 ? open : done), id: `00000000-0000-4000-8000-${String(n + 1).padStart(12, '0')}`,
    key: `DEMO-${n + 1}`, title: `Viewport task ${n + 1}`, sessions: [], lease: null,
    stage: n < 30 ? 'ready' : 'done', stageEnteredAt: at(-120 * 60_000),
    blocker: n < 25 ? 'Release check needs repair' : null,
    blockedAt: n < 25 ? at(-120 * 60_000) : null,
    hold: n >= 25 && n < 30, holdReason: n >= 25 && n < 30 ? 'After the release' : undefined,
  }));
  (state as any).notMoving = deriveNotMoving(state.work as never, NOW);
  let failRead = false;
  await page.setViewportSize({ width, height: 800 });
  await page.clock.setFixedTime(new Date(NOW));
  await serveXterm(page);
  await page.routeWebSocket(/\/api\/terminal/, socket => socket.send(JSON.stringify({ type: 'hello', mode: 'control', session: { state: 'working', since: at(-60_000), pane: '1' } })));
  await installApiFixture(page, {
    work: () => state.work, now: NOW,
    onRoute: async (route, path, url, fallback) => {
      if (path === 'work-snapshot' && failRead) return route.fulfill({ status: 503, json: { error: 'Read unavailable' } });
      if (path === 'status') return route.fulfill({ json: { ...(demoAnswer(state, path, url.searchParams) as Record<string, unknown>), actor: { role: 'admin', sessionKind: 'human' }, caretaker: { checkedAt: at(0), faults: [{ summary: 'Release check needs repair', view: 'lead' }] } } });
      if (path === 'events') return route.fulfill({ json: [{ seq: '1', work_id: state.work[0].id, actor: 'lead', kind: 'message', created_at: at(1), details: { text: 'I am repairing the release check now.' } }] });
      if (['work-snapshot', 'board', 'work'].includes(path) || path.startsWith('work/')) return fallback();
      return route.fulfill({ json: demoAnswer(state, path, url.searchParams) });
    },
  });
  await signIn(page, '#lead');
  await expect(page.locator('#lead-message')).toBeVisible();
  failRead = true;
  await expect(page.locator('.caretaker-pill')).toContainText(/Reconnecting|Offline/, { timeout: 15_000 });
  const aboveFold = async (locator: Locator) => {
    await expect(locator).toBeVisible();
    const box = await locator.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(800);
  };
  await aboveFold(page.locator('#lead-message'));
  const reply = page.getByText('Messaged the builder of “Viewport task 1”', { exact: true });
  await aboveFold(reply);
  const feedBox = (await page.locator('.lead-feed').boundingBox())!;
  const replyBox = (await reply.boundingBox())!;
  expect(replyBox.y, 'latest reply is not clipped by the feed').toBeGreaterThanOrEqual(feedBox.y);
  expect(replyBox.y + replyBox.height).toBeLessThanOrEqual(feedBox.y + feedBox.height);
  for (const [selector, label, count] of [['[data-not-moving]', 'Not moving', 25], ['[data-held]', 'Held', 5]] as const) {
    const section = page.locator(selector);
    const summary = section.locator('summary');
    await expect(summary).toHaveText(`${label} (${count})`);
    await aboveFold(summary);
    expect((await section.boundingBox())!.height).toBeLessThan(55);
    await expect(section.locator('li').first()).toBeHidden();
    await summary.click();
    await expect(section.locator('li')).toHaveCount(count);
    await expect(section.locator('li').first()).toBeVisible();
    await summary.click();
    await expect(section.locator('li').first()).toBeHidden();
  }
  await page.screenshot({ path: info.outputPath(`lead-conversation-${width}.png`) });
  for (const place of ['home', 'work', 'lead', 'settings']) {
    await page.locator(`[data-nav="${place}"]`).click();
    await expect(page.locator('.main-top-bar .caretaker-pill')).toHaveCount(1);
    await expect(page.locator('.caretaker-pill')).toContainText('1 fault');
    await expect(page.locator('.connection')).toHaveCount(0);
    expect(await page.locator('.notice:visible, .stall-alarm:visible').count()).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  }
  failRead = false;
  await expect(page.locator('.caretaker-pill')).not.toContainText(/Reconnecting|Offline/, { timeout: 15_000 });
});
