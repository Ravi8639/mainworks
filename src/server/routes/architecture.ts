import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { defineRoutes, parseJson } from '../routes.js';
import { demand, type Work } from '../../model.js';
import { liveRelease, servingReport } from '../../deploy-watch.js';
import { stateDirectory } from '../../install/layout.js';
import { servingCheckout } from './status.js';
import { extractArchitecture, type ArchitectureDocument } from '../../architecture/extract.js';
import { architectureOverlays } from '../../architecture/overlays.js';

// GY-4975: architecture graphs keyed by (repository, revision), joined to what serves. The map shows the
// served revision's graph, else its nearest ancestor's with the served revision named as pending.

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const postSchema = z.object({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  revision: sha,
  document: z.object({ schema: z.literal('mainworks.architecture/1'), components: z.array(z.object({ id: z.string(), name: z.string(), paths: z.array(z.string()) }).passthrough()) }).passthrough().optional(),
  sameAs: sha.optional(),
}).refine(body => !body.document !== !body.sameAs, 'Send document or sameAs, not both');

/** How far back from the served revision the map looks for a stored graph. */
const ancestorWindow = 1000;
const sameRepository = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The serve history's last commit other than `served` — a rollback when `served` is its ancestor. */
function previousServed(root: string, served: string): string | null {
  let lines: string[];
  try { lines = readFileSync(join(stateDirectory(root), 'serve-history.jsonl'), 'utf8').split('\n'); } catch { return null; }
  for (const line of lines.reverse()) {
    try { const commit = (JSON.parse(line) as { commit?: unknown }).commit; if (typeof commit === 'string' && commit !== served) return commit; } catch { /* blank or malformed */ }
  }
  return null;
}

// GY-4979: one revision's document at a time for the overlays: extraction reads committed blobs, each blob's facts cached on disk.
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

