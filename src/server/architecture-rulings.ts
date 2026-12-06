// GY-4980: Investigate on an inferred link of an architecture map files one read-only investigator
// ask; the loop's pass files at most five for the edges without a ruling. The verdicts are rulings
// keyed by (repository, from, to, kind, evidence fingerprint) that stand while the fingerprint holds.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { demand, type Principal } from '../model.js';
import type { Services } from './routes.js';
import type { ArchitectureDocument, Edge, Evidence } from '../architecture/extract.js';
import type { InvestigatorNote } from '../investigator.js';
import { applyRulings, evidenceFingerprint, investigationQuestion, investigable, isOpen, verdictOf, type AskView, type Ruling } from '../architecture/rulings.js';
import { activeInvestigatorHost } from './investigator-ask-queue.js';

/** The asks one pass of the loop files: the rest wait for the next pass. */
export const maxAsksPerPass = 5;

const id = z.string().min(1).max(200);
const evidenceEntry = z.object({ path: z.string(), line: z.number().int(), text: z.string() }).passthrough();
/** The parts of a document an investigation reads; every other field passes through to the view unchanged. */
const documentSchema = z.object({
  revision: z.string().min(1).max(200),
  components: z.array(z.object({ id, name: z.string() }).passthrough()),
  edges: z.array(z.object({ from: id, to: id, kind: z.string().min(1).max(40), confidence: z.string().min(1).max(40), evidence: z.array(evidenceEntry), table: z.string().max(200).optional() }).passthrough()),
}).passthrough();
const investigateSchema = z.object({
  repository: z.string().min(1).max(200).optional(),
  document: documentSchema.optional(),
  revision: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  edge: z.object({ from: id, to: id, kind: z.string().min(1).max(40), table: z.string().max(200).nullable().optional() }).strict().optional(),
  host: z.string().min(1).max(200).optional(),
}).strict();

const scoped = (actor: Principal, repository: string) => demand(actor.role !== 'operator-agent' || !!actor.scope?.repositories.includes(repository), 'Repository is outside operator-agent scope', 403);

interface AskRow {
  id: string; repository: string; revision: string; from_id: string; to_id: string; from_name: string; to_name: string; kind: string; table_name: string | null;
  fingerprint: string; evidence: Evidence[]; question: string; host: string | null; state: AskView['state']; by_principal: string; note: InvestigatorNote | null;
  ruling: Ruling['ruling'] | null; created_at: string | Date; finished_at: string | Date | null;
}
const iso = (value: string | Date | null) => value ? new Date(value).toISOString() : null;
const askView = (row: AskRow): AskView => ({
  id: row.id, repository: row.repository, revision: row.revision, from: row.from_id, to: row.to_id, from_name: row.from_name, to_name: row.to_name,
  kind: row.kind, table: row.table_name, fingerprint: row.fingerprint, evidence: row.evidence, question: row.question, state: row.state, host: row.host,
  by: row.by_principal, note: row.note, ruling: row.ruling, created_at: iso(row.created_at)!, finished_at: iso(row.finished_at),
});
const askColumns = 'id, repository, revision, from_id, to_id, from_name, to_name, kind, table_name, fingerprint, evidence, question, host, state, by_principal, note, ruling, created_at, finished_at';
const key = (edge: Edge) => ({ from: edge.from, to: edge.to, kind: edge.kind, fingerprint: evidenceFingerprint(edge.evidence) });
const sameKey = (left: { from: string; to: string; kind: string; fingerprint: string }, right: { from: string; to: string; kind: string; fingerprint: string }) =>
  left.from === right.from && left.to === right.to && left.kind === right.kind && left.fingerprint === right.fingerprint;

