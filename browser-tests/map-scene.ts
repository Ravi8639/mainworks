import { expect, type Locator, type Page } from '@playwright/test';

/**
 * GY-5117: what the Map's scene states in the DOM. The 3D view (Three.js, WebGL) and the 2D view
 * (SVG, no WebGL) draw the same town from the same knowledge base and answer the same attributes,
 * so a case reads either the same way.
 */

export interface SceneBuilding {
  id: string; name: string; district: string; shape: string; lines: number;
  width: number; depth: number; height: number; x: number; z: number; selected: boolean;
}
export interface SceneState {
  view: string | null; zoom: string | null; near: boolean; camera: number[];
  districts: { id: string | null; text: string }[];
  buildings: SceneBuilding[];
  blocks: { district: string | null; count: number; text: string }[];
  factory: { stations: Record<string, string | null | undefined> } | null;
  roads: { road: string | null; links: number; confidence: string | null }[];
}

const number = (node: Element, name: string) => Number(node.getAttribute(name));

/** Everything the scene states: its districts' signs, buildings with size and shape, overflow blocks, the factory's board and the roads. */
export const sceneState = (page: Page): Promise<SceneState> => page.locator('[data-map-canvas]').evaluate(canvas => ({
  view: canvas.getAttribute('data-view'), zoom: canvas.getAttribute('data-zoom'), near: canvas.getAttribute('data-near') === 'true',
  camera: (canvas.getAttribute('data-camera') ?? '').split(',').map(Number),
  districts: [...canvas.querySelectorAll('[data-district]')].map(node => ({ id: node.getAttribute('data-district'), text: (node.textContent ?? '').trim() })),
  buildings: [...canvas.querySelectorAll('[data-building]')].filter(node => node.getAttribute('data-factory') !== 'true').map(node => ({
    id: node.getAttribute('data-building'), name: node.getAttribute('data-name'), district: node.getAttribute('data-district'), shape: node.getAttribute('data-shape'),
    lines: number(node, 'data-lines'), width: number(node, 'data-width'), depth: number(node, 'data-depth'), height: number(node, 'data-height'),
    x: number(node, 'data-x'), z: number(node, 'data-z'), selected: node.classList.contains('selected'),
  })),
  blocks: [...canvas.querySelectorAll('[data-block]')].map(node => ({ district: node.getAttribute('data-block'), count: number(node, 'data-count'), text: (node.textContent ?? '').trim() })),
  factory: (() => {
    const node = canvas.querySelector('[data-factory="true"]');
    return node && { stations: Object.fromEntries([...node.querySelectorAll('[data-station-count]')].map(station => [station.getAttribute('data-station-count'), station.textContent])) };
  })(),
  roads: [...canvas.querySelectorAll('[data-road]')].map(node => ({ road: node.getAttribute('data-road'), links: number(node, 'data-links'), confidence: node.getAttribute('data-confidence') })),
}));

export interface TagBox { kind: string | null; id: string | null; text: string; x: number; y: number; right: number; bottom: number }

/** Every label the scene shows right now: a district sign, a building name, a block, the factory or the yard. */
export const visibleTags = (page: Page): Promise<TagBox[]> => page.locator('[data-map-canvas] .map-tag').evaluateAll(nodes => nodes.flatMap(node => {
  const rect = node.getBoundingClientRect();
  if (!rect.width || !rect.height || getComputedStyle(node).visibility === 'hidden' || getComputedStyle(node).display === 'none') return [];
  return [{ kind: node.getAttribute('data-tag'), id: node.getAttribute('data-tag-id'), text: node.textContent ?? '', x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom }];
}));

/** No two shown labels share a pixel of the page. */
export function expectTagsApart(tags: TagBox[], what: string) {
  for (let i = 0; i < tags.length; i++) for (let j = i + 1; j < tags.length; j++) {
    const a = tags[i]!, b = tags[j]!;
    const overlap = Math.min(a.right, b.right) - Math.max(a.x, b.x) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 0.5;
    expect(overlap, `${what}: the ${a.kind} label "${a.text}" overlaps the ${b.kind} label "${b.text}"`).toBe(false);
  }
}

/** One building in the scene, in either view. */
export const building = (page: Page, id: string): Locator => page.locator(`[data-map-canvas] [data-building="${id}"]`);

/** The pointer rests on the building; in 3D the scene's own pointer handling reads it off the canvas. */
export const hoverBuilding = async (page: Page, id: string) => { await building(page, id).hover({ force: true }); };

/** Selects the building; in 3D the click lands on the canvas under the building's record. */
export const clickBuilding = async (page: Page, id: string) => { await building(page, id).click({ force: true }); };

export const noSideScroll = async (page: Page, label: string) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} scrolls sideways`).toBeLessThanOrEqual(0);
};

/** The roads the knowledge base states, one per pair of buildings: how many links it carries and whether any is inferred. */
export function expectedRoads(edges: readonly { from: string; to: string; confidence: string }[]): SceneState['roads'] {
  const roads = new Map<string, { road: string; links: number; confidence: string }>();
  for (const edge of edges) {
    const key = [edge.from, edge.to].sort().join('->');
    const road = roads.get(key) ?? { road: key, links: 0, confidence: edge.confidence };
    road.links += 1;
    if (edge.confidence === 'inferred') road.confidence = 'inferred';
    roads.set(key, road);
  }
  return [...roads.values()].sort((a, b) => a.road.localeCompare(b.road));
}
