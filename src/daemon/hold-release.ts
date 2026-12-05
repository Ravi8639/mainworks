// Concern: GY-4917 — the loop releases a typed hold once its condition holds: the named item is
// done, the named commit is served, or the named instant has passed.
import type { HoldUntil, Work } from '../model.js';
import type { GitRunner } from '../merge-writer/local-observation.js';

/** Whether `served` is `sha` or descends from it in `git`'s checkout. */
export async function commitServed(sha: string, served: string | null | undefined, git: GitRunner): Promise<boolean> {
  if (!served) return false;
  if (served.startsWith(sha)) return true;
  return (await git(['merge-base', '--is-ancestor', sha, served])).status === 0;
}

/** Why the hold's condition holds now, or null while it does not. */
export async function holdCleared(until: HoldUntil, work: readonly Work[], now: number, deployed?: (sha: string) => Promise<boolean>): Promise<string | null> {
  if (until.kind === 'item') return work.some(item => item.key === until.key && item.stage === 'done') ? `${until.key} is done` : null;
  if (until.kind === 'time') return Date.parse(until.at) <= now ? `${until.at} has passed` : null;
  return deployed && await deployed(until.sha) ? `${until.sha.slice(0, 12)} is deployed` : null;
}

/** The held items whose condition holds, with the reason each is released. */
export async function clearedHolds(work: readonly Work[], now: number, deployed?: (sha: string) => Promise<boolean>) {
  const cleared: { item: Work; reason: string }[] = [];
  for (const item of work) {
    if (!item.hold || !item.holdUntil || item.stage === 'done') continue;
    const reason = await holdCleared(item.holdUntil, work, now, deployed).catch(() => null);
    if (reason) cleared.push({ item, reason: `Hold cleared: ${reason}` });
  }
  return cleared;
}
