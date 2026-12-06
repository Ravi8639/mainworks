// Concern: GY-5104 — one goal review run: record it running, capture the goal's pages on the install's
// running dashboard at both viewports, have a model judge them against the goal's outcome, file each
// shortfall as an item under the goal, and record the verdict with its screenshots.
import { readFile } from 'node:fs/promises';
import type { Work } from './model/work.js';
import { goalPages, goalReviewPrompt, goalShortfallItem, parseGoalReviewAnswer, type GoalReview } from './model/goal-review.js';

export interface GoalReviewInput { goal: string; anchor: Work; items: Work[] }
/** One screenshot of a goal page; `note` is what the capture measured of that page, such as a sideways scroll. */
export interface GoalShot { name: string; path: string; note?: string }
export interface GoalReviewPorts {
  /** The install's running dashboard. */
  url: string;
  /** Opens `pages` for the goal on the running dashboard at 1280x800 and 390x844; answers each screenshot written. */
  capture: (input: { goal: string; pages: string[] }) => Promise<GoalShot[]>;
  /** One model run over the prompt; answers its whole output. */
  judge: (prompt: string) => Promise<string>;
  createWork: (body: Record<string, unknown>, requestId: string) => Promise<{ key: string }>;
  /** POSTs `work/:id/goal-review` as the loop's coordinator. */
  record: (anchor: Work, body: Record<string, unknown>, requestId: string) => Promise<unknown>;
}

const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 900);

export async function runGoalReview(input: GoalReviewInput, ports: GoalReviewPorts, now = () => new Date()): Promise<Pick<GoalReview, 'state' | 'shortfalls' | 'screenshots' | 'reason'>> {
  const { goal, anchor, items } = input, run = now().toISOString(), keys = items.map(item => item.key);
  const record = (body: Record<string, unknown>, step: string) => ports.record(anchor, { goal, items: keys, ...body }, `goal-review:${anchor.key}:${run}:${step}`);
  await record({ state: 'running' }, 'running');
  try {
    const outcome = anchor.why?.trim() || anchor.description?.trim() || null;
    const shots = await ports.capture({ goal, pages: goalPages(goal, outcome, items) });
    if (!shots.length) throw new Error('no page of the running dashboard was captured');
    const answer = await ports.judge(goalReviewPrompt({ goal, outcome, items, url: ports.url, shots }));
    const shortfalls = parseGoalReviewAnswer(answer, shots.map(shot => shot.name));
    const screenshots = await Promise.all(shots.map(async shot => ({ name: shot.name, mediaType: 'image/png', bytes: (await readFile(shot.path)).toString('base64') })));
    for (const [index, shortfall] of shortfalls.entries())
      shortfall.key = (await ports.createWork(goalShortfallItem(goal, anchor, shortfall), `goal-review:${anchor.key}:${run}:${index}`)).key;
    const state = shortfalls.length ? 'shortfalls' : 'delivered';
    await record({ state, shortfalls, screenshots }, state);
    return { state, shortfalls, screenshots: shots.map(shot => shot.name) };
  } catch (error) {
    const reason = firstLine(error);
    await record({ state: 'could-not-run', reason }, 'could-not-run');
    return { state: 'could-not-run', shortfalls: [], screenshots: [], reason };
  }
}
