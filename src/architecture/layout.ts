import type { ArchitectureDocument, Component, Edge } from './extract.js';

/**
 * Stable architecture layout engine (GY-4977): a pure function from (document, stored anchors) to
 * placements, districts, vacant lots, size-class panel data and seed-only decorative landmarks.
 */
export const DISTRICT_SPACING = 900;
export const SLOT_SPACING = 90;
export const MIN_DISTRICT_SLOTS = 8;
export const LOT_TTL_REVISIONS = 10;

export type CampusStyle = 'workshop' | 'courtyard' | 'campus' | 'districts';
export const CAMPUS_STYLE_THRESHOLDS = [
  { style: 'workshop' as const, min_components: 0, max_components: 3, label: 'Workshop' },
  { style: 'courtyard' as const, min_components: 4, max_components: 7, label: 'Courtyard' },
  { style: 'campus' as const, min_components: 8, max_components: 14, label: 'Campus' },
  { style: 'districts' as const, min_components: 15, max_components: null, label: 'Districts' },
] as const;

export type SizeClass = 'shed' | 'house' | 'hall' | 'tower';
export const SIZE_CLASS_THRESHOLDS = [
  { size_class: 'shed' as const, min_modules: 0, max_modules: 2, footprint: { width: 44, height: 44 }, label: 'Shed' },
  { size_class: 'house' as const, min_modules: 3, max_modules: 7, footprint: { width: 58, height: 58 }, label: 'House' },
  { size_class: 'hall' as const, min_modules: 8, max_modules: 19, footprint: { width: 72, height: 72 }, label: 'Hall' },
  { size_class: 'tower' as const, min_modules: 20, max_modules: null, footprint: { width: 84, height: 84 }, label: 'Tower' },
] as const;

export interface DistrictAnchor {
  id: string;
  index: number;
  first_seen_step: number;
}

export interface ComponentAnchor {
  id: string;
  name: string;
  district: string;
  slot: number;
  x: number;
  y: number;
  first_seen_step: number;
}

export interface LotAnchor {
  id: string;
  former_name: string;
  district: string;
  slot: number;
  x: number;
  y: number;
  retired_at_step: number;
  merged_into_id: string | null;
  merged_into_name: string | null;
}

export interface ArchitectureAnchors {
  schema: 'mainworks.architecture.anchors/1';
  seed: string;
  revision: string;
  step: number;
  districts: DistrictAnchor[];
  components: Record<string, ComponentAnchor>;
  lots: Record<string, LotAnchor>;
}

export interface DistrictPlacement {
  id: string;
  label: string;
  index: number;
  x: number;
  y: number;
  occupied_slots: number;
  reserved_slots: number;
  total_slots: number;
}

export interface ComponentPlacement {
  id: string;
  name: string;
  kind: Component['kind'];
  district: string;
  slot: number;
  x: number;
  y: number;
  size_class: SizeClass;
  footprint: { width: number; height: number };
}

export interface BuildingPanel {
  id: string;
  name: string;
  kind: Component['kind'];
  district: string;
  size_class: SizeClass;
  size_class_label: string;
  counts: Component['size'];
  size_summary: string;
  responsibility: Component['responsibility'];
}

export interface LotPlacement extends LotAnchor {
  revisions_as_lot: number;
  remaining_revisions: number;
  label: string;
}

export interface DecorativePath {
  kind: 'road' | 'rail' | 'river';
  decorative: true;
  points: { x: number; y: number }[];
}

export interface LegendEntry {
  kind: 'road' | 'rail' | 'river' | 'edge-import' | 'edge-call' | 'edge-dependency' | 'lot';
  label: string;
  decorative: boolean;
  description: string;
}

export interface ArchitectureLayout {
  schema: 'mainworks.architecture.layout/1';
  revision: string;
  seed: string;
  step: number;
  tidied: boolean;
  campus: {
    style: CampusStyle;
    internal_components: number;
    external_components: number;
    total_components: number;
    threshold: { style: CampusStyle; min_components: number; max_components: number | null; label: string };
    reason: string;
  };
  districts: DistrictPlacement[];
  placements: ComponentPlacement[];
  panels: BuildingPanel[];
  lots: LotPlacement[];
  decorations: {
    roads: DecorativePath[];
    rail: DecorativePath;
    river: DecorativePath;
  };
  decorations_note: string;
  legend: LegendEntry[];
  anchors: ArchitectureAnchors;
}

