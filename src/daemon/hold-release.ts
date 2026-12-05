// Concern: GY-4917 — the loop releases a typed hold once its condition holds: the named item is
// done (merged and served, GY-4933), the named commit is served, or the named instant has passed.
import type { HoldUntil, Work } from '../model.js';
import type { GitRunner } from '../merge-writer/local-observation.js';

/** `served` when it is `sha` or descends from it in `git`'s checkout, else null. */
export async function commitServed(sha: string, served: string | null | undefined, git: GitRunner): Promise<string | null> {
  if (!served) return null;
  if (served.startsWith(sha)) return served;
  return (await git(['merge-base', '--is-ancestor', sha, served])).status === 0 ? served : null;
}

type Deployed = (sha: string) => Promise<string | null>;

/** Why the hold's condition holds now, or null while it does not. */
export async function holdCleared(until: HoldUntil, work: readonly Work[], now: number, deployed?: Deployed): Promise<string | null> {
  if (until.kind === 'item') {
    // GY-4933: a merged item clears the hold once its merge is served; one closed unmerged, once done.
    const named = work.find(item => item.key === until.key && item.stage === 'done'), merge = named?.delivery?.mergeSha;
    if (!named) return null;
    if (!merge) return `${until.key} is done`;
    const served = deployed && await deployed(merge);
    return served ? `${until.key}'s merge ${merge.slice(0, 12)} is in the served commit ${served.slice(0, 12)}` : null;
  }
  if (until.kind === 'time') return Date.parse(until.at) <= now ? `${until.at} has passed` : null;
  return deployed && await deployed(until.sha) ? `${until.sha.slice(0, 12)} is deployed` : null;
}

/** The held items whose condition holds, with the reason each is released. */
export async function clearedHolds(work: readonly Work[], now: number, deployed?: Deployed) {
  const cleared: { item: Work; reason: string }[] = [];
  for (const item of work) {
    if (!item.hold || !item.holdUntil || item.stage === 'done') continue;
    const reason = await holdCleared(item.holdUntil, work, now, deployed).catch(() => null);
    if (reason) cleared.push({ item, reason: `Hold cleared: ${reason}` });
  }
  return cleared;
}
