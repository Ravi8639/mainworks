import type { DeliveryStage } from '../src/model/delivery-stages';

/**
 * GY-5169: the dashboard's words for the loop's delivery stages, for the two views that name every
 * stage: the Task page's stage strip and the Guide's "How a change ships". Each record names every
 * stage of the loop's one list and nothing else, so a stage the loop removes, renames or adds fails
 * the web build's type check here until the strip's timing and the Guide's card follow. 193de141b6e6
 * dropped the per-head trial and the item page kept "Test merge".
 */

/** The instants a change passes, as the item and its ledger record them, in order. */
export type Instant = 'released' | 'submitted' | 'approved' | 'intent' | 'merged';
/** One stage of the strip: its word and the instants its time runs between. */
interface StripStage { label: string; from: Instant; to: Instant }
/**
 * The stage strip: each stage's word and the instants its time runs between. Null where the strip
 * keeps no clock: before its first instant and after its last, because its total runs from release
 * to merge like the median beside it (the top bar's release line carries the deployment).
 */
export const stripStages: Record<DeliveryStage, StripStage | null> = {
  goal: null,
  build: { label: 'Built', from: 'released', to: 'submitted' },
  review: { label: 'Reviewed', from: 'submitted', to: 'approved' },
  queue: { label: 'Queued', from: 'approved', to: 'intent' },
  merge: { label: 'Ship', from: 'intent', to: 'merged' },
  deploy: null,
};

/** The Guide's "How a change ships" card per stage: its title and its one line. */
export const guideStages: Record<DeliveryStage, readonly [title: string, line: string]> = {
  goal: ['Goal', 'You or the Lead files a work item with required criteria.'],
  build: ['Build', 'A worker writes it in its own worktree, a private repository copy.'],
  review: ['Review', 'Another agent checks it against every criterion.'],
  queue: ['Queue', 'Approved changes wait for the loop’s next cycle.'],
  merge: ['Merge', 'The loop merges it to main; no pull request.'],
  deploy: ['Deploy and verify', 'Verified in batches; a failing batch reverts its culprit. Main deploys.'],
};