async function storedDocument(services: Services, repository: string, revision?: string): Promise<ArchitectureDocument | null> {
  const pool = services.engine.store.pool;
  const row = revision
    ? (await pool.query('SELECT revision, document, same_as FROM architecture_graphs WHERE repository = $1 AND revision = $2', [repository, revision])).rows[0]
    : (await pool.query('SELECT revision, document, same_as FROM architecture_graphs WHERE repository = $1 ORDER BY created_at DESC LIMIT 1', [repository])).rows[0];
  if (!row) return null;
  const doc = row.document ?? (await pool.query('SELECT document FROM architecture_graphs WHERE repository = $1 AND revision = $2', [repository, row.same_as])).rows[0]?.document ?? null;
  return doc ? { ...doc, revision: row.revision } as ArchitectureDocument : null;
}

/** Every ruling and ask of a repository: the panel's reads, and what the next pass and the view are computed from. */
export async function readRulings(services: Services, repository: string): Promise<{ rulings: Ruling[]; asks: AskView[] }> {
  const asks = (await services.engine.store.pool.query(`SELECT ${askColumns} FROM architecture_asks WHERE repository = $1 ORDER BY created_at, id`, [repository])).rows.map(askView);
  const rows = (await services.engine.store.pool.query(
    'SELECT repository, from_id, to_id, kind, fingerprint, ruling, reason, ask_id, by_principal, at FROM architecture_rulings WHERE repository = $1 ORDER BY at, ask_id', [repository],
  )).rows as { repository: string; from_id: string; to_id: string; kind: string; fingerprint: string; ruling: Ruling['ruling']; reason: string; ask_id: string | null; by_principal: string; at: string | Date }[];
  const rulings = rows.flatMap((row): Ruling[] => {
    const ask = row.ask_id ? asks.find(entry => entry.id === row.ask_id) : undefined;
    return ask ? [{ repository: row.repository, from: row.from_id, to: row.to_id, from_name: ask.from_name, to_name: ask.to_name, kind: row.kind, table: ask.table, fingerprint: row.fingerprint, ruling: row.ruling, reason: row.reason, by: row.by_principal, at: iso(row.at)!, ask }] : [];
  });
  return { rulings, asks };
}

/** GET /api/architecture/rulings?repository: the rulings with the ask each came from; a viewer may read them. */
export async function listRulings(services: Services, actor: Principal, repository: string) {
  scoped(actor, repository);
  return { rulings: (await readRulings(services, repository)).rulings };
}

/** GET /api/investigator-asks?repository&id: asks on the map's inferred links (or one ask when id is given); a viewer may read them. */
export async function listAsks(services: Services, actor: Principal, repository: string, askId?: string | null) {
  scoped(actor, repository);
  const asks = (await readRulings(services, repository)).asks;
  if (!askId) return { asks };
  const ask = asks.find(entry => entry.id === askId);
  demand(ask, 'Investigator ask not found', 404);
  return { ask };
}

/**
 * POST /api/architecture/investigate {repository?, document?, revision?, edge?: {from, to, kind, table}, host?}:
 * with `edge`, one ask for that inferred link (the Investigate control); without, the loop's pass over
 * the document, at most five asks for inferred edges with neither a standing ruling nor an open ask.
 * Answers the asks filed and the document with its rulings applied, as the panel shows it.
 */
