import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCases } from '../src/e2e/case.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const testsDir = join(root, 'tests');

const MAX_SMOKE_STEPS = 25;

/**
 * Detect hardcoded source/test file line-count budget assertions such as:
 *   const lines = readFileSync('src/...', 'utf8').split('\n').length ...
 *   assert.ok(lines <= 1038, ...)
 * or inline `source.split('\n').length ... <= N`.
 */
function findLineCountGates(source: string): string[] {
  const findings: string[] = [];
  const readsSourceFile = /readFile(?:Sync)?\([^)]*(?:\.\.\/(?:src|web|scripts)\/|['"](?:src|web|scripts)\/|['"][^'"]*\.test\.ts['"]|new URL\([^,]+,\s*(?:directory|import\.meta\.url)\))/.test(source);
  if (!readsSourceFile) return findings;

  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*\/\//.test(line)) continue;
    // Direct inline check: split('\n').length ... <= <digits>
    if (/\.split\(['"`]\\n['"`]\)\.length(?:\s*-\s*1)?\s*<=?\s*\d+/.test(line)) {
      findings.push(`L${i + 1}: ${line.trim()}`);
      continue;
    }
    // Variable check: assert.ok(lines <= <digits>, ...) when file computes lines via split('\n')
    if (/\bassert(?:\.ok)?\(\s*lines\s*<=?\s*\d+/.test(line) && /\.split\(['"`]\\n['"`]\)\.length/.test(source)) {
      findings.push(`L${i + 1}: ${line.trim()}`);
    }
  }
  return findings;
}

test('unit:lean-smoke-and-no-line-count-gates — no test in tests/ enforces a hardcoded source line-count budget (AC-1)', async () => {
  const entries = await readdir(testsDir, { recursive: true });
  const offenders: string[] = [];
  for (const rel of entries) {
    if (!rel.endsWith('.test.ts')) continue;
    if (rel === 'lean-smoke-and-no-line-count-gates.test.ts') continue;
    const source = await readFile(join(testsDir, rel), 'utf8');
    const hits = findLineCountGates(source);
    for (const hit of hits) offenders.push(`tests/${rel}:${hit}`);
  }
  assert.deepEqual(offenders, [], `Found brittle hardcoded line-count gate assertions:\n${offenders.join('\n')}`);

  // Behavioral, export, and prompt-digest assertions remain intact in the cleaned test files.
  const reviewerTest = await readFile(join(testsDir, 'reviewer-size.test.ts'), 'utf8');
  assert.match(reviewerTest, /assert\.deepEqual\(actualDigests, expectedDigests\)/, 'reviewer-size.test.ts keeps prompt-digest assertions');
  const plannerTest = await readFile(join(testsDir, 'planner-prompt-byte-identical.test.ts'), 'utf8');
  assert.match(plannerTest, /assert\.equal\(sha\(plannerPrompt\(input\)\), golden\[name\]/, 'planner-prompt-byte-identical.test.ts keeps prompt-digest assertions');
  const hostsTest = await readFile(join(testsDir, 'hosts-shrink.test.ts'), 'utf8');
  assert.match(hostsTest, /probeHost\('gy-compute@box:2222'/, 'hosts-shrink.test.ts keeps behavioral SSH command assertions');
  const remoteSessionTest = await readFile(join(testsDir, 'remote-session-hosts-helpers.test.ts'), 'utf8');
  assert.match(remoteSessionTest, /spawnSshSession/, 'remote-session-hosts-helpers.test.ts keeps delegation assertions');
  const actionQueueTest = await readFile(join(testsDir, 'action-queue.test.ts'), 'utf8');
  assert.match(actionQueueTest, /assert\.deepEqual\(modules,/, 'action-queue.test.ts keeps dispatch module split assertion');
});

test('unit:lean-smoke-and-no-line-count-gates — e2e/cases/smoke.json + e2e/cases/smoke.d/ stay at or under 25 core platform smoke steps with no inline line-count gates (AC-2)', async () => {
  const cases = await loadCases(root);
  const smoke = cases.find(entry => entry.definition.id === 'smoke');
  assert.ok(smoke, 'smoke case must load from e2e/cases/smoke.json and e2e/cases/smoke.d/');

  const steps = smoke.definition.steps;
  assert.ok(steps.length > 0, 'smoke must contain at least one step');
  assert.ok(
    steps.length <= MAX_SMOKE_STEPS,
    `e2e:smoke has ${steps.length} steps (smoke.json + smoke.d/); expected at most ${MAX_SMOKE_STEPS} core platform smoke steps`,
  );

  // Core served-candidate HTTP health steps must be present.
  const httpPaths = steps.filter(s => s.kind === 'http').map(s => s.path);
  assert.ok(httpPaths.includes('/healthz?ready&strict'), 'smoke must check GET /healthz?ready&strict');
  assert.ok(httpPaths.includes('/healthz'), 'smoke must check GET /healthz');

  // No smoke command step may embed an inline source/test line-count gate.
  const inlineGates = steps
    .filter((s): s is Extract<typeof s, { kind: 'command' }> => s.kind === 'command')
    .filter(s => /split\([^)]*(?:\\n|10)\)[^;]*\.length|lines\s*[<>]=?\s*\d+/.test(s.run))
    .map(s => s.name ?? s.run.slice(0, 80));
  assert.deepEqual(inlineGates, [], `smoke steps must not embed inline line-count gates:\n${inlineGates.join('\n')}`);
});
