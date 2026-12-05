// GY-4951 (temporary): smoke's wall time and failing steps, serial or parallel, in the trial environment.
import { loadavg, availableParallelism, tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { loadCase } from '../../src/e2e/case.js';
import { keepGoingVariable, runCases, serialStepsVariable } from '../../src/e2e/runner.js';

const mode = process.argv[2] === 'serial' ? 'serial' : 'parallel', root = process.cwd();
const smoke = await loadCase(root, 'e2e/cases/smoke.json');
const before = loadavg()[0]!.toFixed(1), started = Date.now();
const report = await runCases([smoke], { url: process.env.TARGET_URL!, token: process.env.GRAPHYARD_E2E_TOKEN ?? 'trial', root, retries: 0, artifactsDirectory: mkdtempSync(join(tmpdir(), 'measure-')), waitUntil: Infinity,
  hostEnvironment: { ...process.env, [keepGoingVariable]: '1', ...(mode === 'serial' ? { [serialStepsVariable]: '1' } : {}) } });
const outcome = report.cases[0]!, failures = outcome.attemptResults.at(-1)?.failures ?? [];
const line = `MEASURE ${mode}: ${Math.round((Date.now() - started) / 1000)} s, ${outcome.executed}/${smoke.definition.steps.length} steps, load ${before} -> ${loadavg()[0]!.toFixed(1)} on ${availableParallelism()} cores; failing (${failures.length}): ${failures.map(entry => entry.index + 1).join(', ') || 'none'}`;
console.log(line);
console.error(`Error: ${line}`);
process.exit(1);
