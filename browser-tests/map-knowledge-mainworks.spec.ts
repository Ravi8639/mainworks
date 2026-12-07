import { test, expect, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { apiOk } from '../tests/helpers/api';
import { git } from '../tests/helpers/git-repo';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { loopConfig, loopEffects, loopState } from '../tests/helpers/loop-fixture';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { until } from '../tests/helpers/until';
import { runCycle } from '../src/daemon/cycle';
import type { ArchitectureEffects, GraphPost } from '../src/daemon/architecture-step';
import type { ArchitectureDocument } from '../src/architecture/extract';
import { knowledgeAt, type Knowledge } from '../src/architecture/knowledge';
import { layoutArchitecture, SIZE_CLASS_THRESHOLDS } from '../src/architecture/layout';
import type { AskView, Ruling } from '../src/architecture/rulings';
import { DISTRICT_SCALE, type ArchitectureReply } from '../web/pages/map';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';
import { checkBuilderList } from './builder-ui-preflight';

// e2e:map-knowledge-mainworks — GY-5109 AC-2. On this repository's served revision: the candidate
// checkout's HEAD, cloned without a working tree so the checkout's own state stays untouched. The loop's
// real architecture pass extracts it and posts the knowledge base, the real serve pass marks it served,
// and a real browser on Map (the built dashboard over a real control plane) shows districts, buildings,
// names and link evidence equal to knowledgeAt(served) for every component. Screenshots at 1280 and 390 px.

const repository = 'mainworks/map-knowledge';
const coordinatorToken = `map-knowledge-coordinator-${'x'.repeat(32)}`;
const adminToken = 'test-human-operator';
const shots = 'test-results/screenshots/map-knowledge-mainworks';
const short = (sha: string) => sha.slice(0, 12);

/** Everything the canvas draws. */
const canvasState = (page: Page) => page.locator('[data-map-canvas]').evaluate(canvas => ({
  zoom: canvas.getAttribute('data-zoom'),
  zones: [...canvas.querySelectorAll('[data-district]')].map(zone => ({ id: zone.getAttribute('data-district'), label: zone.querySelector('.map-zone-label')?.textContent, meta: zone.querySelector('.map-zone-meta')?.textContent })),
  buildings: [...canvas.querySelectorAll('g[data-building]')].map(tile => ({ id: tile.getAttribute('data-building'), name: tile.getAttribute('data-name'), size: tile.getAttribute('data-size-class'), transform: tile.getAttribute('transform'), label: tile.querySelector('.map-building-label')?.textContent })),
  roads: [...canvas.querySelectorAll('[data-road]')].map(road => ({ road: road.getAttribute('data-road'), confidence: road.getAttribute('data-confidence'), kind: road.getAttribute('class') })),
}));

/** Minimum rendered font size in CSS pixels for every text element matching `selector` inside the SVG canvas. */
const minRenderedFontPx = (page: Page, selector: string) => page.locator('[data-map-canvas]').evaluate((svg, sel) => {
  const ctm = (svg as SVGSVGElement).getScreenCTM();
  const scale = ctm ? Math.min(Math.abs(ctm.a), Math.abs(ctm.d)) : 1;
  const sizes = [...svg.querySelectorAll(sel)].map(node => parseFloat(getComputedStyle(node).fontSize) * scale);
  return sizes.length ? Math.min(...sizes) : 0;
}, selector);

/** Everything the open building's panel states. */
const panelState = (page: Page) => page.locator('[data-map-panel="building"]').evaluate(panel => ({
  building: panel.getAttribute('data-building'),
  name: panel.querySelector('[data-building-name]')?.textContent,
  purpose: panel.querySelector('[data-responsibility]')?.textContent,
  size: panel.querySelector('[data-size-class]')?.getAttribute('data-size-class'),
  sizeSummary: panel.querySelector('[data-size-class]')?.textContent,
  sources: [...panel.querySelectorAll('[data-source-path]')].map(button => button.getAttribute('data-source-path')),
  links: [...panel.querySelectorAll('[data-edge]')].map(li => ({ edge: li.getAttribute('data-edge'), confidence: li.getAttribute('data-confidence'), evidence: li.querySelector('[data-evidence]')?.textContent, link: li.querySelector('[data-trace-edge]')?.textContent })),
  ruledOut: [...panel.querySelectorAll('[data-ruled-out-edge]')].map(li => ({ edge: li.getAttribute('data-ruled-out-edge'), reason: li.querySelector('[data-ruled-out-reason]')?.textContent })),
}));

/** Opens every list the panel cut to five, so the panel states all of it. */
async function expand(panel: Locator) {
  const more = panel.getByRole('button', { name: /^Show \d+ more$/ });
  for (let guard = 0; guard < 40 && await more.count(); guard++) await more.first().click();
}

const go = (page: Page, hash: string) => page.evaluate(link => { location.hash = link; }, hash);
const noSideScroll = async (page: Page, label: string) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} scrolls sideways`).toBeLessThanOrEqual(0);
};

test('e2e:map-knowledge-mainworks — on this repository\'s served revision the Map\'s districts, buildings, names and link evidence equal knowledgeAt(served) for every component', async ({ page, context }) => {
  test.setTimeout(480_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  mkdirSync(shots, { recursive: true });
  const shot = (name: string) => page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

  // This repository at its served revision: the candidate checkout's HEAD, in a clone that holds no working tree.
  const checkout = process.cwd();
  const served = git(checkout, 'rev-parse', 'HEAD');
  const scratch = await temporaryDirectory('map-knowledge-mainworks');
  const clone = join(scratch, 'repository');
  // A trial host's checkout belongs to another user: trust it for this clone. Git clears -c for the local upload-pack, so the trust is a global config file.
  const trust = join(scratch, 'gitconfig');
  writeFileSync(trust, '[safe]\n\tdirectory = *\n');
  execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', checkout, clone], { env: { ...process.env, GIT_CONFIG_GLOBAL: trust } });
  expect(git(clone, 'rev-parse', 'HEAD')).toBe(served);

  // The loop's architecture pass extracts the revision and posts the knowledge base to a real control plane, as it does after every merge.
  const restoreRoot = pointRepositoryRoot(clone);
  const plane = await openLivePlane(context, `map_knowledge_mainworks_${Date.now()}`, { repository, gitRunner: 'default', principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
  ] });
  const read = async <T>(path: string): Promise<T> => (await (await fetch(`${plane.url}/api/${path}`, { headers: { Authorization: `Bearer ${adminToken}` } })).json()) as T;
  const posts: GraphPost[] = [];
  const effects: ArchitectureEffects = {
    repo: clone, ref: served, repository, cacheDir: join(scratch, 'architecture'),
    postGraph: async body => { posts.push(structuredClone(body)); await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body }); },
    postOverlays: async () => {},
  };
  const config = loopConfig();
  try {
    await runCycle(config, loopState(config), loopEffects({ snapshot: async () => ({ work: [], now: new Date().toISOString() }), architecture: effects }), Date.now);
    await until(() => posts.some(post => 'document' in post), 'the loop pass posts the knowledge base', 240_000);
    const document = (posts.find(post => 'document' in post) as { document: ArchitectureDocument }).document;
    expect(document.revision).toBe(served);

    // The real serve pass marks the revision served; the control plane then answers its knowledge base.
    await servingFixture(clone)(served);
    const reply = await read<ArchitectureReply>('architecture');
    expect([reply.served, reply.shown, reply.pending, reply.rolledBackFrom]).toEqual([served, served, null, null]);
    expect(reply).not.toHaveProperty('graph');
    expect(reply).not.toHaveProperty('view');
    const rulings = (await read<{ rulings: Ruling[] }>('architecture/rulings')).rulings;
    const asks = (await read<{ asks: AskView[] }>('investigator-asks')).asks;
    const knowledge: Knowledge = knowledgeAt(document, rulings, asks);
    expect(reply.knowledge).toEqual(knowledge);
    expect(knowledge.components.length).toBeGreaterThan(30);

    // The layout the page computes from the same knowledge base: where each district and building stands.
    const layout = layoutArchitecture(knowledge, null, { seed: repository });
    const footprint = (size: string) => SIZE_CLASS_THRESHOLDS.find(entry => entry.size_class === size)!.footprint;
    const nameOf = (id: string) => knowledge.components.find(component => component.id === id)!.name;
    const districts = [...new Set(knowledge.components.map(component => component.district))].filter(id => id !== 'external').sort();
    expect(districts.length).toBeGreaterThan(5);

    await signInWithLink(page, plane.url, 'map');
    await expect(page.locator('[data-map-page]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    const internalCount = knowledge.components.filter(component => component.kind !== 'external').length;
    await expect(page.locator('[data-map-header]')).toHaveText(`Live revision · ${districts.length} districts · ${internalCount} buildings`, { timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator('[data-map-rev-shown]')).toHaveText(short(served));

    // Campus: one zone per district of the knowledge base, each counting its buildings, with no single-file root zones.
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'campus');
    const campus = await canvasState(page);
    expect(campus.zones).toEqual(districts.map(id => {
      const count = knowledge.components.filter(component => component.district === id).length;
      return { id, label: id === 'root' ? 'Root' : id, meta: `${count} building${count === 1 ? '' : 's'}` };
    }));
    expect(districts.some(id => ['Dockerfile', 'compose.yaml', 'package.json'].includes(id))).toBe(false);
    expect(campus.buildings.map(building => building.id)).toEqual(['mainworks-line']);
    expect(campus.roads).toEqual([]);
    expect(await minRenderedFontPx(page, '.map-zone-label'), 'campus zone labels at 1280').toBeGreaterThanOrEqual(11);
    expect(await minRenderedFontPx(page, '.map-zone-meta'), 'campus zone counts at 1280').toBeGreaterThanOrEqual(11);
    await shot('campus-1280');
    await noSideScroll(page, 'campus at 1280');

    // Each district: exactly the knowledge base's internal buildings, named and sized as it states them, at the layout's places; the links between them are its roads.
    for (const district of districts) {
      const expected = knowledge.components.filter(component => component.district === district && component.kind !== 'external').sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      await go(page, `map/district/${encodeURIComponent(district)}`);
      await expect.poll(async () => {
        const state = await canvasState(page);
        return state.zoom === 'district' && state.buildings.length === expected.length ? state.buildings.map(building => building.id) : null;
      }).toEqual(expected.map(component => component.id));
      const drawn = await canvasState(page);
      expect(drawn.buildings).toEqual(expected.map(component => {
        const placed = layout.placements.find(entry => entry.id === component.id)!;
        return { id: component.id, name: component.name, size: placed.size_class, transform: `translate(${Math.round(placed.x * DISTRICT_SCALE) - footprint(placed.size_class).width / 2},${Math.round(placed.y * DISTRICT_SCALE) - footprint(placed.size_class).height / 2})`, label: component.name.split('/').pop() };
      }));
      const ids = new Set(expected.map(component => component.id));
      expect(drawn.roads).toEqual(knowledge.edges.filter(link => ids.has(link.from) && ids.has(link.to)).map(link => ({ road: `${link.from}->${link.to}`, confidence: link.confidence, kind: link.confidence === 'inferred' ? 'map-road map-road-inferred' : 'map-road' })));
    }

    // Every component, external packages included: its panel states the knowledge base's name, text, sources and links with their evidence.
    const panel = page.locator('[data-map-panel="building"]');
    for (const component of knowledge.components) {
      await go(page, `map/building/${encodeURIComponent(component.id)}`);
      await expect(panel).toHaveAttribute('data-building', component.id);
      await expand(panel);
      const stated = await panelState(page);
      expect(stated).toEqual({
        building: component.id,
        name: component.name,
        purpose: component.purpose,
        size: layout.placements.find(entry => entry.id === component.id)!.size_class,
        sizeSummary: layout.panels.find(entry => entry.id === component.id)!.size_summary,
        sources: component.modules.length ? component.modules : component.paths,
        links: knowledge.edges.filter(link => link.from === component.id || link.to === component.id).map(link => ({
          edge: `${link.from}->${link.to}`, confidence: link.confidence,
          evidence: link.evidence[0] ? `${link.evidence[0].path}:${link.evidence[0].line}` : undefined,
          link: `${link.from === component.id ? '→' : '←'} ${nameOf(link.from === component.id ? link.to : link.from)} · ${link.kind}${link.table ? ` (${link.table})` : ''}`,
        })),
        ruledOut: knowledge.ruled_out.filter(link => link.from === component.id || link.to === component.id).map(link => ({ edge: `${link.from}->${link.to}`, reason: link.ruling.reason })),
      });
    }

    // Screenshots for the record: the district holding the merge writer, and its building's panel.
    const mergeWriter = knowledge.components.find(component => component.name === 'src/merge-writer')!;
    // Its lists over five rows: five shown, a count that names every remaining row, and Show fewer restoring five.
    await page.reload();
    await expect(page.locator('[data-map-canvas]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await go(page, `map/building/${encodeURIComponent(mergeWriter.id)}`);
    await expect(panel).toHaveAttribute('data-building', mergeWriter.id, { timeout: VERIFY_TIMEOUT_MS });
    await checkBuilderList(panel.locator('section[aria-label="Source paths"]'), '[data-source-path]', mergeWriter.modules.length);
    await checkBuilderList(panel.locator('section[aria-label="Links"]'), '[data-edge]', knowledge.edges.filter(link => link.from === mergeWriter.id || link.to === mergeWriter.id).length);
    await go(page, `map/district/${encodeURIComponent(mergeWriter.district)}`);
    await expect(page.locator(`[data-map-canvas] g[data-building="${mergeWriter.id}"]`)).toBeVisible();
    expect(await minRenderedFontPx(page, '.map-building-label'), 'src building labels at 1280').toBeGreaterThanOrEqual(11);
    await shot('district-src-1280');
    await go(page, `map/building/${encodeURIComponent(mergeWriter.id)}`);
    await expect(panel).toHaveAttribute('data-building', mergeWriter.id);
    await expect(page.locator(`[data-map-canvas] g[data-building="${mergeWriter.id}"]`)).toBeVisible();
    await shot('src-merge-writer-1280');
    await noSideScroll(page, 'a building panel at 1280');

    // The same page at 390 px: legible labels and nothing scrolls sideways.
    await page.setViewportSize({ width: 390, height: 844 });
    await noSideScroll(page, 'a building panel at 390');
    expect(await minRenderedFontPx(page, '.map-building-label'), 'src building labels at 390').toBeGreaterThanOrEqual(11);
    await shot('src-merge-writer-390');
    await go(page, 'map');
    await expect(page.locator('[data-map-canvas]')).toHaveAttribute('data-zoom', 'campus');
    expect(await minRenderedFontPx(page, '.map-zone-label'), 'campus zone labels at 390').toBeGreaterThanOrEqual(11);
    expect(await minRenderedFontPx(page, '.map-zone-meta'), 'campus zone counts at 390').toBeGreaterThanOrEqual(11);
    await noSideScroll(page, 'campus at 390');
    await shot('campus-390');
  } finally {
    await plane.close();
    restoreRoot();
  }
});
