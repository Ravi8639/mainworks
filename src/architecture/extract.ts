import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { builtinModules } from 'node:module';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { resolveRelativeImport } from '../cli/relative-imports.js';

/**
 * The architecture document of one revision of a TypeScript/Node repository (GY-4973): its components
 * (workspace packages, source directories, external packages), what each is for, how big it is, and
 * the links between them with file:line evidence. Everything is read from committed blobs, never the
 * worktree, and each blob's facts are cached by its object id.
 */
export interface ArchitectureDocument {
  schema: 'mainworks.architecture/1';
  revision: string;
  previous_revision: string | null;
  components: Component[];
  edges: Edge[];
  /** Ids no longer in the map, with the component a merge folded each into. */
  retired: { id: string; name: string; merged_into: string | null }[];
  warnings: string[];
  stats: { blobs: number; blobs_read: number; blobs_cached: number };
}

export interface Component {
  id: string;
  name: string;
  kind: 'module' | 'library' | 'external';
  /** The partition rule that made this a component: workspace-package, source-directory, root-modules, override or external-package. */
  rule: string;
  paths: string[];
  manifest: string | null;
  responsibility: { text: string; rule: string };
  size: { modules: number; lines: number; bytes: number; excluded: number };
  modules: string[];
}

export interface Evidence { path: string; line: number; text: string }
export interface Edge {
  from: string;
  to: string;
  kind: 'import' | 'call' | 'dependency';
  confidence: 'observed' | 'inferred';
  evidence: Evidence[];
}

/** GY-4976: a pass that met its read bound first: the blobs it still has to read, cached for the next pass. */
export interface PartialExtraction { schema: 'mainworks.architecture/1'; revision: string; partial: true; stats: { blobs: number; blobs_read: number; blobs_cached: number; blobs_remaining: number } }

export type Git = (args: string[], input?: string) => Promise<string>;
interface SourceFacts {
  imports: { specifier: string; line: number; text: string }[];
  routes: { method: string; path: string; line: number; text: string }[];
  calls: { path: string; inferred: boolean; line: number; text: string }[];
  lines: number;
  bytes: number;
  generated: boolean;
  comment: string | null;
  /** The specifiers a pure re-export barrel forwards to, else null. */
  reexports: string[] | null;
}
type Facts = SourceFacts | { text: string };

const sourcePattern = /\.[cm]?[jt]sx?$/;
const testPattern = /\.(test|spec)\.[cm]?[jt]sx?$/;
/** Directories that hold no product source: dependencies, build output, vendored code, fixtures and tests. */
const skippedSegment = /^(\..+|node_modules|dist|build|out|coverage|vendor|third_party|fixtures|__fixtures__|__mocks__|__tests__|tests?|specs?|[\w.-]+-tests)$/;
const builtins = new Set(builtinModules);
const factsVersion = 1;

export const defaultGit = (repo: string): Git => (args, input) => new Promise((resolve, reject) => {
  const child = execFile('git', ['-C', repo, ...args], { encoding: 'latin1', maxBuffer: 1 << 30 }, (error, stdout, stderr) => error ? reject(new Error(`git ${args[0]}: ${stderr.trim() || error.message}`)) : resolve(stdout));
  if (input !== undefined) child.stdin!.end(input);
});
/** git output read as latin1 keeps one character per byte; this turns a slice of it back into UTF-8 text. */
const utf8 = (latin1: string) => Buffer.from(latin1, 'latin1').toString('utf8');

const lineOf = (source: string, offset: number) => source.slice(0, offset).split('\n').length;
const lineText = (source: string, line: number) => (source.split('\n')[line - 1] ?? '').trim();

