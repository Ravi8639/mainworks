// GY-4133: run standalone TypeScript test files in one Node process without tsx's per-file
// transpilation and cold TMPDIR cache cost (esbuild bundles their shared module graph once).
// GY-4733: a module keeps its own source path (import.meta.url and import.meta.dirname), so a test
// that finds the repository from its file runs unchanged, and the suite's data home is the one a
// directly-run test file uses (tests/helpers/temp-dirs.ts), never the real ~/.local/share.
import { build } from 'esbuild';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath, pathToFileURL } from 'node:url';

const files = process.argv.slice(2).map(file => resolve(file));
if (files.length === 0) {
  console.error('usage: node tests/helpers/run-fast.mjs <test-file> [...]');
  process.exit(1);
}

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
if (!process.env.MAINWORKS_DATA_HOME && !process.env.GRAPHYARD_DATA_HOME) process.env.GRAPHYARD_DATA_HOME = join(repoRoot, '.graphyard', 'test-data');
const outdir = mkdtempSync(join(tmpdir(), 'gy-fast-test-'));
// At exit, on every exit path: the settled-run exit below may end the process before the code after the stream.
process.on('exit', () => rmSync(outdir, { recursive: true, force: true }));
symlinkSync(join(repoRoot, 'node_modules'), join(outdir, 'node_modules'));
const outfile = join(outdir, 'bundle.mjs');
await build({
  stdin: {
    contents: files.map(file => `import ${JSON.stringify(file)};`).join('\n'),
    resolveDir: repoRoot,
    loader: 'ts',
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  packages: 'external',
  logLevel: 'warning',
  define: { 'import.meta.url': '__moduleUrl', 'import.meta.dirname': '__moduleDir' },
  plugins: [{ name: 'source-paths', setup(context) {
    context.onLoad({ filter: /\.(ts|mjs|js)$/ }, async ({ path }) => ({
      contents: `const __moduleUrl = ${JSON.stringify(pathToFileURL(path).href)}; const __moduleDir = ${JSON.stringify(dirname(path))};\n${await readFile(path, 'utf8')}`,
      loader: path.endsWith('.ts') ? 'ts' : 'js',
    }));
  } }],
});
const stream = run({ files: [outfile], isolation: 'none' });
// GY-4733: node:test ends its stream only once the event loop drains, so a handle or a child a file leaves
// open holds the process with no word, and a failed run reads as "the command did not finish within 120 s".
// Once every test that started has settled, the process gets lingerMs to run its hooks and exit by itself;
// still alive then, it ends with the run's result. A test that starts again cancels the wait, so a slow
// test is never cut.
const lingerMs = Number(process.env.MAINWORKS_RUN_FAST_LINGER_MS ?? 5_000);
let failed = false, inFlight = 0, settle;
// The children this process leaves (a server, a CLI check), from /proc: ended with it, because one holding the step's pipes holds the step open.
const children = () => { try { return readdirSync('/proc').flatMap(name => { if (!/^\d+$/.test(name)) return []; try { const stat = readFileSync(`/proc/${name}/stat`, 'utf8'); return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) === process.pid ? [Number(name)] : []; } catch { return []; } }); } catch { return []; } };
stream.on('test:start', () => { inFlight++; clearTimeout(settle); });
const settled = () => { if (inFlight > 0 && --inFlight === 0) settle = setTimeout(() => { for (const pid of children()) { try { process.kill(pid, 'SIGKILL'); } catch { /* ended meanwhile */ } } process.exit(failed ? 1 : 0); }, lingerMs).unref(); };
stream.on('test:pass', settled);
stream.on('test:fail', () => { failed = true; settled(); });
stream.on('error', () => { failed = true; });
stream.compose(spec).pipe(process.stdout);
await new Promise(done => stream.on('end', done));
clearTimeout(settle);
if (failed) process.exitCode = 1;
