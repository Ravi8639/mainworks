// Concern: the trial checkouts under the trials folder (~/.gy/trials) — gy-c trial places and gy-b kept-build places —
// and their taking-back: a dead owner's at once, an unowned one after an hour (GY-2020, GY-4971).
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { removeTree } from '../install/worktree-root.js';
import { readTempOwner, tempOwnerGone, tempOwnerMarker } from '../tmp-reclaim.js';

export const trialCheckoutPrefix = 'gy-c';
export const keptBuildPlacePrefix = 'gy-b';
const abandonedTrialCheckouts = new Set<string>();
/** GY-4971: how old a checkout under the trials folder with no owner marker must be before it is taken back. */
export const unownedCheckoutAgeMs = 3_600_000;
/** GY-4971: a kept built tree's place names the entry that links to it, so a sweep keeps the place while that entry does. */
export const keptPlaceEntry = (place: string) => `${place}.entry`;
const keptPlaceLinked = async (place: string) => {
  const entry = await readFile(keptPlaceEntry(place), 'utf8').catch(() => null);
  return entry !== null && await Promise.all([realpath(entry.trim()), realpath(join(place, 'checkout'))]).then(([linked, own]) => linked === own, () => false);
};
const unownedStale = async (directory: string, ageMs: number) =>
  (await stat(directory).then(found => Date.now() - found.mtimeMs >= ageMs, () => false)) && !await keptPlaceLinked(directory);
/**
 * Takes back what a prefix names under `root` whose owner marker names a process that is gone; with `unownedAfterMs`
 * (the trials folder's default), also one with no marker older than that, unless it is a kept built tree an entry still links.
 */
export async function reclaimTrialCheckouts(root: string, prefixes: readonly string[] = [trialCheckoutPrefix, keptBuildPlacePrefix], unownedAfterMs: number | null = unownedCheckoutAgeMs): Promise<string[]> {
  const removed: string[] = [];
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    if (!prefixes.some(prefix => name.startsWith(prefix))) continue;
    const marker = /\.(?:owner|entry)$/.exec(name);
    // A marker whose directory is gone: its trial was killed between removing the two.
    if (marker) { if (!existsSync(join(root, name.slice(0, marker.index)))) await rm(join(root, name), { force: true }).catch(() => {}); continue; }
    const directory = join(root, name), owner = await readTempOwner(directory).catch(() => null);
    const gone = owner ? abandonedTrialCheckouts.has(directory) || tempOwnerGone(owner) : unownedAfterMs !== null && await unownedStale(directory, unownedAfterMs);
    if (!gone) continue;
    try {
      await removeTree(directory); await rm(tempOwnerMarker(directory), { force: true }); await rm(keptPlaceEntry(directory), { force: true });
      abandonedTrialCheckouts.delete(directory); removed.push(directory);
    } catch { /* the next */ }
  }
  return removed;
}
export async function clearTrialCheckout(directory: string, remove: (path: string) => Promise<void> = removeTree): Promise<void> {
  try { await remove(directory); } catch (error) { abandonedTrialCheckouts.add(directory); throw error; }
  await rm(tempOwnerMarker(directory), { force: true }).catch(() => {});
}
