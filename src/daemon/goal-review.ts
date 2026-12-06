// Concern: GY-5104 — on the deploy that makes a goal's last open item live, the loop launches one goal
// review of it (src/goal-review.ts); the served commit read is the deploy alert's (delivery-alerts.ts).
import type { Cycle } from './cycle.js';
import { goalsDueReview } from '../model/goal-review.js';
import type { GoalReviewInput } from '../goal-review.js';

const running = new Set<string>();

/** Launches the goal reviews this cycle owes, beside the cycle; answers the launched runs. */
export async function goalReviewStep(cycle: Pick<Cycle, 'config' | 'state' | 'effects' | 'snapshot' | 'clock' | 'log'>): Promise<Promise<unknown>[]> {
  const { config, state, effects, snapshot, clock, log } = cycle;
  const reads = effects.mergeWriter;
  if (config.forPerson || !effects.goalReview || !reads?.git) return [];
  const served = (await reads.serveRecord?.().catch(() => null))?.commit ?? (await Promise.resolve(effects.servingCommit?.()).catch(() => null)) ?? null;
  const previous = state.goalReview.served;
  let newly = new Set<string>();
  if (served && served !== previous) {
    // The first served commit the loop sees is only remembered: it says nothing about what this deploy made live.
    if (previous) newly = new Set((await reads.git(['rev-list', `${previous}..${served}`]).catch(() => '')).split('\n').map(line => line.trim()).filter(Boolean));
    state.goalReview.served = served;
    await effects.persist(state);
  }
  const launch = effects.goalReview;
  return goalsDueReview(snapshot.work, newly, clock).filter(({ goal }) => !running.has(goal)).map((input: GoalReviewInput) => {
    running.add(input.goal);
    log(`[mainworks-master] cycle ${state.cycle}: goal review of "${input.goal}" launched`);
    return launch(input).catch(error => log(`[mainworks-master] goal review of "${input.goal}" failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => running.delete(input.goal));
  });
}
