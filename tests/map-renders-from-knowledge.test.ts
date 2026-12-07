import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { extractArchitecture, type ArchitectureDocument } from '../src/architecture/extract.js';
import { knowledgeAt, type Knowledge } from '../src/architecture/knowledge.js';
import { layoutArchitecture, SIZE_CLASS_THRESHOLDS } from '../src/architecture/layout.js';
import type { AskView } from '../src/architecture/rulings.js';
import { withDatabase } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { HOST, batchProducer, commit, edge, queue, queueWorkspace, registerStandIn, repository, rulingsClient } from './helpers/architecture-rulings-fixture.js';
import { MapView, type ArchitectureReply, type MapViewProps } from '../web/pages/map.js';

// GY-5109 AC-1: the Map page reads no field of `graph` or `view`: every building's label, district,
// text and links come from `knowledge`. The knowledge base here is a real control plane's, read from
// GET /api/architecture over a real workspace whose inferred link was investigated and ruled through
// the real server and host pump; the page is rendered from that reply alone.

const noop = () => {};
const tokens = { operator: 'operator-' + 'a'.repeat(32), viewer: 'viewer-' + 'v'.repeat(32), coordinator: 'coord-' + 'c'.repeat(32) };
interface World {
  /** The knowledge base as the investigation stands: link inferred, link with an open ask, link confirmed, ruling lapsed, link ruled out. */
  plain: Knowledge; open: Knowledge; confirmed: Knowledge; lapsed: Knowledge; denied: Knowledge;
  ask: AskView;
}
const world = {} as World;
let close: (() => Promise<void>) | undefined, closeStore: (() => Promise<void>) | undefined;

before(async () => {
  const store = await withDatabase('map-renders-from-knowledge');
  await store.init();
  closeStore = () => store.close();
  const engine = new Engine(store, 120, repository);
  engine.gitRunner = null;
  const bound = await listen(server(engine, [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: tokens.operator },
    { id: 'viewer', role: 'reader', sessionKind: 'human', token: tokens.viewer },
    { id: 'host-loop', role: 'coordinator', token: tokens.coordinator },
  ]));
  close = bound.close;
  const client = rulingsClient(bound.url, tokens);
  const bin = await temporaryDirectory('map-renders-bin'), home = await temporaryDirectory('map-renders-home');
  await registerStandIn(client.ok, bin, home, join(home, 'record.jsonl'));
  const repo = await gitRepo({ label: 'map-renders-repo', files: queueWorkspace('revision one\n') });
  const { investigatorAskPump } = await import('../src/daemon/investigator-ask.js');
  const pump = investigatorAskPump(repo.root, () => HOST, (path, body) => client.ok(path, body, tokens.coordinator));
  const cacheDir = await temporaryDirectory('map-renders-cache');
  /** Extracts `revision` and posts its document as the loop does. */
  const post = async (revision: string) => {
    const document = await extractArchitecture({ repo: repo.root, revision, cacheDir });
    await client.ok('architecture/graphs', { repository, revision, document }, tokens.coordinator);
    return document;
  };
  /** The knowledge base the control plane answers for the newest document it holds, which must be knowledgeAt of that document. */
  const served = async (document: ArchitectureDocument) => {
    const answered = (await client.ok(`architecture?repository=${repository}`, undefined, tokens.viewer)).knowledge as Knowledge;
    assert.deepEqual(answered, knowledgeAt(document, await client.rulings(), await client.asks()), 'GET /api/architecture answers knowledgeAt of the posted document');
    return answered;
  };

  const one = await post(repo.head);
  const plain = await served(one);
  // Investigate files one read-only ask; the link stays inferred and carries the open ask until the pump answers.
  const filed = await client.investigate({ repository, revision: one.revision, edge: edge(queue(one, 'outbox')!) });
  assert.equal(filed.status, 200, JSON.stringify(filed.body));
  const [ask] = filed.body.asks as AskView[];
  const open = await served(one);
  await client.runAsks(() => pump());
  const confirmed = await served(one);
  assert.equal((await client.rulings())[0]!.ruling, 'confirmed');
  // The next revision keeps the ruling; a new producer file changes the evidence, the loop's pass files one ask and DENIED rules the link out.
  const two = await post(commit(repo, { 'README.md': 'revision two\n' }, 'revision two'));
  await client.pass(two);
  await served(two);
  assert.equal((await client.rulings()).length, 1, 'the unchanged link filed no second ask');
  const three = await post(commit(repo, batchProducer, 'batch producer'));
  await client.pass(three);
  const lapsed = await served(three);
  await client.runAsks(() => pump());
  const denied = await served(three);
  Object.assign(world, { plain, open, confirmed, lapsed, denied, ask });
});

