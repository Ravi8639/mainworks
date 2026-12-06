import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('unit:planner-wip-cap-read-after-write — the full WIP scenario waits for delayed persistence before reading status', { timeout: 120_000 }, async () => {
  const original = new URL('./planner-global-wip-cap-e2e.test.ts', import.meta.url);
  let source = await readFile(original, 'utf8');
  source = source.replace(/from '(\.[^']+)'/g, (_, path: string) => `from '${new URL(path.replace(/\.js$/, '.ts'), original).href}'`);
  source = source.replace('import { runCycle }', 'import { runCycle as realRunCycle }')
    .replace('import { masterStatusReport }', 'import { masterStatusReport as realMasterStatusReport }')
    .replace('import { gitRepo }', 'import { gitRepo as realGitRepo }')
    .replace('emptyDaemonState, writeDaemonState,', 'emptyDaemonState, writeDaemonState as realWriteDaemonState,');
  // Hold the actual writes outside the cycle, just as background persistence can outlive it.
  // Release on the next turn after repository setup: an unguarded status call always gets there first.
  source += `
let held = true;
let skipWritten = false;
let releaseWrite;
const writeGate = new Promise(resolve => { releaseWrite = resolve; });
async function runCycle(config, state, effects, ...rest) {
  if (!held) return realRunCycle(config, state, effects, ...rest);
  const persist = effects.persist;
  const result = await realRunCycle(config, state, { ...effects, persist: async next => {
    void writeGate.then(() => persist(next));
  } }, ...rest);
  held = false;
  return result;
}
async function gitRepo(options) {
  const repo = await realGitRepo(options);
  setImmediate(() => releaseWrite());
  return repo;
}
async function writeDaemonState(config, state) {
  const skipped = state.planner?.result?.startsWith('Skipped:');
  await realWriteDaemonState(config, state);
  if (skipped) skipWritten = true;
}
async function masterStatusReport(...args) {
  assert.equal(skipWritten, true, 'status must wait until the delayed state write finishes');
  return realMasterStatusReport(...args);
}
`;
  const directory = await temporaryDirectory('planner-wip-read-after-write');
  const probe = join(directory, 'scenario.test.mts');
  await writeFile(probe, source);
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', probe], { encoding: 'utf8', timeout: 110_000, env });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
