import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildLaunchTests, launchTestFiles } from './helpers/compiled-launch-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const workload = 'tests/capacity-wait-no-wake.test.ts';
const invariant = fileURLToPath(new URL('./smoke-installed-masters-compiled-pinned.test.ts', import.meta.url));

test('unit:smoke-installed-masters-compiled-pinned-pinned — capacity-wait-no-wake is declared on the compiled launch path, a run selecting it compiles its launch graph, and the installed-master pin passes', async () => {
  assert.ok((await launchTestFiles()).includes(workload), `${workload} is not declared in tests/helpers/compiled-launch-tests.d/`);
  const compiled = await buildLaunchTests(await temporaryDirectory('smoke-installed-masters-compiled-pinned-pinned'), [workload]);
  const built = compiled[fileURLToPath(new URL(`../${workload}`, import.meta.url))];
  assert.ok(built, `a run selecting ${workload} compiles nothing: ${JSON.stringify(compiled)}`);
  assert.match(await readFile(built, 'utf8'), /unit:capacity-wait-no-wake/);
  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  const run = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--test', '--test-reporter=tap', invariant], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 0, `${invariant} fails:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /^# pass 1$/m);
  assert.match(run.stdout, /^# fail 0$/m);
});
