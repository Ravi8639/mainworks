import type { ArchitectureDocument, Component, Edge } from './extract.js';
import { districtOf } from './layout.js';
import { evidenceFingerprint, isOpen, sameKey, type AskView, type Ruling } from './rulings.js';
import { staleBriefLabel, type BriefStatus, type ComponentBrief } from './briefs.js';

/**
 * GY-5109, GY-5111: the knowledge base at one revision — the one read the Map and the agents share.
 * It is the revision's architecture document (its components and their links with file:line evidence)
 * joined with investigator-written component briefs and rulings on inferred links. Nothing is stored
 * here: `knowledgeAt` joins what the control plane already holds. Server-side only (rulings hash
 * evidence with node:crypto): the dashboard imports this file's types alone.
 */

/** A link as the knowledge base states it: observed, inferred, or confirmed by a ruling. A link a ruling denied sits under `ruled_out`. */
export interface RuledEdge extends Omit<Edge, 'confidence'> {
  confidence: Edge['confidence'] | 'confirmed';
  /** The standing ruling on a confirmed link. */
  ruling?: Ruling;
  /** The open ask on a link that is still inferred. */
  ask?: AskView;
}

export interface KnowledgeComponent extends Component {
  /** The district the building stands in, as the layout groups it: its top-level directory, `root`, or `external` for a third-party package. */
  district: string;
  /** What the building does, in one line: the brief's purpose when present, else the document's responsibility. */
  purpose: string;
  /** Responsibilities from the investigator brief, when present. */
  responsibilities?: string[];
  /** Gotchas from the investigator brief, when present. */
  gotchas?: string[];
  /** Metadata for the attached investigator brief, including staleness when the component's fingerprint moved. */
  brief?: BriefStatus;
}

export interface Knowledge extends Omit<ArchitectureDocument, 'schema' | 'components' | 'edges'> {
  schema: 'mainworks.knowledge/1';
  components: KnowledgeComponent[];
  edges: RuledEdge[];
  /** The inferred links an investigation denied, each with the ruling that denied it. */
  ruled_out: (Edge & { ruling: Ruling })[];
}

function selectBrief(component: Component, briefs: readonly ComponentBrief[]): { brief: ComponentBrief; stale: boolean } | null {
  const exact = component.fingerprint
    ? briefs.find(entry => entry.component_id === component.id && entry.fingerprint === component.fingerprint)
    : undefined;
  if (exact) return { brief: exact, stale: false };
  const candidates = briefs
    .filter(entry => entry.component_id === component.id)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return candidates[0] ? { brief: candidates[0], stale: true } : null;
}

/** The knowledge base of a revision: the document's components in their districts with briefs attached, and its links with the standing rulings applied. */
export function knowledgeAt(
  document: ArchitectureDocument,
  rulings: readonly Ruling[],
  asks: readonly AskView[],
  briefs: readonly ComponentBrief[] = [],
  mergesBehind?: ReadonlyMap<string, number>,
): Knowledge {
  const ruled_out: Knowledge['ruled_out'] = [];
  const edges = document.edges.flatMap((edge): RuledEdge[] => {
    const key = { from: edge.from, to: edge.to, kind: edge.kind, fingerprint: evidenceFingerprint(edge.evidence) };
    const ruling = edge.confidence === 'inferred' ? rulings.find(entry => sameKey(entry, key)) : undefined;
    if (ruling?.ruling === 'denied') { ruled_out.push({ ...edge, ruling }); return []; }
    if (ruling?.ruling === 'confirmed') return [{ ...edge, confidence: 'confirmed', ruling }];
    const ask = edge.confidence === 'inferred' ? asks.find(entry => entry.subject !== 'component' && isOpen(entry) && sameKey(entry, key)) : undefined;
    return [ask ? { ...edge, ask } : { ...edge }];
  });
  return {
    ...document, schema: 'mainworks.knowledge/1', edges, ruled_out,
    components: document.components.map(component => {
      const base: KnowledgeComponent = {
        ...component,
        district: component.district ?? districtOf(component),
        keyFiles: component.keyFiles ?? [],
        fingerprint: component.fingerprint ?? '',
        recent: component.recent ?? [],
        purpose: component.responsibility.text,
      };
      const matched = selectBrief(component, briefs);
      if (!matched) return base;
      const { brief, stale } = matched;
      const behind = stale
        ? (brief.revision === document.revision ? 0 : (mergesBehind?.get(brief.revision) ?? null))
        : 0;
      return {
        ...base,
        name: brief.name,
        purpose: brief.purpose,
        responsibilities: brief.responsibilities,
        gotchas: brief.gotchas,
        brief: {
          revision: brief.revision,
          fingerprint: brief.fingerprint,
          stale,
          merges_behind: behind,
          label: stale ? staleBriefLabel(brief.revision, behind) : null,
          evidence: brief.evidence,
          at: brief.at,
        },
      };
    }),
  };
}