export interface LayoutOptions {
  seed?: string;
  tidy?: boolean;
}

/** Integer square spiral: 0 -> (0,0), 1 -> (1,0), 2 -> (1,1), 3 -> (0,1), ... */
export function spiralCoord(index: number): { gx: number; gy: number } {
  if (index <= 0) return { gx: 0, gy: 0 };
  const ring = Math.ceil((Math.sqrt(index + 1) - 1) / 2);
  const side = ring * 2;
  const start = (side - 1) * (side - 1);
  const offset = index - start;
  if (offset < side) return { gx: ring, gy: -ring + 1 + offset };
  if (offset < side * 2) return { gx: ring - 1 - (offset - side), gy: ring };
  if (offset < side * 3) return { gx: -ring, gy: ring - 1 - (offset - side * 2) };
  return { gx: -ring + 1 + (offset - side * 3), gy: -ring };
}

export function districtCenter(index: number): { x: number; y: number } {
  const { gx, gy } = spiralCoord(index);
  return { x: gx * DISTRICT_SPACING, y: gy * DISTRICT_SPACING };
}

export function slotPosition(cx: number, cy: number, slot: number): { x: number; y: number } {
  const { gx, gy } = spiralCoord(slot);
  return { x: cx + gx * SLOT_SPACING, y: cy + gy * SLOT_SPACING };
}

