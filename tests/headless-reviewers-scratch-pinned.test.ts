import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// A trial checkout is under the runner's temporary root. Confinement replaces system scratch,
// so the model fixture must live in a path the real launch explicitly re-exposes.
test('e2e:headless-reviewers — the complete reviewer workload runs from a temporary checkout', async () => {
  const cwd = await temporaryDirectory('reviewers-scratch-checkout');
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--import', import.meta.resolve('tsx'), '--test', '--test-reporter=tap',
    fileURLToPath(new URL('./headless-reviewers.test.ts', import.meta.url)),
  ], { cwd, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  assert.match(stdout, /# fail 0/);
  assert.match(stdout, /# skipped 0/);
});
