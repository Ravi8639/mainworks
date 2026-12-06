import { createHash } from 'node:crypto';
import type { ArchitectureDocument, Edge, Evidence } from './extract.js';
import type { InvestigatorNote } from '../investigator.js';

/**
 * GY-4980: rulings on the inferred links of an architecture map. An inferred edge (templated path,
 * env-var host, table queue) gets one read-only investigator ask with a fixed question; the verdict
 * is a ruling keyed by (repository, from, to, kind, evidence fingerprint) that stands while the
 * fingerprint holds, so a later revision with the same evidence keeps it and one with a new producer
 * or consumer file lapses it. This file is the pure part: the fingerprint, the question, the verdict
 * and the view a panel reads. The rows live in src/store/tables/architecture.ts and the routes in
 * src/server/architecture-rulings.ts.
 */

/** One investigator ask on an inferred link, as the panel and /api/investigator-asks show it. */
export interface AskView {
  id: string;
  repository: string;
  /** The revision whose exported tree the investigator reads. */
  revision: string;
  from: string;
  to: string;
  from_name: string;
  to_name: string;
  kind: string;
  table: string | null;
  fingerprint: string;
  evidence: Evidence[];
  question: string;
  state: 'pending' | 'running' | 'answered' | 'failed';
  host: string | null;
  /** The principal that filed the ask; the investigator runs under the host coordinator's. */
  by: string;
  note: InvestigatorNote | null;
  ruling: Ruling['ruling'] | null;
  created_at: string;
  finished_at: string | null;
}

export type Ruling = {
  repository: string;
  from: string;
  to: string;
  from_name: string;
  to_name: string;
  kind: string;
  table: string | null;
  fingerprint: string;
  ruling: 'confirmed' | 'denied';
  /** The investigator's summary, which starts with the verdict. */
  reason: string;
  /** The host coordinator that returned the verdict. */
  by: string;
  at: string;
  ask: AskView;
};

export interface RuledEdge extends Omit<Edge, 'confidence'> {
  confidence: Edge['confidence'] | 'confirmed';
  /** The standing ruling on a confirmed edge. */
  ruling?: Ruling;
  /** The open ask on an edge that is still inferred. */
  ask?: AskView;
}

/** The document as the panel shows it: confirmed edges turned confirmed with their ruling, denied edges under ruled_out. */
export interface ArchitectureView extends Omit<ArchitectureDocument, 'edges'> {
  edges: RuledEdge[];
  ruled_out: (Edge & { ruling: Ruling })[];
}

/** The evidence's identity across revisions: the files and the statements in them, not their line numbers. */
export const evidenceFingerprint = (evidence: readonly Evidence[]) =>
  createHash('sha256').update([...new Set(evidence.map(entry => `${entry.path}\n${entry.text}`))].sort().join('\n')).digest('hex');

const sameKey = (left: { from: string; to: string; kind: string; fingerprint: string }, right: { from: string; to: string; kind: string; fingerprint: string }) =>
  left.from === right.from && left.to === right.to && left.kind === right.kind && left.fingerprint === right.fingerprint;
export const isOpen = (ask: Pick<AskView, 'state'>) => ask.state === 'pending' || ask.state === 'running';

/** The fixed question of an inferred link: both components and the evidence, and the verdict to start the answer with. */
export function investigationQuestion(document: ArchitectureDocument, edge: Edge): string {
  const name = (id: string) => document.components.find(entry => entry.id === id)?.name ?? id;
  const from = name(edge.from), to = name(edge.to);
  const evidence = edge.evidence.map(entry => `${entry.path}:${entry.line} ${entry.text.replace(/;+$/, '')}`).join('; ');
  return `Static extraction inferred that ${from} links to ${to}${edge.table ? ` through the ${edge.table} table` : ''} as ${edge.kind}, and cannot see through it. `
    + `Evidence: ${evidence}. Read this revision and decide whether ${from} really depends on ${to} this way at runtime. `
    + 'Start your summary with CONFIRMED or DENIED, then give the reason in at most four sentences.';
}

/** The verdict an investigator's note carries: the first word of its summary, or null for a failure or an answer without one. */
export function verdictOf(note: InvestigatorNote): Ruling['ruling'] | null {
  if ('failure' in note) return null;
  return /^\s*denied\b/i.test(note.summary) ? 'denied' : /^\s*confirmed\b/i.test(note.summary) ? 'confirmed' : null;
}

/** The inferred edges a pass may file an ask for: no standing ruling on their fingerprint, no open ask, and not already asked at this revision, in document order. */
export function investigable(document: ArchitectureDocument, rulings: readonly Ruling[], asks: readonly AskView[]): Edge[] {
  const key = (edge: Edge) => ({ from: edge.from, to: edge.to, kind: edge.kind, fingerprint: evidenceFingerprint(edge.evidence) });
  return document.edges.filter(edge => edge.confidence === 'inferred')
    .filter(edge => !rulings.some(ruling => sameKey(ruling, key(edge))))
    .filter(edge => !asks.some(ask => (isOpen(ask) || ask.revision === document.revision) && sameKey(ask, key(edge))));
}

/** The document with its rulings applied: a confirmed edge turns confirmed with its ask linked, a denied one leaves the edges for ruled out. */
export function applyRulings(document: ArchitectureDocument, rulings: readonly Ruling[], asks: readonly AskView[]): ArchitectureView {
  const ruled_out: ArchitectureView['ruled_out'] = [];
  const edges = document.edges.flatMap((edge): RuledEdge[] => {
    const key = { from: edge.from, to: edge.to, kind: edge.kind, fingerprint: evidenceFingerprint(edge.evidence) };
    const ruling = edge.confidence === 'inferred' ? rulings.find(entry => sameKey(entry, key)) : undefined;
    if (ruling?.ruling === 'denied') { ruled_out.push({ ...edge, ruling }); return []; }
    if (ruling?.ruling === 'confirmed') return [{ ...edge, confidence: 'confirmed', ruling }];
    const ask = edge.confidence === 'inferred' ? asks.find(entry => isOpen(entry) && sameKey(entry, key)) : undefined;
    return [ask ? { ...edge, ask } : { ...edge }];
  });
  return { ...document, edges, ruled_out };
}