/** The facts one source module contributes, whatever component it lands in. */
async function sourceFacts(source: string): Promise<SourceFacts> {
  const { preProcessFile } = await import('typescript');
  const lines = source.split('\n');
  const imports = preProcessFile(source, true, true).importedFiles.map(entry => {
    const line = lineOf(source, entry.pos);
    return { specifier: entry.fileName, line, text: (lines[line - 1] ?? '').trim() };
  });
  const routes = [...source.matchAll(/\.(get|post|put|patch|delete|all)\(\s*(['"`])(\/[^'"`$]*)\2/g)].map(match => {
    const line = lineOf(source, match.index);
    return { method: match[1]!.toUpperCase(), path: match[3]!, line, text: (lines[line - 1] ?? '').trim() };
  });
  const calls: SourceFacts['calls'] = [];
  for (const match of source.matchAll(/\bfetch\(\s*(?:(['"])(\/[^'"]*)\1|`([^`]*)`|((?:process\.env|import\.meta\.env)\.\w+|[A-Za-z_$][\w$.]*)\s*\+\s*(['"`])(\/[^'"`]*)\5)/g)) {
    const line = lineOf(source, match.index), text = (lines[line - 1] ?? '').trim();
    if (match[2] !== undefined) calls.push({ path: match[2], inferred: false, line, text });
    else if (match[3] !== undefined) {
      const path = match[3].replace(/^\$\{[^}]*\}/, '');
      if (path.startsWith('/')) calls.push({ path: path.replace(/\$\{[^}]*\}/g, ':param'), inferred: match[3].includes('${'), line, text });
    } else calls.push({ path: match[6]!, inferred: true, line, text });
  }
  const head = lines.slice(0, 5).join('\n');
  const generated = /@generated|DO NOT EDIT|auto-generated|autogenerated/i.test(head) || (source.length > 2000 && source.length / lines.length > 500);
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const reexport = /export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+(['"])([^'"]+)\1\s*;?/g;
  const reexports = [...withoutComments.matchAll(reexport)].map(match => match[2]!);
  return {
    imports, routes, calls, lines: lines.length, bytes: Buffer.byteLength(source), generated, comment: leadingComment(source),
    reexports: reexports.length && !withoutComments.replace(reexport, '').trim() ? reexports : null,
  };
}

/** The first sentence of a module's leading comment (line comments or a block), or null. */
function leadingComment(source: string): string | null {
  const body = source.replace(/^#!.*\n/, '').replace(/^\s*(['"])use \w+\1;?\s*/, '');
  const block = /^\s*\/\*\*?([\s\S]*?)\*\//.exec(body)?.[1]?.split('\n').map(line => line.replace(/^\s*\*\s?/, '')).join(' ');
  const lines = /^(\s*\/\/.*\n?)+/.exec(body)?.[0].split('\n').map(line => line.replace(/^\s*\/\/\s?/, '')).join(' ');
  return firstSentence(block ?? lines ?? '');
}
function firstSentence(text: string): string | null {
  // Ticket ids are bookkeeping, not responsibility: `GY-12: `, `Concern: ` and `(GY-12, GY-13)` go.
  const clean = text.replace(/\s+/g, ' ').replace(/\s*\((?:[A-Z][A-Z0-9]+-\d+[,;\s]*)+\)/g, '').trim()
    .replace(/^(?:Concern:\s*)?(?:[A-Z][A-Z0-9]+-\d+(?:[,\s]+[A-Z][A-Z0-9]+-\d+)*\s*[:—–-]\s*)?/, '').trim();
  if (!clean || /^(eslint|@ts-|prettier|biome|istanbul)/.test(clean)) return null;
  const end = clean.search(/[.!?](\s|$)/);
  const sentence = (end >= 0 ? clean.slice(0, end + 1) : clean).slice(0, 240);
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** The blobs `wanted` names (path → object id), from the cache when it holds their facts, else read in one `git cat-file --batch`. */
async function readFacts(git: Git, wanted: Map<string, string>, cacheDir: string | undefined, maxReads = Infinity) {
  const cacheFile = cacheDir ? join(cacheDir, 'blob-facts.json') : null;
  let cache: Record<string, Facts> = {};
  if (cacheFile) try {
    const saved = JSON.parse(await readFile(cacheFile, 'utf8')) as { version: number; facts: Record<string, Facts> };
    if (saved.version === factsVersion) cache = saved.facts;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  const shas = [...new Set(wanted.values())];
  const unread = shas.filter(sha => !cache[sha]), missing = unread.slice(0, maxReads);
  if (missing.length) {
    const out = await git(['cat-file', '--batch'], `${missing.join('\n')}\n`);
    let at = 0;
    const kindOf = new Map([...wanted].map(([path, sha]) => [sha, sourcePattern.test(path)]));
    while (at < out.length) {
      const end = out.indexOf('\n', at);
      const [sha, , size] = out.slice(at, end).split(' ');
      const text = utf8(out.slice(end + 1, end + 1 + Number(size)));
      at = end + 2 + Number(size);
      cache[sha!] = kindOf.get(sha!) ? await sourceFacts(text) : { text };
    }
    if (cacheFile) {
      await mkdir(cacheDir!, { recursive: true });
      const next = `${cacheFile}.${process.pid}.tmp`;
      await writeFile(next, JSON.stringify({ version: factsVersion, facts: cache }));
      await rename(next, cacheFile);
    }
  }
  return { facts: (path: string) => cache[wanted.get(path)!]!, remaining: unread.length - missing.length, stats: { blobs: shas.length, blobs_read: missing.length, blobs_cached: shas.length - unread.length } };
}

interface Override { name: string; paths?: string[]; kind?: Component['kind']; responsibility?: string }
/** The graphyard.json `architecture` block; each malformed part is a warning and is ignored. */
function readOverrides(text: string | undefined, warnings: string[]): { components: Override[]; exclude: string[] } {
  const result = { components: [] as Override[], exclude: [] as string[] };
  if (text === undefined) return result;
  let config: unknown;
  try { config = JSON.parse(text); } catch { warnings.push('graphyard.json is not valid JSON; the architecture block is ignored'); return result; }
  const block = (config as { architecture?: unknown })?.architecture;
  if (block === undefined) return result;
  if (!block || typeof block !== 'object' || Array.isArray(block)) { warnings.push('graphyard.json architecture must be an object; it is ignored'); return result; }
  const { components = [], exclude = [] } = block as { components?: unknown; exclude?: unknown };
  if (!Array.isArray(exclude) || exclude.some(entry => typeof entry !== 'string')) warnings.push('graphyard.json architecture.exclude must be a list of paths; it is ignored');
  else result.exclude = exclude.map(entry => entry.replace(/\/+$/, ''));
  if (!Array.isArray(components)) { warnings.push('graphyard.json architecture.components must be a list; it is ignored'); return result; }
  components.forEach((entry: any, index) => {
    const problem = !entry || typeof entry !== 'object' ? 'must be an object'
      : typeof entry.name !== 'string' || !entry.name.trim() ? 'name must be a non-empty string'
      : entry.paths !== undefined && (!Array.isArray(entry.paths) || entry.paths.some((path: unknown) => typeof path !== 'string')) ? 'paths must be a list of paths'
      : entry.kind !== undefined && !['module', 'library'].includes(entry.kind) ? 'kind must be module or library'
      : entry.responsibility !== undefined && typeof entry.responsibility !== 'string' ? 'responsibility must be a string' : null;
    if (problem) warnings.push(`graphyard.json architecture.components[${index}]: ${problem}; it is ignored`);
    else result.components.push({ ...entry, paths: entry.paths?.map((path: string) => path.replace(/\/+$/, '')) });
  });
  return result;
}

/** Workspace package directories from pnpm-workspace.yaml or package.json `workspaces`: `dir/*`, `dir/**` and exact paths. */
function workspaceGlobs(rootManifest: any, pnpmWorkspace: string | undefined): string[] {
  if (pnpmWorkspace !== undefined) {
    const list = /^packages:\s*\n((?:[ \t]*(?:-.*|#.*)?\n?)*)/m.exec(pnpmWorkspace)?.[1] ?? '';
    return [...list.matchAll(/^[ \t]*-[ \t]*(['"]?)([^'"\n#]+?)\1[ \t]*$/gm)].map(match => match[2]!.trim()).filter(glob => !glob.startsWith('!'));
  }
  const workspaces = rootManifest?.workspaces;
  return (Array.isArray(workspaces) ? workspaces : Array.isArray(workspaces?.packages) ? workspaces.packages : []).filter((glob: unknown) => typeof glob === 'string' && !glob.startsWith('!'));
}
const globMatches = (glob: string, dir: string) => {
  const pattern = glob.replace(/\/+$/, '').split('/').map(part => part === '**' ? '.*' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('/');
  return new RegExp(`^${pattern}$`).test(dir);
};
const packageName = (specifier: string) => specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]!;
const hashId = (seed: string) => `c_${createHash('sha256').update(seed).digest('hex').slice(0, 12)}`;

export interface ExtractOptions {
  repo: string;
  revision: string;
  /** The document of an earlier revision: ids carry over by manifest name, path, then Git rename following. */
  previous?: ArchitectureDocument | null;
  /** Where blob facts are cached by object id; a second extraction of the same revision reads no blob. */
  cacheDir?: string;
  git?: Git;
  /** GY-4976: the most blobs one call reads; past it the call caches what it read and answers a partial extraction. */
  maxReads?: number;
}

/** Directories that never hold a module the document reads. */
const kept = (path: string) => !path.split('/').slice(0, -1).some(segment => skippedSegment.test(segment));
/** GY-4976: whether a change to this path can change the document; a merge touching none of them maps to the previous revision's. */
export const affectsArchitecture = (path: string) => kept(path) && (posix.basename(path) === 'package.json' || /(^|\/)readme\.md$/i.test(path)
  || (sourcePattern.test(path) && !testPattern.test(path)) || path === 'graphyard.json' || path === 'pnpm-workspace.yaml');

export async function extractArchitecture(options: ExtractOptions & { maxReads: number }): Promise<ArchitectureDocument | PartialExtraction>;
export async function extractArchitecture(options: ExtractOptions): Promise<ArchitectureDocument>;
export async function extractArchitecture(options: ExtractOptions): Promise<ArchitectureDocument | PartialExtraction> {
  const git = options.git ?? defaultGit(options.repo);
  const revision = (await git(['rev-parse', '--verify', '-q', `${options.revision}^{commit}`]).catch(() => { throw new Error(`${options.revision} is not a commit in ${options.repo}`); })).trim();
  const tree = new Map<string, string>();
  for (const entry of (await git(['ls-tree', '-r', '-z', revision])).split('\0')) {
    const match = /^\d+ blob ([a-f0-9]+)\t(.*)$/s.exec(entry);
    if (match) tree.set(utf8(match[2]!), match[1]!);
  }
  const paths = new Set(tree.keys());
  const manifests = [...paths].filter(path => posix.basename(path) === 'package.json' && kept(path));
  const sources = [...paths].filter(path => sourcePattern.test(path) && !testPattern.test(path) && kept(path));
  const readmes = [...paths].filter(path => /(^|\/)readme\.md$/i.test(path) && kept(path));
  const wanted = new Map([...manifests, ...sources, ...readmes, 'graphyard.json', 'pnpm-workspace.yaml'].filter(path => tree.has(path)).map(path => [path, tree.get(path)!]));
  const { facts, stats, remaining } = await readFacts(git, wanted, options.cacheDir, options.maxReads);
  if (remaining) return { schema: 'mainworks.architecture/1', revision, partial: true, stats: { ...stats, blobs_remaining: remaining } };
  const text = (path: string) => tree.has(path) ? (facts(path) as { text: string }).text : undefined;
  const source = (path: string) => facts(path) as SourceFacts;

  const warnings: string[] = [];
  const overrides = readOverrides(text('graphyard.json'), warnings);
  const json = (path: string) => { try { return JSON.parse(text(path) ?? 'null'); } catch { warnings.push(`${path} is not valid JSON; it is read as no manifest`); return null; } };
  const rootManifest = json('package.json');
  const globs = workspaceGlobs(rootManifest, text('pnpm-workspace.yaml'));
  const packages = manifests.map(path => posix.dirname(path)).filter(dir => dir !== '.' && globs.some(glob => globMatches(glob, dir)))
    .map(dir => ({ dir, manifest: json(`${dir}/package.json`) ?? {} })).sort((a, b) => b.dir.length - a.dir.length);
  const byManifest = new Map(packages.filter(entry => typeof entry.manifest.name === 'string').map(entry => [entry.manifest.name as string, entry]));
  const under = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

  // Partition: an override's paths, else the workspace package holding the module, else its source directory.
  interface Draft { name: string; kind: Component['kind']; rule: string; paths: Set<string>; manifest: string | null; modules: string[]; dir: string | null }
  const drafts = new Map<string, Draft>();
  const owner = new Map<string, Draft>();
  const nested = new Set(sources.filter(path => path.split('/').length >= 3).map(path => path.split('/')[0]!));
  for (const path of sources) {
    if (overrides.exclude.some(dir => under(path, dir))) continue;
    const override = overrides.components.find(entry => entry.paths?.some(dir => under(path, dir)));
    const pkg = packages.find(entry => under(path, entry.dir));
    const parts = path.split('/');
    const draft: Omit<Draft, 'modules' | 'paths'> & { path: string } = override?.paths
      ? { name: override.name, kind: override.kind ?? 'module', rule: 'override', path: override.paths.find(dir => under(path, dir))!, manifest: null, dir: null }
      : pkg ? { name: pkg.manifest.name ?? pkg.dir, kind: 'library', rule: 'workspace-package', path: pkg.dir, manifest: pkg.manifest.name ?? null, dir: pkg.dir }
      : parts.length === 1 ? { name: '(root modules)', kind: 'module', rule: 'root-modules', path: '.', manifest: null, dir: '.' }
      : parts.length === 2 && nested.has(parts[0]!) ? { name: `${parts[0]} (root modules)`, kind: 'module', rule: 'root-modules', path: parts[0]!, manifest: null, dir: parts[0]! }
      : parts.length === 2 ? { name: parts[0]!, kind: 'module', rule: 'source-directory', path: parts[0]!, manifest: null, dir: parts[0]! }
      : { name: `${parts[0]}/${parts[1]}`, kind: 'module', rule: 'source-directory', path: `${parts[0]}/${parts[1]}`, manifest: null, dir: `${parts[0]}/${parts[1]}` };
    let entry = drafts.get(draft.name);
    if (!entry) drafts.set(draft.name, entry = { ...draft, paths: new Set(), modules: [] });
    entry.paths.add(draft.path);
    entry.modules.push(path);
    owner.set(path, entry);
  }

  // Links: imports (relative through barrels, bare by manifest name, else an external package), HTTP calls to served routes, workspace: dependencies.
  const externals = new Map<string, Draft>();
  const edges = new Map<string, { from: Draft; to: Draft; kind: Edge['kind']; confidence: Edge['confidence']; evidence: Evidence[] }>();
  const link = (from: Draft, to: Draft, kind: Edge['kind'], confidence: Edge['confidence'], evidence: Evidence[]) => {
    if (from === to) return;
    const key = `${from.name}\0${to.name}\0${kind}\0${confidence}`;
    const edge = edges.get(key) ?? edges.set(key, { from, to, kind, confidence, evidence: [] }).get(key)!;
    edge.evidence.push(...evidence);
  };
  const targets = (file: string, seen = new Set<string>()): Draft[] => {
    if (seen.has(file)) return [];
    seen.add(file);
    const barrel = owner.has(file) ? source(file).reexports : null;
    if (!barrel) return owner.has(file) ? [owner.get(file)!] : [];
    return barrel.flatMap(specifier => { const next = resolveRelativeImport(file, specifier, paths); return next ? targets(next, seen) : []; });
  };
  const routes = [...owner].flatMap(([path, draft]) => source(path).routes.map(route => ({ ...route, file: path, draft })));
  const segments = (path: string) => path.split(/[?#]/)[0]!.replace(/\/+$/, '').split('/');
  const routeMatches = (route: string, call: string) => {
    const [a, b] = [segments(route), segments(call)];
    return a.length === b.length && a.every((part, index) => part === b[index] || part.startsWith(':') || part === '*' || b[index] === ':param');
  };
  for (const [path, from] of owner) {
    const facts = source(path);
    for (const imported of facts.imports) {
      const evidence = [{ path, line: imported.line, text: imported.text }];
      if (/^\.{1,2}\//.test(imported.specifier)) {
        const file = resolveRelativeImport(path, imported.specifier, paths);
        for (const to of new Set(file ? targets(file) : [])) link(from, to, 'import', 'observed', evidence);
        continue;
      }
      const name = packageName(imported.specifier);
      if (!name || imported.specifier.startsWith('node:') || builtins.has(name) || /^[./#~]/.test(name)) continue;
      const pkg = byManifest.get(name);
      const to = pkg ? drafts.get(pkg.manifest.name) : externals.get(name) ?? externals.set(name, { name, kind: 'external', rule: 'external-package', paths: new Set(), manifest: name, modules: [], dir: null }).get(name)!;
      if (to) link(from, to, 'import', 'observed', evidence);
    }
    for (const call of facts.calls) {
      const route = routes.find(entry => routeMatches(entry.path, call.path));
      if (route) link(from, route.draft, 'call', call.inferred ? 'inferred' : 'observed', [{ path, line: call.line, text: call.text }, { path: route.file, line: route.line, text: route.text }]);
    }
  }
  for (const pkg of packages) {
    const from = drafts.get(pkg.manifest.name), manifestText = text(`${pkg.dir}/package.json`) ?? '';
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const [name, range] of Object.entries(pkg.manifest[field] ?? {})) {
        const to = byManifest.has(name) ? drafts.get(name) : undefined;
        if (!from || !to || typeof range !== 'string' || !range.startsWith('workspace:')) continue;
        const offset = manifestText.indexOf(`"${name}"`);
        const line = offset < 0 ? 1 : lineOf(manifestText, offset);
        link(from, to, 'dependency', 'observed', [{ path: `${pkg.dir}/package.json`, line, text: lineText(manifestText, line) }]);
      }
    }
  }

  // Responsibility: override, manifest description, README, barrel or index comment, the most-imported module's comment, then the module names.
  const importedCount = new Map<string, number>();
  for (const [path] of owner) for (const imported of source(path).imports) {
    const file = /^\.{1,2}\//.test(imported.specifier) ? resolveRelativeImport(path, imported.specifier, paths) : null;
    if (file && owner.get(file) !== owner.get(path)) importedCount.set(file, (importedCount.get(file) ?? 0) + 1);
  }
  // `src/store.ts` beside `src/store/` that imports from it is that directory's entry.
  const isSiblingEntry = (path: string) => source(path).imports.some(entry => entry.specifier.startsWith(`./${posix.basename(path).replace(sourcePattern, '')}/`));
  const siblingEntries = (dir: string) => ['ts', 'tsx', 'js'].map(extension => `${dir}.${extension}`).filter(path => owner.has(path) && isSiblingEntry(path));
  const responsibility = (draft: Draft): Component['responsibility'] => {
    const override = overrides.components.find(entry => entry.name === draft.name && entry.responsibility);
    if (override) return { text: override.responsibility!, rule: 'override' };
    const description = draft.dir && draft.rule === 'workspace-package' ? packages.find(entry => entry.dir === draft.dir)?.manifest.description : undefined;
    if (typeof description === 'string' && description.trim()) return { text: description.trim(), rule: 'manifest-description' };
    if (draft.kind === 'external') {
      const ranges = [rootManifest, ...packages.map(entry => entry.manifest)].flatMap(manifest => ['dependencies', 'devDependencies', 'peerDependencies'].map(field => manifest?.[field]?.[draft.name]).filter(Boolean));
      return { text: `Third-party package ${draft.name}${ranges.length ? ` ${ranges[0]}` : ''}.`, rule: 'names' };
    }
    const dir = draft.rule === 'root-modules' ? null : draft.dir;
    const readme = dir ? readmes.find(path => posix.dirname(path) === dir) : undefined;
    const paragraph = readme ? firstSentence((text(readme) ?? '').split(/\n\s*\n/).map(part => part.trim()).find(part => part && !part.startsWith('#') && !part.startsWith('![') && !part.startsWith('[!')) ?? '') : null;
    if (paragraph) return { text: paragraph, rule: 'readme' };
    // A directory's index, or its sibling entry, describes the directory.
    const index = dir ? ['ts', 'tsx', 'js', 'mjs'].flatMap(extension => [`${dir}/index.${extension}`, `${dir}/src/index.${extension}`]) : [];
    const barrel = [...index, ...(dir ? siblingEntries(dir) : [])].find(path => owner.has(path) && source(path).comment);
    if (barrel) return { text: source(barrel).comment!, rule: 'barrel-comment' };
    const commented = draft.modules.filter(path => source(path).comment && !isSiblingEntry(path)).sort((a, b) => (importedCount.get(b) ?? 0) - (importedCount.get(a) ?? 0) || a.localeCompare(b));
    if (commented.length) return { text: source(commented[0]!).comment!, rule: 'module-comment' };
    const names = draft.modules.map(path => posix.basename(path).replace(sourcePattern, ''));
    return { text: `Modules ${names.slice(0, 6).join(', ')}${names.length > 6 ? ` and ${names.length - 6} more` : ''}.`, rule: 'names' };
  };

  // Identity: the previous document's id by manifest name, then by path, then by following Git renames of at least half a component's modules.
  const all = [...drafts.values(), ...externals.values()].sort((a, b) => a.name.localeCompare(b.name));
  const previous = options.previous ?? null;
  const ids = new Map<Draft, string>();
  const retired = [...(previous?.retired ?? [])];
  if (previous) {
    const taken = new Set<string>();
    const claim = (draft: Draft, id: string | undefined) => { if (id && !taken.has(id) && !ids.has(draft)) { ids.set(draft, id); taken.add(id); } };
    for (const draft of all) if (draft.kind === 'external') claim(draft, previous.components.find(entry => entry.kind === 'external' && entry.name === draft.name)?.id);
    for (const draft of all) if (draft.manifest && draft.kind !== 'external') claim(draft, previous.components.find(entry => entry.kind !== 'external' && entry.manifest === draft.manifest)?.id);
    for (const draft of all) if (draft.kind !== 'external') claim(draft, previous.components.find(entry => entry.kind !== 'external' && entry.name === draft.name && entry.rule === draft.rule)?.id);
    const renamed = new Map<string, string>();
    const diff = (await git(['diff', '-M', '--name-status', '-z', previous.revision, revision])).split('\0');
    for (let at = 0; at < diff.length;) {
      const status = diff[at] ?? '';
      if (status.startsWith('R') || status.startsWith('C')) { if (status.startsWith('R')) renamed.set(utf8(diff[at + 1]!), utf8(diff[at + 2]!)); at += 3; }
      else at += status ? 2 : 1;
    }
    const followers = new Map<Draft, { id: string; name: string; count: number }[]>();
    for (const old of previous.components) {
      if (old.kind === 'external' || !old.modules.length) continue;
      const counts = new Map<Draft, number>();
      for (const module of old.modules) {
        const next = owner.get(renamed.get(module) ?? module);
        if (next) counts.set(next, (counts.get(next) ?? 0) + 1);
      }
      const [best, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [];
      if (best && count! * 2 >= old.modules.length) followers.set(best, [...followers.get(best) ?? [], { id: old.id, name: old.name, count: count! }]);
      else if (!taken.has(old.id)) retired.push({ id: old.id, name: old.name, merged_into: null });
    }
    for (const [draft, list] of followers) {
      list.sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
      if (!ids.has(draft)) for (const entry of list) { claim(draft, entry.id); if (ids.has(draft)) break; }
    }
    for (const [draft, list] of followers) for (const entry of list) if (!taken.has(entry.id)) { retired.push({ id: entry.id, name: entry.name, merged_into: ids.get(draft)! }); taken.add(entry.id); }
  }
  const used = new Set([...ids.values(), ...retired.map(entry => entry.id), ...(previous?.components.map(entry => entry.id) ?? [])]);
  for (const draft of all) {
    if (ids.has(draft)) continue;
    let id = draft.kind === 'external' ? `external:${draft.name}` : hashId(draft.name);
    if (used.has(id)) id = hashId(`${draft.name}@${revision}`);
    ids.set(draft, id);
    used.add(id);
  }

  const components: Component[] = all.map(draft => {
    const counted = draft.modules.filter(path => !/\.d\.[cm]?ts$/.test(path) && !/\.min\.[cm]?js$/.test(path) && !source(path).generated);
    return {
      id: ids.get(draft)!, name: draft.name, kind: draft.kind, rule: draft.rule, paths: [...draft.paths].sort(), manifest: draft.manifest, responsibility: responsibility(draft),
      size: { modules: draft.modules.length, lines: counted.reduce((sum, path) => sum + source(path).lines, 0), bytes: counted.reduce((sum, path) => sum + source(path).bytes, 0), excluded: draft.modules.length - counted.length },
      modules: [...draft.modules].sort(),
    };
  });
  return {
    schema: 'mainworks.architecture/1', revision, previous_revision: previous?.revision ?? null, components,
    edges: [...edges.values()].map(edge => ({ from: ids.get(edge.from)!, to: ids.get(edge.to)!, kind: edge.kind, confidence: edge.confidence, evidence: edge.evidence }))
      .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind) || a.confidence.localeCompare(b.confidence)),
    retired, warnings, stats,
  };
}
