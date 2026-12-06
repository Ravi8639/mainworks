import type { ArchitectureDocument, Component, Edge } from './extract.js';
import { evidenceFingerprint, isOpen, sameKey, type AskView, type Ruling } from './rulings.js';

/**
 * GY-5109: the knowledge base at one revision — the one read the Map and the agents share. It is the
 * revision's architecture document (its components and their links with file:line evidence) with the
 * rulings on its inferred links applied, each component carrying its district and its purpose.
 * Nothing is stored here: `knowledgeAt` joins what the control plane already holds.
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
  /** The district the building stands in: its top-level directory, `root`, or `external` for a third-party package. */
  district: string;
  /** What the building does, in one line: the document's responsibility, until a brief describes it. */
  purpose: string;
}

export interface Knowledge extends Omit<ArchitectureDocument, 'schema' | 'components' | 'edges'> {
  schema: 'mainworks.knowledge/1';
  components: KnowledgeComponent[];
  edges: RuledEdge[];
  /** The inferred links an investigation denied, each with the ruling that denied it. */
  ruled_out: (Edge & { ruling: Ruling })[];
}

/** The district a component stands in: `external` for a third-party package, else its first path's top-level directory (`root` for root modules). */
export function districtOf(component: Pick<Component, 'kind' | 'paths'>): string {
  if (component.kind === 'external') return 'external';
  const firstPath = component.paths[0];
  if (!firstPath || firstPath === '.') return 'root';
  return firstPath.split('/')[0] || 'root';
}

/** The knowledge base of a revision: the document's components in their districts, and its links with the standing rulings applied. */
export function knowledgeAt(document: ArchitectureDocument, rulings: readonly Ruling[], asks: readonly AskView[]): Knowledge {
  const ruled_out: Knowledge['ruled_out'] = [];
  const edges = document.edges.flatMap((edge): RuledEdge[] => {
    const key = { from: edge.from, to: edge.to, kind: edge.kind, fingerprint: evidenceFingerprint(edge.evidence) };
    const ruling = edge.confidence === 'inferred' ? rulings.find(entry => sameKey(entry, key)) : undefined;
    if (ruling?.ruling === 'denied') { ruled_out.push({ ...edge, ruling }); return []; }
    if (ruling?.ruling === 'confirmed') return [{ ...edge, confidence: 'confirmed', ruling }];
    const ask = edge.confidence === 'inferred' ? asks.find(entry => isOpen(entry) && sameKey(entry, key)) : undefined;
    return [ask ? { ...edge, ask } : { ...edge }];
  });
  return {
    ...document, schema: 'mainworks.knowledge/1', edges, ruled_out,
    components: document.components.map(component => ({ ...component, district: districtOf(component), purpose: component.responsibility.text })),
  };
}