export async function investigate(services: Services, actor: Principal, body: unknown) {
  demand(!['reader', 'reporter'].includes(actor.role), 'A viewer reads rulings; an operator or the loop investigates', 403);
  const input = investigateSchema.parse(body);
  const repository = input.repository ?? services.repository;
  scoped(actor, repository);
  const document = (input.document as unknown as ArchitectureDocument | undefined) ?? await storedDocument(services, repository, input.revision);
  demand(document, 'No architecture map is stored for this revision', 404);
  const standing = await readRulings(services, repository);
  const chosen: Edge[] = [];
  if (input.edge) {
    const edge = document!.edges.find(entry => entry.from === input.edge!.from && entry.to === input.edge!.to && entry.kind === input.edge!.kind && (entry.table ?? null) === (input.edge!.table ?? null));
    demand(edge?.confidence === 'inferred', 'Only an inferred link can be investigated', 404);
    const ruling = standing.rulings.find(entry => sameKey(entry, key(edge)));
    demand(!ruling, ruling ? `This link was already ${ruling.ruling} by an investigation; the ruling stands while its evidence is unchanged` : '', 409);
    demand(!standing.asks.some(ask => isOpen(ask) && sameKey(ask, key(edge))), 'This link already has an open investigation', 409);
    chosen.push(edge);
  } else chosen.push(...investigable(document!, standing.rulings, standing.asks).slice(0, maxAsksPerPass));
  const host = activeInvestigatorHost(services, input.host);
  const name = (component: string) => document!.components.find(entry => entry.id === component)?.name ?? component;
  const asks: AskView[] = [];
  for (const edge of chosen) {
    const row = (await services.engine.store.pool.query(
      `INSERT INTO architecture_asks (id, repository, revision, from_id, to_id, from_name, to_name, kind, table_name, fingerprint, evidence, question, host, state, by_principal)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, 'pending', $14) RETURNING ${askColumns}`,
      [randomUUID(), repository, document!.revision, edge.from, edge.to, name(edge.from), name(edge.to), edge.kind, edge.table ?? null, evidenceFingerprint(edge.evidence),
        JSON.stringify(edge.evidence), investigationQuestion(document!, edge), host, actor.id],
    )).rows[0] as AskRow;
    asks.push(askView(row));
  }
  const after = await readRulings(services, repository);
  return { asks, view: applyRulings(document!, after.rulings, after.asks) };
}

/** The asks waiting for `host`, oldest first, marked running under `executor`: what the host pump takes beside its in-memory jobs. */
export async function takeOpenAsks(services: Services, host: string, executor: string): Promise<AskView[]> {
  const { rows } = await services.engine.store.pool.query(
    `UPDATE architecture_asks SET state = 'running', executor = $2, host = COALESCE(host, $1)
     WHERE id IN (SELECT id FROM architecture_asks WHERE state = 'pending' AND (host IS NULL OR host = $1) ORDER BY created_at, id)
     RETURNING ${askColumns}`, [host, executor]);
  return rows.map(askView);
}

/** A restarted host coordinator's running asks go back to waiting: the next take runs them again. */
export async function releaseRunningAsks(services: Services, executor: string) {
  await services.engine.store.pool.query(`UPDATE architecture_asks SET state = 'pending', executor = NULL WHERE state = 'running' AND executor = $1`, [executor]);
}

/** The host pump's answer for one ask: the note is kept, and a verdict becomes the ruling on the edge's fingerprint. */
export async function settleAsk(services: Services, actor: Principal, askId: string, note: InvestigatorNote) {
  const verdict = verdictOf(note);
  return services.engine.store.transaction(async (db, now) => {
    const settled = (await db.query(
      `UPDATE architecture_asks SET state = $3, note = $2::jsonb, ruling = $4, finished_at = $5
       WHERE id = $1 AND state = 'running' AND executor = $6 RETURNING ${askColumns}`,
      [askId, JSON.stringify(note), 'failure' in note ? 'failed' : 'answered', verdict, now, actor.id],
    )).rows[0] as AskRow | undefined;
    demand(settled, 'No investigator ask assigned to this coordinator', 409);
    if (verdict && 'summary' in note) {
      await db.query(
        `INSERT INTO architecture_rulings (repository, from_id, to_id, kind, fingerprint, ruling, reason, ask_id, by_principal, at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (repository, from_id, to_id, kind, fingerprint) DO UPDATE SET ruling = EXCLUDED.ruling, reason = EXCLUDED.reason, ask_id = EXCLUDED.ask_id, by_principal = EXCLUDED.by_principal, at = EXCLUDED.at`,
        [settled.repository, settled.from_id, settled.to_id, settled.kind, settled.fingerprint, verdict, note.summary, settled.id, actor.id, now],
      );
    }
    return askView(settled);
  }, { coordinationLock: false });
}
