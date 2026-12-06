// Concern: GY-5104 — the goal review as the loop runs it: the goal's pages captured on the install's
// own running dashboard (scripts/goal-review-pages.mjs, signed in with the loop's coordinator
// credential) and judged by one headless model run on a selected account, as the planner runs.
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildRun } from '../child-runner.js';
import type { HeadlessExec } from '../headless-session.js';
import { duplicateTitleCode, RefusedResponse } from '../model/refusal.js';
import { runtimeReport } from '../model/token-costs.js';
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
  select?: typeof selectAccount;
}) {
  // Beside the checkout, ignored by git: the judge reads the screenshots from here.
  const out = join(root, '.mainworks-goal-review', `${input.anchor.key}-${Date.now()}`);
  await mkdir(out, { recursive: true });
  try {
    return await runGoalReview(input, {
      url: config.url,
      capture: async ({ goal, pages }) => {
        const stdout = String(await deps.run(process.execPath, [goalShotsTool, '--url', config.url, '--token-file', config.credentialFile, '--goal', goal, '--pages', pages.join(','),
          '--viewports', goalReviewViewports.map(({ width, height }) => `${width}x${height}`).join(','), '--out', out], { cwd: root, timeoutMs: 10 * 60_000 }));
        const report = JSON.parse(stdout.trim().split('\n').at(-1) || '{}') as { shots?: string[]; notes?: Record<string, string> };
        const shots = report.shots ?? [];
        const missing = pages.flatMap(page => goalReviewViewports.map(({ width }) => goalShotName(page, width))).filter(name => !shots.includes(name));
        if (missing.length) throw new Error(`the running dashboard was not captured: ${missing.join(', ')} missing`);
        return shots.map(name => ({ name, path: join(out, name), note: report.notes?.[name] }));
      },
      judge: async prompt => {
        const selected = await (deps.select ?? selectAccount)(config, 'worker', { name: 'goal-review', principal: 'goal-review' });
        try {
          // One registry name per goal, so two reviews never collide as runs of one name.
          const name = `goal-review-${input.anchor.key}`;
          const { ended, captured } = await headlessRun(root, config, selected, { name, work: 'goal-review', subject: `Goal review: ${input.goal}`, prompt, headless: deps.headless, coordinatorRoot: deps.coordinatorRoot });
          const output = captured || ended.output;
          if (!ended.ok) throw new Error(`the goal reviewer's run failed: ${ended.containedStep?.error ?? output.slice(-300)}`);
          return runtimeReport(output).reply ?? output;
        } finally { await selected.release?.('the goal review ended').catch(() => false); }
      },
      createWork: async (body, requestId) => {
        try { return await deps.createWork(body, requestId); }
        catch (error) {
          // A shortfall an earlier review filed is still open under the goal: that item is this shortfall's.
          const refused = error instanceof RefusedResponse ? error.body as { code?: unknown; key?: unknown } : null;
          if (refused?.code !== duplicateTitleCode || typeof refused.key !== 'string') throw error;
          return { key: refused.key };
        }
      },
      record: (anchor, body, requestId) => deps.mutate(`work/${anchor.id}/goal-review`, body, requestId),
    });
  } finally { await rm(out, { recursive: true, force: true }); }
}