after(async () => { await close?.(); await closeStore?.(); });

const replyOf = (knowledge: Knowledge, extra: Record<string, unknown> = {}): ArchitectureReply =>
  ({ repository, served: knowledge.revision, shown: knowledge.revision, pending: null, rolledBackFrom: null, main: knowledge.revision, knowledge, ...extra }) as ArchitectureReply;
const render = (props: Partial<MapViewProps> & Pick<MapViewProps, 'reply'>) => renderToStaticMarkup(createElement(MapView, {
  error: '', overlays: null, zoom: { kind: 'campus' }, selection: null, work: [], live: null, observedAt: Date.parse('2026-01-01T00:00:00Z'), canInvestigate: true,
  source: null, openAsk: null, investigating: null, investigateError: '', onNavigate: noop, onSource: noop, onInvestigate: noop, onAsk: noop, ...props,
}));

// What the rendered page states, read back out of its markup.
const decode = (text: string) => text.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
interface Tag { name: string; attrs: Record<string, string>; end: number }
const tags = (html: string): Tag[] => [...html.matchAll(/<([a-z0-9]+)((?:\s+[a-z0-9:-]+="[^"]*")*)\s*\/?>/g)]
  .map(match => ({ name: match[1]!, end: match.index! + match[0].length, attrs: Object.fromEntries([...match[2]!.matchAll(/([a-z0-9:-]+)="([^"]*)"/g)].map(([, key, value]) => [key!, decode(value!)])) }));
const text = (html: string) => decode(html.replace(/<[^>]+>/g, '')).trim();
/** Every opening tag that carries `key`. */
const withData = (html: string, key: string) => tags(html).filter(tag => key in tag.attrs);
/** What the first element carrying `key` holds, up to its own closing tag. */
const inside = (html: string, key: string) => { const tag = withData(html, key)[0]; return tag ? html.slice(tag.end, html.indexOf(`</${tag.name}>`, tag.end)) : null; };
const must = (value: string | null, what: string) => { assert.ok(value !== null, `the page shows ${what}`); return value!; };
/** The markup from the element with `aria-label` to the end of `html`: one panel section. */
const section = (html: string, label: string) => html.slice(html.indexOf(`aria-label="${label}"`));
const panelOf = (knowledge: Knowledge, id: string) => must(inside(render({ reply: replyOf(knowledge), selection: { kind: 'building', id } }), 'data-map-panel'), 'a building panel');
const districtsOf = (knowledge: Knowledge) => [...new Set(knowledge.components.map(component => component.district))].filter(id => id !== 'external');
const sizeClass = (modules: number) => SIZE_CLASS_THRESHOLDS.find(entry => modules >= entry.min_modules && (entry.max_modules === null || modules <= entry.max_modules))!.size_class;
const named = (knowledge: Knowledge, name: string) => { const component = knowledge.components.find(entry => entry.name === name); assert.ok(component, `${name} is in the knowledge base`); return component; };

test('unit:map-renders-from-knowledge — AC-1: the Map page\'s source reads no field of graph, view, rulings or asks, and imports nothing from the rulings module at runtime', () => {
  for (const file of ['../web/pages/map.tsx', '../web/pages/work-details.tsx']) {
    const path = join(import.meta.dirname, file);
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const read: string[] = [], runtimeRulingsImports: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node)) read.push(node.name.text);
      if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) read.push(node.argumentExpression.text);
      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier) && /architecture\/rulings$/.test(node.moduleSpecifier.text)) {
        const clause = node.importClause, bindings = clause?.namedBindings;
        if (clause && !clause.isTypeOnly && (clause.name || bindings && ts.isNamedImports(bindings) && bindings.elements.some(element => !element.isTypeOnly))) runtimeRulingsImports.push(node.moduleSpecifier.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    assert.deepEqual(read.filter(name => ['graph', 'view', 'rulings', 'asks'].includes(name)), [], `${file} reads no field of graph, view, rulings or asks`);
    assert.deepEqual(runtimeRulingsImports, [], `${file} handles no rulings of its own`);
  }
});

test('unit:map-renders-from-knowledge — AC-1: every district zone and every building the Map draws equals the knowledge base of the served revision', () => {
  assert.ok(districtsOf(world.plain).length >= 3, 'the workspace spans several districts');
  for (const knowledge of [world.plain, world.open, world.denied]) {
    const campus = render({ reply: replyOf(knowledge), zoom: { kind: 'campus' }, selection: null });
    const zones = withData(campus, 'data-district');
    assert.deepEqual(zones.map(zone => zone.attrs['data-district']), districtsOf(knowledge), 'one zone per district of the knowledge base, and none for external packages');
    for (const zone of zones) {
      const id = zone.attrs['data-district']!;
      const zoneHtml = campus.slice(zone.end, campus.indexOf('</g>', zone.end));
      const lines = (css: string) => tags(zoneHtml).filter(tag => tag.attrs.class === css).map(tag => text(zoneHtml.slice(tag.end, zoneHtml.indexOf('</text>', tag.end))));
      const buildings = knowledge.components.filter(component => component.district === id).length;
      assert.deepEqual(lines('map-zone-label'), [id === 'root' ? 'Root' : id], `zone ${id} is named for its district`);
      assert.deepEqual(lines('map-zone-meta'), [`${buildings} building${buildings === 1 ? '' : 's'}`], `zone ${id} counts the knowledge base's buildings`);
    }
    assert.deepEqual(withData(campus, 'data-building').filter(tag => tag.name === 'g').map(tag => tag.attrs['data-building']), ['mainworks-line'], 'campus zoom draws the zones and the factory, and no building');

    for (const district of districtsOf(knowledge)) {
      const zoomed = render({ reply: replyOf(knowledge), zoom: { kind: 'district', id: district }, selection: null });
      const drawn = withData(zoomed, 'data-building').filter(tag => tag.name === 'g');
      const expected = knowledge.components.filter(component => component.district === district && component.kind !== 'external').sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      assert.deepEqual(drawn.map(tag => tag.attrs['data-building']), expected.map(component => component.id), `the buildings of district ${district}`);
      assert.deepEqual(drawn.map(tag => tag.attrs['data-name']), expected.map(component => component.name), `the names of district ${district}`);
      assert.deepEqual(drawn.map(tag => tag.attrs['data-size-class']), expected.map(component => sizeClass(component.size.modules)));
      const labelOf = (tag: Tag) => { const tile = zoomed.slice(tag.end, zoomed.indexOf('</g>', tag.end)); const mark = tags(tile).find(entry => entry.attrs.class === 'map-building-label')!; return text(tile.slice(mark.end, tile.indexOf('</text>', mark.end))); };
      assert.deepEqual(drawn.map(labelOf), expected.map(component => component.name.split('/').pop()), `the labels of district ${district}`);
      // Links between a district's buildings are its roads, each with the knowledge base's confidence.
      const ids = new Set(expected.map(component => component.id));
      assert.deepEqual(withData(zoomed, 'data-road').map(tag => [tag.attrs['data-road'], tag.attrs['data-confidence'], tag.attrs.class]),
        knowledge.edges.filter(link => ids.has(link.from) && ids.has(link.to)).map(link => [`${link.from}->${link.to}`, link.confidence, link.confidence === 'inferred' ? 'map-road map-road-inferred' : 'map-road']),
        `the roads of district ${district}`);
    }
  }
});

test('unit:map-renders-from-knowledge — AC-1: a building\'s panel shows the knowledge base\'s name, text, sources and links with their evidence, rulings, open asks and ruled-out links', () => {
  for (const knowledge of [world.plain, world.open, world.confirmed, world.lapsed, world.denied]) {
    const layout = layoutArchitecture(knowledge, null, { seed: repository });
    for (const component of knowledge.components) {
      const panel = panelOf(knowledge, component.id);
      const panelTag = withData(render({ reply: replyOf(knowledge), selection: { kind: 'building', id: component.id } }), 'data-map-panel')[0]!;
      assert.deepEqual([panelTag.attrs['data-map-panel'], panelTag.attrs['data-building'], panelTag.attrs['aria-label']], ['building', component.id, component.name]);
      assert.equal(text(must(inside(panel, 'data-building-name'), 'a name')), component.name, `${component.name}: the panel is named from the knowledge base`);
      assert.equal(text(must(inside(panel, 'data-responsibility'), 'a purpose')), component.purpose, `${component.name}: the text is the knowledge base's purpose`);
      assert.equal(text(must(inside(panel, 'data-size-class'), 'a size')), layout.panels.find(entry => entry.id === component.id)!.size_summary);

      // Sources: the component's modules, else its paths; a longer list shows five and a count that expands.
      const sources = section(panel, 'Source paths');
      const paths = component.modules.length ? component.modules : component.paths;
      assert.deepEqual(withData(sources, 'data-source-path').map(tag => tag.attrs['data-source-path']), paths.slice(0, 5), `${component.name}: the sources are the knowledge base's`);
      assert.equal(text(sources).includes(`Show ${paths.length - 5} more`), paths.length > 5);

      // Links: every one on the component, in the knowledge base's order, each with its first evidence line.
      const links = section(panel, 'Links');
      const shown = withData(links, 'data-edge');
      const expected = knowledge.edges.filter(link => link.from === component.id || link.to === component.id);
      assert.deepEqual(shown.map(tag => tag.attrs['data-edge']), expected.slice(0, 5).map(link => `${link.from}->${link.to}`), `${component.name}: the links are the knowledge base's`);
      assert.deepEqual(shown.map(tag => tag.attrs['data-confidence']), expected.slice(0, 5).map(link => link.confidence));
      for (const [index, link] of expected.slice(0, 5).entries()) {
        const li = links.slice(shown[index]!.end, links.indexOf('</li>', shown[index]!.end));
        const other = link.from === component.id ? link.to : link.from;
        assert.equal(text(must(inside(li, 'data-trace-edge'), 'a link')), `${link.from === component.id ? '→' : '←'} ${knowledge.components.find(entry => entry.id === other)!.name} · ${link.kind}${link.table ? ` (${link.table})` : ''}`);
        assert.equal(text(must(inside(li, 'data-evidence'), 'evidence')), `${link.evidence[0]!.path}:${link.evidence[0]!.line}`, `${component.name}: a link's evidence is the knowledge base's`);
        assert.deepEqual(withData(li, 'data-ask-state').map(tag => text(li.slice(tag.end, li.indexOf('</span>', tag.end)))), link.ask ? ['Investigating…'] : [], 'an open ask shows on its link');
        assert.deepEqual(withData(li, 'data-ask-link').map(tag => tag.attrs['data-ask-link']), link.ruling ? [link.ruling.ask.id] : [], 'a confirmed link links the ask that ruled it');
        assert.equal(withData(li, 'data-investigate').length, link.confidence === 'inferred' && !link.ask ? 1 : 0, 'Investigate is offered on an inferred link without an open ask');
      }
      assert.equal(text(links).includes(`Show ${expected.length - 5} more`), expected.length > 5);

      // Ruled out: the denied links on the component, each with its ruling's reason.
      const ruledOut = knowledge.ruled_out.filter(link => link.from === component.id || link.to === component.id);
      assert.deepEqual(withData(panel, 'data-ruled-out-edge').map(tag => tag.attrs['data-ruled-out-edge']), ruledOut.map(link => `${link.from}->${link.to}`));
      assert.deepEqual(withData(panel, 'data-ruled-out-edge').map(tag => text(must(inside(panel.slice(tag.end, panel.indexOf('</li>', tag.end)), 'data-ruled-out-reason'), 'a reason'))), ruledOut.map(link => link.ruling.reason));
      assert.equal(withData(panel, 'data-ruled-out').length, ruledOut.length ? 1 : 0);
    }
  }
  // What the stages of the real investigation come to on the workspace's one inferred link, api -> worker through outbox.
  const api = named(world.plain, 'api'), worker = named(world.plain, 'worker');
  const outbox = `${api.id}->${worker.id}`;
  const linkOf = (knowledge: Knowledge) => knowledge.edges.find(entry => `${entry.from}->${entry.to}` === outbox && entry.table === 'outbox');
  const linkItem = (knowledge: Knowledge) => { const html = panelOf(knowledge, api.id); const tag = withData(html, 'data-edge').find(entry => entry.attrs['data-edge'] === outbox)!; return html.slice(tag.end, html.indexOf('</li>', tag.end)); };
  assert.equal(linkOf(world.plain)?.confidence, 'inferred');
  assert.equal(withData(linkItem(world.plain), 'data-investigate').length, 1, 'an inferred link can be investigated');
  assert.equal(linkOf(world.open)?.ask?.id, world.ask.id, 'the open ask is on the link');
  assert.equal(text(must(inside(linkItem(world.open), 'data-ask-state'), 'the ask state')), 'Investigating…');
  assert.equal(linkOf(world.confirmed)?.confidence, 'confirmed');
  assert.equal(linkOf(world.confirmed)?.ruling?.ask.id, world.ask.id);
  assert.deepEqual(withData(linkItem(world.confirmed), 'data-ask-link').map(tag => tag.attrs['data-ask-link']), [world.ask.id], 'the confirmed link offers the ask that ruled it');
  assert.equal(linkOf(world.lapsed)?.ruling, undefined, 'a new producer file lapses the ruling');
  assert.ok(linkOf(world.lapsed)?.ask, 'the lapsed link is inferred again with a new open ask');
  assert.equal(linkOf(world.denied), undefined, 'a denied link leaves the links');
  assert.deepEqual(world.denied.ruled_out.map(entry => [entry.table, entry.ruling.ruling]), [['outbox', 'denied']]);
  assert.equal(text(must(inside(section(panelOf(world.denied, api.id), 'Ruled out'), 'data-ruled-out-reason'), 'a reason')), world.denied.ruled_out[0]!.ruling.reason);
});

test('unit:map-renders-from-knowledge — AC-1: the page reads no field of graph or view: a reply carrying contradictory ones draws the same Map, and the drawing follows the knowledge base alone', () => {
  const knowledge = world.denied;
  const api = named(knowledge, 'api'), store = named(knowledge, '@huck/db');
  const props = { zoom: { kind: 'campus' } as const, selection: { kind: 'building', id: api.id } as const };
  const expected = render({ reply: replyOf(knowledge), ...props });

  // Every property the page reads off the reply is recorded; graph, view, rulings and asks are never among them.
  const reads = new Set<string>();
  const watched = new Proxy(replyOf(knowledge), { get(target, key, receiver) { reads.add(String(key)); return Reflect.get(target, key, receiver); } });
  assert.equal(render({ reply: watched, ...props }), expected);
  assert.deepEqual([...reads].filter(key => ['graph', 'view', 'rulings', 'asks'].includes(key)), [], 'no field of graph, view, rulings or asks is read');
  assert.ok(reads.has('knowledge'), 'the knowledge base is read');

  // A reply that still carries the old fields, naming other buildings and other links, draws exactly the same Map.
  const decoy: Knowledge = { ...world.plain, components: world.plain.components.map(component => ({ ...component, name: 'Decoy building', purpose: 'Decoy purpose.' })), edges: [], ruled_out: [] };
  const stale: Knowledge = { ...knowledge, components: knowledge.components.map(component => ({ ...component, name: 'Stale name' })) };
  const old = { graph: stale, view: decoy, rulings: [{ ruling: 'denied', reason: 'Decoy ruling' }], asks: [{ state: 'pending' }] };
  assert.equal(render({ reply: replyOf(knowledge, old), ...props }), expected, 'fields graph, view, rulings and asks change nothing drawn');
  assert.notEqual(render({ reply: replyOf(decoy), ...props }), expected, 'a different knowledge base would have drawn a different Map');

  // The drawing follows the knowledge base: a renamed building shows its new name, text and label wherever it appears.
  const renamed: Knowledge = { ...knowledge, components: knowledge.components.map(component => component.id === store.id ? { ...component, name: 'Typed store', purpose: 'Keeps every row the services share.' } : component) };
  const tile = (document: Knowledge, id: string) => {
    const html = render({ reply: replyOf(document), zoom: { kind: 'district', id: store.district }, selection: null });
    const drawn = withData(html, 'data-building').find(tag => tag.name === 'g' && tag.attrs['data-building'] === id);
    if (!drawn) return null;
    const tileHtml = html.slice(drawn.end, html.indexOf('</g>', drawn.end));
    const mark = tags(tileHtml).find(entry => entry.attrs.class === 'map-building-label')!;
    return { name: drawn.attrs['data-name'], label: text(tileHtml.slice(mark.end, tileHtml.indexOf('</text>', mark.end))) };
  };
  assert.deepEqual(tile(renamed, store.id), { name: 'Typed store', label: 'Typed store' });
  const storePanel = panelOf(renamed, store.id);
  assert.equal(text(must(inside(storePanel, 'data-building-name'), 'a name')), 'Typed store');
  assert.equal(text(must(inside(storePanel, 'data-responsibility'), 'a purpose')), 'Keeps every row the services share.');
  const importer = knowledge.components.find(component => component.id === knowledge.edges.find(link => link.to === store.id)!.from)!;
  assert.ok(panelOf(renamed, importer.id).includes('→ Typed store ·'), 'a link names the renamed building');

  // Links the knowledge base does not state are neither listed nor drawn as a road; one it states is both.
  const dropped = knowledge.edges.find(link => link.to === store.id)!, droppedKey = `${dropped.from}->${dropped.to}`;
  const without: Knowledge = { ...knowledge, edges: knowledge.edges.filter(link => `${link.from}->${link.to}` !== droppedKey) };
  assert.ok(knowledge.edges.some(link => link !== dropped && `${link.from}->${link.to}` === droppedKey), 'the import and the workspace dependency share one pair of buildings');
  assert.equal(withData(section(panelOf(without, importer.id), 'Links'), 'data-edge').some(tag => tag.attrs['data-edge'] === droppedKey), false, 'the removed links are not listed');
  const flat = knowledge.components.filter(component => component.district === 'apps');
  const road = { from: flat[0]!.id, to: flat[1]!.id, kind: 'import' as const, confidence: 'observed' as const, evidence: [{ path: flat[0]!.modules[0]!, line: 1, text: 'export const linked = 1;' }] };
  assert.equal(road.from !== road.to, true, 'two buildings share the apps district');
  const roads = (document: Knowledge) => withData(render({ reply: replyOf(document), zoom: { kind: 'district', id: 'apps' }, selection: null }), 'data-road').map(tag => tag.attrs['data-road']);
  assert.equal(roads({ ...knowledge, edges: [...knowledge.edges, road] }).includes(`${road.from}->${road.to}`), true, 'a link between two buildings of a district is drawn as a road');
  assert.equal(roads(knowledge).includes(`${road.from}->${road.to}`), false, 'and is not drawn when the knowledge base does not state it');
});
