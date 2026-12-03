import type pg from 'pg';
import { detoasted } from './coordination-sql.js';
import type { Work } from '../model.js';
import { dashboardCounts } from '../model/dashboard-snapshot.js';
import { noRelease, type ReleaseView } from '../model/release.js';

/** Board fields; the whole observation, launch, trial and histories belong to the item read. */
export function dashboardWork(work: Work): Work {
  const { description, why, simplest, containedFailures, productReview, validation, observation, reviewLaunch, reviewLaunches, mergeLedger, evidence, pipeline, gates, autoDispatch, actionQueue, sessions, ...rest } = work;
  return { ...rest, summary: true,
    observation: observation && { source: observation.source, merged: observation.merged, mergedAt: observation.mergedAt, mergeSha: observation.mergeSha, at: observation.at },
    mergeLedger: mergeLedger && { key: mergeLedger.key, state: mergeLedger.state, head: mergeLedger.head, refusal: mergeLedger.refusal, intentAt: mergeLedger.intentAt, pushedAt: mergeLedger.pushedAt, trialStep: mergeLedger.trialStep, trial: mergeLedger.trial && { head: mergeLedger.trial.head } },
    evidence: (evidence ?? []).map(({ id, proof, result, sha, baseSha, policyRevision, trusted, at, producer, executed, skipped }) => ({ id, proof, result, sha, baseSha, policyRevision, trusted, at, producer, executed, skipped })),
    gates: (gates ?? []).map(({ name, passed, reasons }) => ({ name, passed, reasons })),
    pipeline: pipeline && { submittedAt: pipeline.submittedAt, resubmittedAt: pipeline.resubmittedAt, reworkRounds: pipeline.reworkRounds, attempts: pipeline.attempts.slice(-1).map(({ epoch, owner, claimedAt, endedAt, end }) => ({ epoch, owner, claimedAt, endedAt, end })) },
    autoDispatch: autoDispatch && { ...autoDispatch, history: [] },
    actionQueue: actionQueue && { actions: actionQueue.actions.map(({ history, ...row }) => ({ ...row, history: [] })), history: [] },
    sessions: sessions?.map(({ outcome, ...session }) => session),
  } as unknown as Work;
}

// Closed counts read the stored index summary, not observation/review/trial documents.
// Only submittedAt lives outside that index; it is selected in SQL, never sent as a whole document.
const fields = ['id', 'key', 'revision', 'type', 'priority', 'dependencies', 'exclusiveResources', 'workspaces', 'title', 'stage', 'goal', 'closure', 'delivery', 'releaseDeliveries', 'candidate', 'submission', 'lastAssignment', 'createdAt', 'updatedAt', 'stageEnteredAt', 'humanRequests', 'lastRework', 'policy', 'criteria', 'violations', 'ready', 'nextAction', 'humanRequest'];
const compactClosed = `jsonb_build_object(${fields.map(k => `'${k}', d->'${k}'`).join(',')}, 'summary', true, 'gates', '[]'::jsonb, 'evidence', '[]'::jsonb,
  'pipeline', jsonb_build_object('submittedAt', w.document->'pipeline'->'submittedAt', 'reworkRounds', w.document->'pipeline'->'reworkRounds'),
  'observation', jsonb_build_object('source', d->'observation'->'source', 'mergedAt', d->'observation'->'mergedAt', 'mergeSha', d->'observation'->'mergeSha'))`;

export async function dashboardSnapshot(pool: pg.Pool, options: { closed?: boolean; sessions?: boolean; after?: string | null; dayStart?: number; visible?: readonly string[]; release?: ReleaseView } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const visible = options.visible ?? null;
    const closed = (await client.query(`SELECT ${compactClosed} || ${options.sessions ? `jsonb_build_object('sessions', (SELECT COALESCE(jsonb_agg(s), '[]'::jsonb) FROM jsonb_array_elements(COALESCE(w.document->'sessions', '[]'::jsonb)) s WHERE graphyard_timestamptz(COALESCE(s->>'endedAt', s->>'updatedAt', s->>'startedAt')) >= statement_timestamp() - interval '24 hours'))` : "'{}'::jsonb"} AS document FROM work_index i JOIN work_items w ON w.id = i.id
      CROSS JOIN LATERAL (SELECT ${detoasted('COALESCE(i.summary, w.document)')} AS d OFFSET 0) s
      WHERE i.stage = 'done' AND ($1::text[] IS NULL OR i.id::text = ANY($1) OR i.key = ANY($1)) ORDER BY i.number`, [visible])).rows.map(r => r.document as Work);
    const open = options.closed ? [] : (await client.query(`SELECT w.document FROM work_index i JOIN work_items w ON w.id = i.id
      WHERE i.stage <> 'done' AND ($1::text[] IS NULL OR i.id::text = ANY($1) OR i.key = ANY($1)) ORDER BY i.number`, [visible])).rows.map(r => r.document as Work);
    const now = (await client.query('SELECT statement_timestamp() AS now')).rows[0].now as Date;
    const jobs = options.closed ? [] : (await client.query(`SELECT work_id, available_at, locked_until, error, deferred_reason, unobserved FROM jobs WHERE work_id = ANY($1::uuid[])`, [open.map(w => w.id)])).rows;
    await client.query('COMMIT');
    const after = options.after ? Date.parse(options.after) : Number.NaN;
    return { work: options.closed ? closed.filter(w => !Number.isFinite(after) || Date.parse(w.delivery?.mergedAt ?? w.closure?.at ?? w.updatedAt) >= after) : open.map(dashboardWork),
      counts: dashboardCounts([...open, ...closed], now.getTime(), options.dayStart ?? new Date(now).setUTCHours(0, 0, 0, 0), options.release ?? noRelease),
      now: now.toISOString(), jobs, cursor: now.toISOString(), view: options.closed ? 'closed' : 'dashboard' };
    // Each poll is an authoritative open set. An old/unknown since cursor safely resets it,
    // including removals when an item closes, without retaining a closed ledger in the browser.
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}
