import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Work } from '../src/model.js';
import { launchReview } from '../src/reviewer.js';
import { pageShotNames } from '../src/review-page-shots.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { now, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-5244: a product review's page screenshots record a page that did not load in time as a finding
// with its screenshot, instead of failing the whole review. The fixture repository's build writes a
// one-page dashboard that reads its work snapshot from the API as the real one does, into the
// checkout's own dist/; the head's Work page at 1280 px never gets its snapshot, as one page's did
// not on a loaded control plane. The review launcher builds the base tip's and the head's, captures
// every page the diff touches in a real browser (scripts/product-review-pages.mjs, as the launch runs
// it), and the reviewer session's request names the page that did not load beside every screenshot.

const snapshot = `fetch('/api/work-snapshot').then(response => response.json())`;
/** The head's Work page at 1280 px: its work snapshot never answers; every other page reads it as the base tip's does. */
const held = `() => location.hash === '#work' && innerWidth === 1280 ? new Promise(() => {}) : ${snapshot}`;
/** A one-page dashboard: the page is the hash, and it reads "Reading…" until its work snapshot answers. `read` is how the page reads it. */
const dashboard = (read: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mainworks</title></head>
<body><main></main>
<script>
const page = location.hash.slice(1);
document.querySelector('main').textContent = 'Reading ' + page + '…';
const read = ${read};
read().then(() => { document.querySelector('main').textContent = 'Loaded ' + page + ' at ' + innerWidth + ' px'; });
</script></body></html>
`;
/** The fixture repository's build: the dashboard page, written into the checkout's own dist/. */
const build = (read: string) => `import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const dist = fileURLToPath(new URL('dist', import.meta.url));
mkdirSync(dist, { recursive: true });
writeFileSync(dist + '/index.html', ${JSON.stringify(dashboard(read))});
`;

const fx = useProductReviewFixture('product-review-page-not-loaded', {
  files: {
    'README.md': 'Named spec file.\n',
    'package.json': JSON.stringify({ name: 'fixture-dashboard', private: true, type: 'module', scripts: { build: 'node build.mjs' } }, null, 2),
    'build.mjs': build(`() => ${snapshot}`),
  },
  runtimes: ['claude'],
  proof: 'e2e:review-screenshots-shared-dir',
  criterionText: 'The Work page shows its items',
  file: 'web/pages/home.tsx',
  fileStatus: 'added',
  worktreeRoot: 'graphyard',
  async setup({ root, commit }) {
    // The head changes two dashboard pages' own files and the build their screenshots are captured from.
    await mkdir(join(root, 'web/pages'), { recursive: true });
    await writeFile(join(root, 'web/pages/home.tsx'), 'export const home = true;\n');
    await writeFile(join(root, 'web/pages/work.tsx'), 'export const work = true;\n');
    await writeFile(join(root, 'build.mjs'), build(held));
    return { head: commit('head: the Home and Work pages') };
  },
});

/** Run git, node and npm (the builds and the capture) in `cwd`; refuse any other command. */
const runBuild = (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => {
  if (command !== 'git' && command !== 'node' && command !== process.execPath && command !== 'npm') throw new Error(`no ${command} here`);
  const npm = join(dirname(process.execPath), 'npm');
  return execFileSync(command === 'npm' && existsSync(npm) ? npm : command, args, { encoding: 'utf8', cwd: options?.cwd, env: options?.env ?? process.env, timeout: options?.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
};

test('e2e:review-screenshots-shared-dir — a page whose work snapshot never answers is captured as it stood and listed as not loaded, every other page is captured, and the review runs with them', { timeout: 240_000 }, async () => {
  const shaped = fx.item('GY-9592', fx.commits.head);
  const files = ['web/pages/home.tsx', 'web/pages/work.tsx'];
  const work = await fx.insert({ ...shaped, observation: { ...shaped.observation!, files, scopeFiles: files.map(path => ({ path, status: 'added', sha: fx.commits.head, additions: 1, deletions: 0, binary: false })) } } as Work);
  let prompt = '';
  const exec: HeadlessExec = async (_command, args) => { prompt = args.at(-1)!; return `{"verdict": "APPROVE", "body": "Product reviewed head ${fx.commits.head} against base ${fx.base}.", "findings": []}`; };
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runBuild, headless: exec, product: true });
  const record = await fx.settledRecord(launched.review);
  // The review ran, and it is a verdict, not a review that could not run.
  assert.equal(record.verdict?.state, 'APPROVED', JSON.stringify(record));
  assert.equal((await fx.stored(work.id)).productReview?.verdict, 'approved');
  // Its request lists the page and width that did not load, and no other.
  const notLoaded = [...prompt.matchAll(/(?:before|after)-[a-z-]+ at \d+ px did not load its work snapshot within 30 s/g)].map(match => match[0]);
  assert.deepEqual(notLoaded, ['after-work at 1280 px did not load its work snapshot within 30 s'], 'the page and width that did not load are listed, and only that one');
  // Every screenshot is saved, the one that did not load included.
  const directory = /Open and read every pair in (.*?) before judging: /.exec(prompt)?.[1];
  assert.ok(directory, 'the request names where the screenshots are');
  for (const name of pageShotNames(['home', 'work'])) {
    assert.ok(prompt.includes(name), `the request names ${name}`);
    const bytes: Buffer = await readFile(join(directory!, name));
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${name} is a PNG`);
    assert.equal(bytes.readUInt32BE(16), Number(/-(\d+)\.png$/.exec(name)![1]), `${name} is captured at its width`);
  }
  // The page that did not load is captured as it stood; the capture went on to the pages after it.
  const text = async (name: string) => readFile(join(directory!, name), 'utf8');
  assert.match(await text('after-work-1280.txt'), /Reading work/, 'the page that did not load is captured as it stood, still reading');
  assert.match(await text('after-work-390.txt'), /Loaded work at 390 px/, 'the same page at the next width loaded');
  assert.match(await text('after-home-390.txt'), /Loaded home at 390 px/, 'the page after the one that did not load is captured');
  assert.match(await text('before-work-1280.txt'), /Loaded work at 1280 px/, 'the base tip\'s page loaded');
});