export const architectureRoutes = defineRoutes('architecture', [
  { method: 'POST', path: '/api/architecture/graphs', async handle(context) {
    const { actor, services } = context;
    demand(actor.role === 'operator-agent' || actor.role === 'coordinator' || actor.role === 'admin', 'Architecture graphs are posted by the loop', 403);
    const body = postSchema.parse(await parseJson(context, 64_000_000));
    const pool = services.engine.store.pool;
    let sameAs = body.sameAs ?? null;
    if (sameAs) {
      const target = (await pool.query('SELECT same_as FROM architecture_graphs WHERE repository = $1 AND revision = $2', [body.repository, sameAs])).rows[0];
      demand(target, `No graph is stored for ${sameAs.slice(0, 12)}; post its document first`, 409);
      sameAs = target.same_as ?? sameAs;
    }
    const inserted = await pool.query(`INSERT INTO architecture_graphs(repository, revision, document, same_as) VALUES ($1, $2, $3, $4)
      ON CONFLICT (repository, revision) DO NOTHING RETURNING revision`, [body.repository, body.revision, body.document ? JSON.stringify(body.document) : null, sameAs]);
    if (inserted.rowCount && body.document) {
      const components = body.document.components;
      await pool.query(`INSERT INTO architecture_components(repository, id, name, roots, first_revision, last_revision)
        SELECT $1, c.id, c.name, c.roots, $2, $2 FROM jsonb_to_recordset($3::jsonb) AS c(id text, name text, roots jsonb)
        ON CONFLICT (repository, id) DO UPDATE SET name = EXCLUDED.name, roots = EXCLUDED.roots, last_revision = EXCLUDED.last_revision`,
      [body.repository, body.revision, JSON.stringify(components.map(component => ({ id: component.id, name: component.name, roots: component.paths })))]);
    }
    return { repository: body.repository, revision: body.revision, stored: inserted.rowCount === 1 };
  } },
  { method: 'GET', path: '/api/architecture', async handle({ url, services }) {
    const { engine } = services;
    const repository = url.searchParams.get('repository') || services.repository;
    const own = sameRepository(repository, services.repository);
    const { servingRoot, read } = servingCheckout(engine);
    const serving = own ? await servingReport(servingRoot, repository, engine.baseBranch, read && (async args => (await read(args)).trim())) : null;
    const watched = own ? services.production?.status() : null;
    const served = serving?.commit ?? (watched?.observedAt && !watched.error ? watched.serving ?? null : null);
    const pool = engine.store.pool;
    let row: { revision: string; document: ArchitectureDocument | null; same_as: string | null } | undefined;
    if (served && read) {
      const ancestors = (await read(['rev-list', `--max-count=${ancestorWindow}`, served]).catch(() => '')).split('\n').map(line => line.trim()).filter(Boolean);
      const rows = (await pool.query('SELECT revision, document, same_as FROM architecture_graphs WHERE repository = $1 AND revision = ANY($2)', [repository, ancestors])).rows;
      const byRevision = new Map(rows.map(entry => [entry.revision, entry]));
      row = ancestors.map(revision => byRevision.get(revision)).find(Boolean);
    } else {
      row = (await pool.query('SELECT revision, document, same_as FROM architecture_graphs WHERE repository = $1 ORDER BY created_at DESC LIMIT 1', [repository])).rows[0];
    }
    const graph = row ? row.document ?? (await pool.query('SELECT document FROM architecture_graphs WHERE repository = $1 AND revision = $2', [repository, row.same_as])).rows[0]?.document ?? null : null;
    const previous = served && servingRoot ? previousServed(servingRoot, served) : null;
    const rolledBackFrom = previous && read && await read(['merge-base', '--is-ancestor', served!, previous]).then(() => true, () => false) ? previous : null;
    const rulings = (await pool.query('SELECT from_id AS "from", to_id AS "to", kind, ruling, reason, by_principal AS by, at FROM architecture_rulings WHERE repository = $1 ORDER BY at', [repository])).rows;
    return {
      repository, main: serving?.main ?? null, served, shown: row?.revision ?? null,
      pending: served && row?.revision !== served ? served : null, rolledBackFrom,
      sameAs: row?.same_as ?? null, graph, rulings,
    };
  } },
  // GY-4979: who is changing which component — the map of the served revision (else main's tip) with every
  // in-flight item's agents placed on it, and the merged items the served revision does not contain yet.
  { method: 'GET', path: '/api/architecture/overlays', async handle({ services, operatorVisible }) {
    const { engine, repository, principals } = services;
    const { servingRoot: root, read } = servingCheckout(engine);
    if (!root || !read) return { error: 'No checkout to map: set GRAPHYARD_REPOSITORY_ROOT to the repository this control plane serves.' };
    const serving = await servingReport(root, repository ?? '', engine.baseBranch, async args => (await read(args)).trim());
    const work = operatorVisible(await engine.store.fleet());
    const live = await liveRelease(root, serving.commit, serving.main, work, read);
    const document = await documentAt(root, live?.commit ?? serving.commit ?? serving.main ?? 'HEAD');
    const merged = (await Promise.all((live?.waiting ?? []).map(key => engine.store.workDocument(key)))).filter((item): item is Work => !!item);
    const names = new Map(principals.map(({ actor }) => [actor.id, actor.displayName ?? actor.id]));
    return { served: live?.commit ?? serving.commit, ...architectureOverlays({ document, work, merged, nameOf: id => names.get(id) ?? id, now: new Date() }) };
  } },
  // A file at a revision, read from the served checkout, so the map can open a link's evidence.
  { method: 'GET', path: '/api/architecture/blob', async handle({ url, services }) {
    const revision = sha.parse(url.searchParams.get('revision'));
    const path = z.string().min(1).parse(url.searchParams.get('path'));
    const repository = url.searchParams.get('repository') || services.repository;
    demand(sameRepository(repository, services.repository), `Only ${services.repository}'s files are readable here`, 404);
    const { read } = servingCheckout(services.engine);
    demand(read, 'No checkout to read from', 404);
    const text = await read!(['show', `${revision}:${path}`]).catch(() => null);
    demand(text !== null, `${path} is not in ${revision.slice(0, 12)}`, 404);
    return { repository, revision, path, text };
  } },
]);
