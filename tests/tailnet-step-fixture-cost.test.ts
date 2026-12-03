import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parseStepFile } from '../src/e2e/case.js';
import { hostPassthrough } from '../src/e2e/steps.js';

// GY-4733: smoke's GY-4551 step timed out at 120 s on loaded build machines. Timed on starved cores
// and on the step's real command:
// - each of its two files loaded the server's source graph through tsx and ran full SQL migrations
//   instead of cloning the migrated template;
// - the terminal file's 36 MB message hit quadratic frame buffering in readFrames;
// - the tailnet file ran 4 CLI processes sequentially without NODE_COMPILE_CACHE (spawning 8 Node
//   processes because e2e stepEnvironment stripped NODE_COMPILE_CACHE) and an unreadable git commit
//   on a loaded host triggered bin/mainworks.mjs's 60 s release-handover retry loop twice (120+ s).
test('unit:tailnet-step-fixture-cost — both GY-4551 step files load from the compiled launch bundle, clone the migrated schema, run CLI checks in parallel with compile cache and no handover retry, and read large terminal frames in linear time', async () => {
  for (const name of ['install-reached-only-on-its-tailnet', 'terminal-open-only-to-permitted-roles']) {
    const entry = JSON.parse(await readFile(new URL(`./helpers/compiled-launch-tests.d/${name}.json`, import.meta.url), 'utf8'));
    assert.equal(entry, `tests/${name}.test.ts`, `${name} is declared on the compiled launch path`);
  }
  const runner = await readFile(new URL('./helpers/run-tests.ts', import.meta.url), 'utf8');
  assert.match(runner, /buildLaunchTests\(scratch, selection\.args\)/, 'the runner compiles only the selected launch tests');
  const terminal = await readFile(new URL('../src/server/terminal.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(terminal, /pending = Buffer\.concat\(\[pending, chunk\]\)/, 'readFrames does not recopy everything buffered on every chunk');
  assert.doesNotMatch(terminal, /\.map\(\(byte, index\) => byte \^ mask/, 'readFrames unmasks without a callback per byte');
  assert.ok((hostPassthrough as readonly string[]).includes('NODE_COMPILE_CACHE'), 'e2e command steps inherit NODE_COMPILE_CACHE from the warm image');
  const served = await readFile(new URL('./helpers/served-install.ts', import.meta.url), 'utf8');
  assert.match(served, /withDatabase\(label,\s*\{\s*migrated:\s*true\s*\}\)/, 'servedInstall clones the pre-migrated template database');
  const tailnet = await readFile(new URL('./install-reached-only-on-its-tailnet.test.ts', import.meta.url), 'utf8');
  assert.match(tailnet, /NODE_COMPILE_CACHE/, 'tailnet CLI checks use the in-process compile-cache path');
  assert.match(tailnet, /MAINWORKS_RELEASE_HANDOVER_MS:\s*'0'/, 'tailnet CLI checks never enter a 60 s release-handover retry loop');
  assert.match(tailnet, /Promise\.all/, 'tailnet CLI checks run concurrently');
  const context = await readFile(new URL('../src/cli/context.ts', import.meta.url), 'utf8');
  assert.match(context, /ownRelease\.unreadable/, 'an unreadable CLI checkout is not treated as a release handover');
  const steps = parseStepFile('e2e/cases/smoke.d/GY-4551.json', await readFile(new URL('../e2e/cases/smoke.d/GY-4551.json', import.meta.url), 'utf8'));
  assert.equal(steps.length, 2, 'GY-4551 runs as two separate smoke steps, one per test file');
  const expectedFiles = ['tests/install-reached-only-on-its-tailnet.test.ts', 'tests/terminal-open-only-to-permitted-roles.test.ts'];
  for (const [index, file] of expectedFiles.entries()) {
    const step = steps[index]!;
    assert.equal(step.kind, 'command');
    assert.ok(step.timeoutSeconds <= 120, `step ${index + 1} does not raise the 120 s timeout`);
    assert.ok(step.run.includes(file), `step ${index + 1} runs ${file}`);
    assert.equal(step.run.includes(expectedFiles[1 - index]!), false, `step ${index + 1} runs only ${file}`);
  }
});
