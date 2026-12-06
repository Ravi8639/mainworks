import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

// GY-5051: the post-verify sweep runs e2e:readme-short-contract on main; it failed once the owner's
// factory UI design (GY-4953) landed under docs/design/factory-ui/. Run the case's own command.
const root = new URL('..', import.meta.url);

test('unit:e2e-readme-short-contract-pinned — the readme-short-contract case command passes on this checkout, with the Factory UI design and review captures in docs/', () => {
  const testCase = JSON.parse(readFileSync(new URL('e2e/cases/readme-short-contract.json', root), 'utf8'));
  const [step] = testCase.steps;
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const run = spawnSync('sh', ['-c', step.run], { cwd: root, env, encoding: 'utf8', timeout: step.timeoutSeconds * 1000 });
  assert.equal(run.status, 0, `${step.run} exited ${run.status}:\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /ℹ fail 0/);
});
