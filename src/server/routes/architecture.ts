import { join, resolve } from 'node:path';
import { extractArchitecture, type ArchitectureDocument } from '../../architecture/extract.js';
import { architectureOverlays } from '../../architecture/overlays.js';
import { liveRelease, repositoryToplevel, servingReport } from '../../deploy-watch.js';
import { stateDirectory } from '../../install/layout.js';
import { gitRunnerFor } from '../../merge-writer/local-observation.js';
import type { Work } from '../../model.js';
import { setting } from '../../setting.js';
import { defineRoutes } from '../routes.js';

// One revision's document at a time: extraction reads committed blobs, each blob's facts cached on disk.
let extracted: { at: string; document: Promise<ArchitectureDocument> } | null = null;
function documentAt(repo: string, revision: string) {
  const at = `${repo}@${revision}`;
  if (extracted?.at !== at) {
    const document = extractArchitecture({ repo, revision, cacheDir: join(stateDirectory(repo), 'architecture-cache') });
    extracted = { at, document };
    document.catch(() => { if (extracted?.document === document) extracted = null; });
  }
  return extracted.document;
}

/**
 * GY-4979: who is changing which component. The map of the served revision (else main's tip) from
 * the checkout this process serves from, with every in-flight item's agents placed on it, and the
 * merged items the served revision does not contain yet.
 */
export const architectureRoutes = defineRoutes('architecture', [{
  method: 'GET', path: '/api/architecture/overlays',
  async handle({ services, operatorVisible }) {
    const { engine, repository, principals } = services;
    const runner = engine.gitRunner === undefined ? engine.gitRunner = gitRunnerFor(setting('REPOSITORY_ROOT') ?? process.cwd()) : engine.gitRunner;
    const root = setting('REPOSITORY_ROOT')?.trim() ? resolve(setting('REPOSITORY_ROOT')!) : runner ? repositoryToplevel(process.cwd()) : null;
    const read = runner ? async (args: readonly string[]) => { const result = await runner(args); if (result.status !== 0) throw new Error(result.stderr); return result.stdout; } : null;
    if (!root || !read) return { error: 'No checkout to map: set GRAPHYARD_REPOSITORY_ROOT to the repository this control plane serves.' };
    const serving = await servingReport(root, repository ?? '', engine.baseBranch, async args => (await read(args)).trim());
    const work = operatorVisible(await engine.store.fleet());
    const live = await liveRelease(root, serving.commit, serving.main, work, read);
    const document = await documentAt(root, live?.commit ?? serving.commit ?? serving.main ?? 'HEAD');
    const merged = (await Promise.all((live?.waiting ?? []).map(key => engine.store.workDocument(key)))).filter((item): item is Work => !!item);
    const names = new Map(principals.map(({ actor }) => [actor.id, actor.displayName ?? actor.id]));
    return { served: live?.commit ?? serving.commit, ...architectureOverlays({ document, work, merged, nameOf: id => names.get(id) ?? id, now: new Date() }) };
  },
}]);
