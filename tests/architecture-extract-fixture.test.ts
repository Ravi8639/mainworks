import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ArchitectureDocument } from '../src/architecture/extract.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { useTestStore } from './helpers/test-store.js';
import { api, apiOk } from './helpers/api.js';
import type { Principal } from '../src/model.js';

// GY-4973: `mainworks architecture` run through the real launcher on a fixture repository shaped like
// Mainworks: src/ directories, root modules with a barrel, web/ pages and components, and tests.
const cli = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const run = promisify(execFile);

// GY-4975: the loop posts the document to the control plane, which answers it unchanged.
const loop = { id: 'loop', role: 'operator-agent', sessionKind: 'ai', scope: { repositories: ['owner/project'], workItems: ['*'] } } as Principal;
const worker: Principal = { id: 'worker-1', role: 'worker' };
const token = (principal: Principal) => `${principal.id}-${'t'.repeat(32)}`;
let url = '';
useTestStore('architecture-extract-fixture', { credentials: [loop, worker].map(principal => ({ ...principal, token: token(principal) })) }, ctx => { ({ url } = ctx); });

test('e2e:architecture-extract-fixture — the architecture command writes the fixture repository’s components and evidence-backed import edges', async () => {
  const repo = await gitRepo({ label: 'architecture-fixture', files: {
    'package.json': `${JSON.stringify({ name: 'fixture', dependencies: { react: '19' } })}\n`,
    'src/model.ts': "// The domain model, split by concern under src/model/.\nexport * from './model/work.js';\n",
    'src/model/work.ts': "/** Work items and their gates. */\nexport type Work = { id: string };\n",
    'src/model/work.test.ts': "import './work.js';\n",
    'src/store/db.ts': "import type { Work } from '../model/work.js';\nexport const save = (work: Work) => work;\n",
    'src/cli.ts': "import { save } from './store/db.js';\nsave({ id: '1' });\n",
    'web/components/home.tsx': "import type { Work } from '../../src/model';\nimport { useState } from 'react';\nexport const Home = (_: Work) => useState(0);\n",
    'web/pages/index.tsx': "import { Home } from '../components/home';\nexport default Home;\n",
    'tests/store.test.ts': "import '../src/store/db.js';\n",
  } });
  const out = join(await temporaryDirectory('architecture-fixture-out'), 'architecture.json');
  const { stdout } = await run(process.execPath, [cli, 'architecture', '--repo', repo.root, '--rev', 'main', '--out', out], { encoding: 'utf8', env: { ...process.env, MAINWORKS_URL: 'http://127.0.0.1:9' } });
  const doc = JSON.parse(await readFile(out, 'utf8')) as ArchitectureDocument;
  assert.match(stdout, /6 components, \d+ edges at [0-9a-f]{12}/);
  assert.equal(doc.schema, 'mainworks.architecture/1');
  assert.equal(doc.revision, repo.head);
  const names = Object.fromEntries(doc.components.map(entry => [entry.name, entry]));
  assert.deepEqual(Object.keys(names).sort(), ['react', 'src (root modules)', 'src/model', 'src/store', 'web/components', 'web/pages']);
  assert.deepEqual(names['src (root modules)']!.modules, ['src/cli.ts', 'src/model.ts']);
  assert.deepEqual(names['src/model']!.modules, ['src/model/work.ts'], 'tests are never modules');
  assert.deepEqual(names['src/model']!.responsibility, { text: 'The domain model, split by concern under src/model/.', rule: 'barrel-comment' });
  const edge = (from: string, to: string) => doc.edges.find(entry => entry.kind === 'import' && entry.from === names[from]!.id && entry.to === names[to]!.id);
  assert.deepEqual(edge('web/components', 'src/model')?.evidence, [{ path: 'web/components/home.tsx', line: 1, text: "import type { Work } from '../../src/model';" }]);
  assert.deepEqual(edge('src/store', 'src/model')?.evidence, [{ path: 'src/store/db.ts', line: 1, text: "import type { Work } from '../model/work.js';" }]);
  assert.deepEqual(edge('web/pages', 'web/components')?.evidence.map(entry => entry.line), [1]);
  assert.ok(edge('src (root modules)', 'src/store'));
  assert.ok(edge('web/components', 'react'));
  assert.ok(!edge('web/components', 'src (root modules)'), 'a barrel is transparent: the edge goes to what it re-exports');
  assert.deepEqual(doc.warnings, []);

  await assert.rejects(run(process.execPath, [cli, 'architecture', '--repo', repo.root, '--rev', 'no-such-revision'], { encoding: 'utf8' }), /no-such-revision/);

  const body = { repository: 'owner/fixture', revision: doc.revision, document: doc };
  assert.equal((await api(url, token(worker), 'architecture/graphs', { body })).status, 403, 'a worker cannot post a graph');
  assert.equal((await apiOk(url, token(loop), 'architecture/graphs', { body })).stored, true);
  assert.equal((await apiOk(url, token(loop), 'architecture/graphs', { body })).stored, false, 'posting the same revision again is idempotent');
  assert.deepEqual((await apiOk(url, token(loop), 'architecture?repository=owner/fixture')).graph, doc, 'components, edges and evidence come back unchanged');
});