function hashSeed(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The district a component stands in: `external` for a third-party package, else its first path's top-level directory (`root` for root modules and root-level deploy files). The knowledge base stamps it on every component. */
export function districtOf(component: Pick<Component, 'kind' | 'paths'>): string {
  if (component.kind === 'external') return 'external';
  const firstPath = component.paths[0];
  if (!firstPath || firstPath === '.') return 'root';
  const slash = firstPath.indexOf('/');
  if (slash >= 0) return firstPath.slice(0, slash) || 'root';
  if (component.kind === 'service' || component.kind === 'job' || component.kind === 'storage') return 'root';
  return firstPath;
}

function campusThresholdFor(internalCount: number) {
  return CAMPUS_STYLE_THRESHOLDS.find(
    t => internalCount >= t.min_components && (t.max_components === null || internalCount <= t.max_components),
  ) ?? CAMPUS_STYLE_THRESHOLDS[CAMPUS_STYLE_THRESHOLDS.length - 1]!;
}

function sizeClassFor(modules: number) {
  return SIZE_CLASS_THRESHOLDS.find(
    t => modules >= t.min_modules && (t.max_modules === null || modules <= t.max_modules),
  ) ?? SIZE_CLASS_THRESHOLDS[SIZE_CLASS_THRESHOLDS.length - 1]!;
}

function formatRange(min: number, max: number | null, unit: string): string {
  return max === null ? `${min}+ ${unit}` : `${min}–${max} ${unit}`;
}

/** Decorative roads, rail and river generated purely from the repository seed, never from edges. */
function generateDecorations(seed: string): ArchitectureLayout['decorations'] {
  const next = mulberry32(hashSeed(`decorations:${seed}`));
  const span = 2400;
  const round = (n: number) => Math.round(n * 10) / 10;

  // River: gently curving waterway across the campus.
  const riverAngle = (next() - 0.5) * Math.PI * 0.7;
  const riverOffset = (next() - 0.5) * 900;
  const riverAmp = 140 + next() * 160;
  const riverPhase = next() * Math.PI * 2;
  const cosR = Math.cos(riverAngle), sinR = Math.sin(riverAngle);
  const riverPoints = Array.from({ length: 13 }, (_, i) => {
    const t = -span + (2 * span * i) / 12;
    const bend = Math.sin((t / span) * Math.PI * 2 + riverPhase) * riverAmp + riverOffset;
    return { x: round(t * cosR - bend * sinR), y: round(t * sinR + bend * cosR) };
  });

  // Rail: clean corridor line across the campus at an independent seeded angle.
  const railAngle = riverAngle + Math.PI * (0.28 + next() * 0.44);
  const railOffset = (next() - 0.5) * 1100;
  const cosL = Math.cos(railAngle), sinL = Math.sin(railAngle);
  const railPoints = [-span, 0, span].map(t => ({
    x: round(t * cosL - railOffset * sinL),
    y: round(t * sinL + railOffset * cosL),
  }));

  // Roads: two orthogonal-ish arterial avenues with seeded offsets.
  const roadOffsetA = Math.round((next() - 0.5) * 4) * DISTRICT_SPACING + DISTRICT_SPACING / 2;
  const roadOffsetB = Math.round((next() - 0.5) * 4) * DISTRICT_SPACING - DISTRICT_SPACING / 2;
  const roads: DecorativePath[] = [
    { kind: 'road', decorative: true, points: [{ x: -span, y: roadOffsetA }, { x: span, y: roadOffsetA }] },
    { kind: 'road', decorative: true, points: [{ x: roadOffsetB, y: -span }, { x: roadOffsetB, y: span }] },
  ];

  return {
    roads,
    rail: { kind: 'rail', decorative: true, points: railPoints },
    river: { kind: 'river', decorative: true, points: riverPoints },
  };
}

const DECORATIONS_NOTE = 'Roads, rail and river are decorative landmarks generated from the repository seed, never from dependency edges.';

const LEGEND: LegendEntry[] = [
  { kind: 'road', label: 'Roads', decorative: true, description: 'Decorative landscape roads generated from the repository seed, never from dependency edges.' },
  { kind: 'rail', label: 'Rail', decorative: true, description: 'Decorative rail corridor generated from the repository seed, never from dependency edges.' },
  { kind: 'river', label: 'River', decorative: true, description: 'Decorative river generated from the repository seed, never from dependency edges.' },
  { kind: 'edge-import', label: 'Import', decorative: false, description: 'Observed module import link with file:line evidence.' },
  { kind: 'edge-call', label: 'HTTP call', decorative: false, description: 'Observed or inferred HTTP call link to a served route.' },
  { kind: 'edge-dependency', label: 'Workspace dependency', decorative: false, description: 'Declared workspace package dependency.' },
  { kind: 'lot', label: 'Vacant lot', decorative: false, description: `Former component kept as a vacant lot for ${LOT_TTL_REVISIONS} revisions after removal or merge.` },
];

/** What the layout reads of a revision: its components (in the districts the knowledge base gives them), its links and what a merge retired. A document or the knowledge base both fit. */
export type LayoutDocument = Pick<ArchitectureDocument, 'revision' | 'components' | 'retired'> & { edges: readonly Pick<Edge, 'from' | 'to' | 'evidence'>[] };

export function layoutArchitecture(
  document: LayoutDocument,
  previousAnchors?: ArchitectureAnchors | null,
  options: LayoutOptions = {},
): ArchitectureLayout {
  const seed = options.seed ?? previousAnchors?.seed ?? 'default';
  const tidy = Boolean(options.tidy);
  const sameRevision = Boolean(previousAnchors && previousAnchors.revision === document.revision && !tidy);
  const step = !previousAnchors ? 1 : sameRevision ? previousAnchors.step : previousAnchors.step + 1;

  const byId = new Map(document.components.map(c => [c.id, c]));
  const retiredById = new Map(document.retired.map(r => [r.id, r]));

  // 1. Districts on a fixed spiral by first appearance.
  const districts: DistrictAnchor[] = [];
  const districtMap = new Map<string, DistrictAnchor>();
  const addDistrict = (id: string, firstSeenStep: number) => {
    if (districtMap.has(id)) return;
    const entry: DistrictAnchor = { id, index: districts.length, first_seen_step: firstSeenStep };
    districts.push(entry);
    districtMap.set(id, entry);
  };

  if (tidy) {
    const activeDistricts = new Set(document.components.map(districtOf));
    for (const prev of previousAnchors?.districts ?? []) {
      if (activeDistricts.has(prev.id)) addDistrict(prev.id, prev.first_seen_step);
    }
  } else {
    for (const prev of previousAnchors?.districts ?? []) addDistrict(prev.id, prev.first_seen_step);
  }
  const newDistrictIds = [...new Set(document.components.map(districtOf))].filter(id => !districtMap.has(id)).sort();
  for (const id of newDistrictIds) addDistrict(id, step);

  // 2. Carry over fixed anchors and 10-revision vacant lots (unless tidy was requested).
  const fixed = new Map<string, ComponentAnchor>();
  const nextLots: Record<string, LotAnchor> = {};

  if (!tidy && previousAnchors) {
    for (const lot of Object.values(previousAnchors.lots)) {
      const returned = byId.get(lot.id);
      if (returned) {
        addDistrict(lot.district, step);
        fixed.set(lot.id, {
          id: lot.id,
          name: returned.name,
          district: lot.district,
          slot: lot.slot,
          x: lot.x,
          y: lot.y,
          first_seen_step: step,
        });
        continue;
      }
      if (step - lot.retired_at_step < LOT_TTL_REVISIONS) {
        const mergedName = lot.merged_into_id ? (byId.get(lot.merged_into_id)?.name ?? lot.merged_into_name) : null;
        nextLots[lot.id] = { ...lot, merged_into_name: mergedName };
      }
    }
    for (const prev of Object.values(previousAnchors.components)) {
      const current = byId.get(prev.id);
      if (current) {
        addDistrict(prev.district, prev.first_seen_step);
        fixed.set(prev.id, { ...prev, name: current.name });
      } else {
        const retired = retiredById.get(prev.id);
        const mergedIntoId = retired?.merged_into ?? null;
        const mergedIntoName = mergedIntoId
          ? (byId.get(mergedIntoId)?.name ?? previousAnchors.components[mergedIntoId]?.name ?? null)
          : null;
        nextLots[prev.id] = {
          id: prev.id,
          former_name: prev.name,
          district: prev.district,
          slot: prev.slot,
          x: prev.x,
          y: prev.y,
          retired_at_step: step,
          merged_into_id: mergedIntoId,
          merged_into_name: mergedIntoName,
        };
      }
    }
  }

  // 3. Build symmetric edge weights between components.
  const weights = new Map<string, Map<string, number>>();
  const addWeight = (a: string, b: string, w: number) => {
    let inner = weights.get(a);
    if (!inner) weights.set(a, inner = new Map());
    inner.set(b, (inner.get(b) ?? 0) + w);
  };
  for (const edge of document.edges) {
    if (edge.from === edge.to || !byId.has(edge.from) || !byId.has(edge.to)) continue;
    const w = Math.max(1, edge.evidence.length);
    addWeight(edge.from, edge.to, w);
    addWeight(edge.to, edge.from, w);
  }

  // 4. Seeded force layout for new components with existing neighbours fixed.
  const newComponents = document.components.filter(c => !fixed.has(c.id)).sort((a, b) => a.id.localeCompare(b.id));
  const simPos = new Map<string, { x: number; y: number }>();
  for (const [id, anchor] of fixed) simPos.set(id, { x: anchor.x, y: anchor.y });

  for (const comp of newComponents) {
    const center = districtCenter(districtMap.get(districtOf(comp))!.index);
    const r = mulberry32(hashSeed(`${seed}:${comp.id}`));
    simPos.set(comp.id, {
      x: center.x + (r() - 0.5) * SLOT_SPACING,
      y: center.y + (r() - 0.5) * SLOT_SPACING,
    });
  }

  if (newComponents.length > 0) {
    const allIds = [...simPos.keys()];
    for (let iter = 0; iter < 40; iter++) {
      const cool = 1 - iter / 40;
      const forces = new Map<string, { fx: number; fy: number }>();
      for (const comp of newComponents) forces.set(comp.id, { fx: 0, fy: 0 });

      for (const comp of newComponents) {
        const p = simPos.get(comp.id)!;
        const f = forces.get(comp.id)!;
        const center = districtCenter(districtMap.get(districtOf(comp))!.index);
        // Gentle attraction toward own district center.
        f.fx += (center.x - p.x) * 0.08;
        f.fy += (center.y - p.y) * 0.08;

        // Attraction to connected neighbours.
        const neighbours = weights.get(comp.id);
        if (neighbours) {
          for (const [nId, w] of neighbours) {
            const np = simPos.get(nId);
            if (!np) continue;
            const k = 0.06 * Math.log2(1 + w);
            f.fx += (np.x - p.x) * k;
            f.fy += (np.y - p.y) * k;
          }
        }

        // Short-range repulsion from nearby components.
        for (const otherId of allIds) {
          if (otherId === comp.id) continue;
          const op = simPos.get(otherId)!;
          const dx = p.x - op.x;
          const dy = p.y - op.y;
          const distSq = dx * dx + dy * dy;
          const maxDist = SLOT_SPACING * 2.5;
          if (distSq < maxDist * maxDist) {
            const dist = Math.max(1, Math.sqrt(distSq));
            const push = ((maxDist - dist) / maxDist) * SLOT_SPACING * 0.35;
            f.fx += (dx / dist) * push;
            f.fy += (dy / dist) * push;
          }
        }
      }

      for (const comp of newComponents) {
        const p = simPos.get(comp.id)!;
        const f = forces.get(comp.id)!;
        const mag = Math.hypot(f.fx, f.fy);
        const maxStep = SLOT_SPACING * 0.5 * cool;
        if (mag > 0) {
          const scale = Math.min(mag, maxStep) / mag;
          p.x += f.fx * scale;
          p.y += f.fy * scale;
        }
      }
    }
  }

  // 5. Assign each new component to a free slot in its district, nearest its strongest neighbour.
  const occupiedSlots = new Map<string, Set<number>>();
  const occupy = (districtId: string, slot: number) => {
    let set = occupiedSlots.get(districtId);
    if (!set) occupiedSlots.set(districtId, set = new Set());
    set.add(slot);
  };
  for (const anchor of fixed.values()) occupy(anchor.district, anchor.slot);
  for (const lot of Object.values(nextLots)) occupy(lot.district, lot.slot);

  const strongestNeighbour = (id: string, pool: Map<string, ComponentAnchor>) => {
    const neighbours = weights.get(id);
    if (!neighbours) return null;
    let best: { anchor: ComponentAnchor; weight: number } | null = null;
    for (const [nId, weight] of neighbours) {
      const anchor = pool.get(nId);
      if (!anchor) continue;
      if (!best || weight > best.weight || (weight === best.weight && nId < best.anchor.id)) {
        best = { anchor, weight };
      }
    }
    return best;
  };

  // Place components with strongest fixed neighbours first so they claim their nearest free slot.
  const orderedNew = [...newComponents].sort((a, b) => {
    const wa = strongestNeighbour(a.id, fixed)?.weight ?? 0;
    const wb = strongestNeighbour(b.id, fixed)?.weight ?? 0;
    return wb - wa || a.id.localeCompare(b.id);
  });

  const activeCountByDistrict = new Map<string, number>();
  for (const comp of document.components) {
    const d = districtOf(comp);
    activeCountByDistrict.set(d, (activeCountByDistrict.get(d) ?? 0) + 1);
  }

  const anchorsMap = new Map<string, ComponentAnchor>(fixed);
  for (const comp of orderedNew) {
    const districtId = districtOf(comp);
    const district = districtMap.get(districtId)!;
    const center = districtCenter(district.index);
    const used = occupiedSlots.get(districtId) ?? new Set<number>();
    const maxUsed = used.size ? Math.max(...used) : -1;
    const capacity = tidy
      ? (activeCountByDistrict.get(districtId) ?? 1)
      : Math.max(MIN_DISTRICT_SLOTS, (used.size + 1) * 2, maxUsed + 2);
    const forceTarget = simPos.get(comp.id)!;
    const neighbour = strongestNeighbour(comp.id, fixed) ?? strongestNeighbour(comp.id, anchorsMap);

    let bestSlot = 0;
    let bestPrimary = Infinity;
    let bestSecondary = Infinity;
    for (let s = 0; s < capacity; s++) {
      if (used.has(s)) continue;
      const pos = slotPosition(center.x, center.y, s);
      const primary = neighbour
        ? Math.hypot(pos.x - neighbour.anchor.x, pos.y - neighbour.anchor.y)
        : Math.hypot(pos.x - forceTarget.x, pos.y - forceTarget.y);
      const secondary = Math.hypot(pos.x - forceTarget.x, pos.y - forceTarget.y);
      if (
        primary < bestPrimary - 1e-6 ||
        (Math.abs(primary - bestPrimary) <= 1e-6 && secondary < bestSecondary - 1e-6)
      ) {
        bestSlot = s;
        bestPrimary = primary;
        bestSecondary = secondary;
      }
    }
    const pos = slotPosition(center.x, center.y, bestSlot);
    occupy(districtId, bestSlot);
    anchorsMap.set(comp.id, {
      id: comp.id,
      name: comp.name,
      district: districtId,
      slot: bestSlot,
      x: pos.x,
      y: pos.y,
      first_seen_step: step,
    });
  }

  // 6. Assemble output placements, panels, lots, districts, campus style, decorations & persisted anchors.
  const sortedComponents = [...document.components].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const placements: ComponentPlacement[] = [];
  const panels: BuildingPanel[] = [];

  for (const comp of sortedComponents) {
    const anchor = anchorsMap.get(comp.id)!;
    const sizeInfo = sizeClassFor(comp.size.modules);
    placements.push({
      id: comp.id,
      name: comp.name,
      kind: comp.kind,
      district: anchor.district,
      slot: anchor.slot,
      x: anchor.x,
      y: anchor.y,
      size_class: sizeInfo.size_class,
      footprint: { ...sizeInfo.footprint },
    });
    const modWord = comp.size.modules === 1 ? 'module' : 'modules';
    const lineWord = comp.size.lines === 1 ? 'line' : 'lines';
    const range = formatRange(sizeInfo.min_modules, sizeInfo.max_modules, 'modules');
    const detail = comp.kind === 'external'
      ? `${comp.size.modules} ${modWord}, external package (${range})`
      : `${comp.size.modules} ${modWord}, ${comp.size.lines} ${lineWord} (${range})`;
    panels.push({
      id: comp.id,
      name: comp.name,
      kind: comp.kind,
      district: anchor.district,
      size_class: sizeInfo.size_class,
      size_class_label: sizeInfo.label,
      counts: { ...comp.size },
      size_summary: `${sizeInfo.label} — ${detail}`,
      responsibility: { ...comp.responsibility },
    });
  }

  const lots: LotPlacement[] = Object.values(nextLots)
    .sort((a, b) => a.former_name.localeCompare(b.former_name) || a.id.localeCompare(b.id))
    .map(lot => {
      const revisionsAsLot = step - lot.retired_at_step + 1;
      const remaining = Math.max(0, LOT_TTL_REVISIONS - (step - lot.retired_at_step));
      const label = lot.merged_into_name
        ? `${lot.former_name} (merged into ${lot.merged_into_name})`
        : `${lot.former_name} (removed)`;
      return { ...lot, revisions_as_lot: revisionsAsLot, remaining_revisions: remaining, label };
    });

  const districtPlacements: DistrictPlacement[] = districts.map(d => {
    const center = districtCenter(d.index);
    const used = occupiedSlots.get(d.id) ?? new Set<number>();
    const occupied = used.size;
    const maxSlot = occupied ? Math.max(...used) : -1;
    const total = Math.max(MIN_DISTRICT_SLOTS, occupied * 2, maxSlot + 1);
    const reserved = total - occupied;
    return {
      id: d.id,
      label: d.id === 'external' ? 'External' : d.id === 'root' ? 'Root' : d.id,
      index: d.index,
      x: center.x,
      y: center.y,
      occupied_slots: occupied,
      reserved_slots: reserved,
      total_slots: total,
    };
  });

  const internalCount = document.components.filter(c => c.kind !== 'external').length;
  const externalCount = document.components.length - internalCount;
  const threshold = campusThresholdFor(internalCount);
  const thresholdRange = formatRange(threshold.min_components, threshold.max_components, 'internal components');

  const persistedComponents: Record<string, ComponentAnchor> = {};
  for (const id of [...anchorsMap.keys()].sort()) persistedComponents[id] = anchorsMap.get(id)!;
  const persistedLots: Record<string, LotAnchor> = {};
  for (const id of Object.keys(nextLots).sort()) persistedLots[id] = nextLots[id]!;

  return {
    schema: 'mainworks.architecture.layout/1',
    revision: document.revision,
    seed,
    step,
    tidied: tidy,
    campus: {
      style: threshold.style,
      internal_components: internalCount,
      external_components: externalCount,
      total_components: document.components.length,
      threshold: { ...threshold },
      reason: `${internalCount} internal ${internalCount === 1 ? 'component' : 'components'} (${thresholdRange}: ${threshold.label})`,
    },
    districts: districtPlacements,
    placements,
    panels,
    lots,
    decorations: generateDecorations(seed),
    decorations_note: DECORATIONS_NOTE,
    legend: LEGEND,
    anchors: {
      schema: 'mainworks.architecture.anchors/1',
      seed,
      revision: document.revision,
      step,
      districts,
      components: persistedComponents,
      lots: persistedLots,
    },
  };
}
