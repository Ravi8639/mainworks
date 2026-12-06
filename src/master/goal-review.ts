// Concern: GY-5104 — the goal review as the loop runs it: the goal's pages captured on the install's
// own running dashboard (scripts/goal-review-pages.mjs, signed in with the loop's coordinator
// credential) and judged by one headless model run on a selected account, as the planner runs.
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildRun } from '../child-runner.js';
import { fleetRequest } from '../fleet.js';
import type { HeadlessExec } from '../headless-session.js';
import { runtimeReport } from '../model/token-costs.js';
import type { Work } from '../model/work.js';
import { runGoalReview, type GoalReviewInput } from '../goal-review.js';
import { goalReviewViewports, goalShotName } from '../model/goal-review.js';
import { selectAccount } from './environments.js';
import { headlessRun } from './planner.js';
import type { MasterConfig } from './profiles.js';

export const goalShotsTool = fileURLToPath(new URL('../../scripts/goal-review-pages.mjs', import.meta.url));

export async function goalReviewOnInstall(root: string, config: MasterConfig, input: GoalReviewInput, deps: {
  run: ChildRun; headless?: HeadlessExec; coordinatorRoot?: string;
  mutate: (path: string, body: unknown, requestId?: string) => Promise<unknown>;
  createWork: (body: unknown, requestId: string) => Promise<{ key: string }>;
}) {
  // The loop's snapshot keeps a delivered item's board form; the outcome is its why, read whole.
  const full = await fleetRequest(config, `work/${encodeURIComponent(input.anchor.id)}`).catch(() => input.anchor) as Work;
  const out = join(root, '.mainworks-goal-review', `${input.anchor.key}-${Date.now()}`);
  await mkdir(out, { recursive: true });
  try {
    return await runGoalReview({ ...input, anchor: { ...input.anchor, why: full.why, description: full.description } }, {
      url: config.url,
      capture: async ({ goal, pages }) => {
        const viewports = goalReviewViewports.map(({ width, height }) => `${width}x${height}`).join(',');
        const stdout = String(await deps.run(process.execPath, [goalShotsTool, '--url', config.url, '--token-file', config.credentialFile, '--goal', goal, '--pages', pages.join(','), '--viewports', viewports, '--out', out], { cwd: root, timeoutMs: 10 * 60_000 }));
        const shots = (JSON.parse(stdout.trim().split('\n').at(-1) || '{}') as { shots?: string[] }).shots ?? [];
        const missing = pages.flatMap(page => goalReviewViewports.map(({ width }) => goalShotName(page, width))).filter(name => !shots.includes(name));
        if (missing.length) throw new Error(`the running dashboard was not captured: ${missing.join(', ')} missing`);
        return shots.map(name => ({ name, path: join(out, name) }));
      },
      judge: async prompt => {
        const selected = await selectAccount(config, 'worker', { name: 'goal-review', principal: 'goal-review' });
        try {
          const { ended, captured } = await headlessRun(root, config, selected, { name: 'goal-review', subject: `Goal review: ${input.goal}`, prompt, headless: deps.headless, coordinatorRoot: deps.coordinatorRoot });
          const output = captured || ended.output;
          if (!ended.ok) throw new Error(`the goal reviewer's run failed: ${ended.containedStep?.error ?? output.slice(-300)}`);
          return runtimeReport(output).reply ?? output;
        } finally { await selected.release?.('the goal review ended').catch(() => false); }
      },
      createWork: deps.createWork,
      record: (anchor, body, requestId) => deps.mutate(`work/${anchor.id}/goal-review`, body, requestId),
    });
  } finally { await rm(out, { recursive: true, force: true }); }
}
