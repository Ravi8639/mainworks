import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runGate, type GateRecord } from '../src/batch-gate.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { daemonStateSchema } from '../src/daemon/state.js';
import { criterionProofs, e2eProofsOf, runMergeTrial } from '../src/merge-writer/executor.js';
import { gateTrialKey } from '../src/merge-writer/trial-load.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import type { Work } from '../src/model.js';
import { git } from './helpers/git-repo.js';
import { gateWorld } from './helpers/gate-world.js';
import { mergeGateConfigFixture } from './helpers/merge-writer-cycle.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-5283: on 12-07 the revert of GY-5117 for e2e:smoke ran a merge trial of every test its large
// diff touches for over 1 h 40 min, holding every merge push. The batch gate's revert trial now
// runs only the build and the failing check; the next batch run verifies the reverted tip in full.

const smokeCase = JSON.stringify({
  id: 'smoke', title: 'Home responds', target: 'any', required: true,
  steps: [{ kind: 'http', method: 'GET', path: '/', status: 200 }],
});

const manyTestFiles = Array.from({ length: 10 }, (_, i) => `tests/suite-${i + 1}.test.ts`);

interface RevertObservation {
  builds: number;
  selectorCalls: string[][];
  browserRuns: number;
  testRuns: string[][];
  e2eRuns: string[][];
}

async function revertWorld(label: string, options: {
  e2ePassesOn?: (commit: string, tip: string, verified: string) => boolean;
  testPassesOn?: (commit: string, files: readonly string[], tip: string, verified: string) => boolean;
  buildPassesOn?: (commit: string, tip: string, verified: string) => boolean;
}) {
  const baseFiles: Record<string, string> = {
    'package.json': JSON.stringify({ name: label, type: 'module', scripts: { build: 'node -e 0', test: 'node -e 0', 'test:browser': 'node -e 0' } }),
    'graphyard.json': mergeGateConfigFixture([
      { check: 'browser-tests/', command: 'npm run test:browser', paths: ['web/', 'browser-tests/'] },
      { check: 'test', command: 'node --import tsx tests/helpers/run-tests.ts', selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } },
    ], { top: { gate: { core: ['smoke'] }, e2e: { serve: { command: 'node serve.js', url: 'http://127.0.0.1:4391', readySeconds: 10 } } } }),
    'e2e/cases/smoke.json': smokeCase,
    'web/app.ts': 'export const app = 1;\n',
    'src/core.ts': 'export const core = 1;\n',
    ...Object.fromEntries(manyTestFiles.map(file => [file, `// ${file}\n`])),
  };

  const yard = await gateWorld(label, {
    files: baseFiles,
    change: async land => {
      // First merge a harmless change (GY-1), then a large culprit merge (GY-2) touching web/, src/ and all 10 tests.
      await land.merge('gy-1', 'src/other.ts', 'export const other = 1;\n', 'GY-1: small', 'Merge GY-1: small');
    },
  });

  // Add the large GY-2 merge on pusher touching web/app.ts, src/core.ts, and all 10 test files.
  git(yard.pusher, 'checkout', '-q', '-b', 'gy-2');
  const writePusher = async (rel: string, content: string) => {
    await mkdir(dirname(join(yard.pusher, rel)), { recursive: true });
    await writeFile(join(yard.pusher, rel), content);
  };
  await writePusher('web/app.ts', 'export const app = 2;\n');
  await writePusher('src/core.ts', 'export const core = 2;\n');
  for (const file of manyTestFiles) await writePusher(file, `// ${file} v2\n`);
  git(yard.pusher, 'add', '.');
  git(yard.pusher, 'commit', '-q', '-m', 'GY-2: large change');
  git(yard.pusher, 'checkout', '-q', 'main');
  git(yard.pusher, 'merge', '-q', '--no-ff', '-m', 'Merge GY-2: large change', 'gy-2');
  git(yard.pusher, 'push', '-q', 'origin', 'HEAD:main');
  const tip = git(yard.pusher, 'rev-parse', 'HEAD');
  git(yard.coordinator, 'fetch', '-q', 'origin', 'main');

  const trialBase = await temporaryDirectory(`${label}-trial-base`);
  const state = daemonStateSchema.parse({ version: 1, url: 'https://graphyard.example', repository: yard.repository });
  const work: Work[] = [
    workFixture({ key: 'GY-1', title: 'small', criteria: [{ id: 'AC-1', text: 'works', proofs: ['unit:small'] }], mergeLedger: null }),
    workFixture({ key: 'GY-2', title: 'large change', criteria: [{ id: 'AC-1', text: 'works', proofs: ['unit:large'] }], mergeLedger: null }),
  ];

  const pushes: string[] = [];
  const revertObs: RevertObservation = { builds: 0, selectorCalls: [], browserRuns: 0, testRuns: [], e2eRuns: [] };
  const batchObs: { commits: string[]; e2eRuns: { commit: string; proofs: string[] }[] } = { commits: [], e2eRuns: [] };
  let activeTrial: { commit: string; isRevert: boolean; e2eProofs: string[] } | null = null;

  const run: ChildRun = async (command, args, runOptions) => {
    const uncontained = () => defaultChildRun(command, args, { ...runOptions, wrapper: undefined });
    const ctx = activeTrial;
    if (command === 'npm' && args[0] === 'run' && args[1] === 'build') {
      if (ctx?.isRevert) revertObs.builds++;
      if (ctx && options.buildPassesOn && !options.buildPassesOn(ctx.commit, tip, yard.verified)) {
        const err = Object.assign(new Error('build failed'), { status: 1, stdout: 'tsc: error TS2304', stderr: '' });
        throw err;
      }
      return '';
    }
    if (command === 'npm' && args[0] === 'run' && args[1] === 'test:browser') {
      if (ctx?.isRevert) revertObs.browserRuns++;
      return '';
    }
    if (command === 'npm' && (args[0] === 'ci' || args[0] === 'install')) return '';
    if (command === 'node' && args[0] === 'scripts/select.mjs') {
      const changed = args.slice(1);
      if (ctx?.isRevert) revertObs.selectorCalls.push(changed);
      // Selector returns every test file in the repo whenever any src/ or tests/ file changed.
      return changed.length ? `${manyTestFiles.join('\n')}\n` : '';
    }
    if (command === 'node' && args.includes('tests/helpers/run-tests.ts')) {
      const fromIndex = args.indexOf('--files-from');
      const files = fromIndex >= 0 && args[fromIndex + 1]
        ? (await readFile(args[fromIndex + 1]!, 'utf8')).split('\n').map(line => line.trim()).filter(Boolean)
        : args.slice(args.indexOf('tests/helpers/run-tests.ts') + 1).filter(arg => !arg.startsWith('-'));
      if (ctx?.isRevert) revertObs.testRuns.push(files);
      const passes = !ctx || !options.testPassesOn || options.testPassesOn(ctx.commit, files, tip, yard.verified);
      if (!passes) {
        const lines = files.map((f, i) => `not ok ${i + 1} - ${f}\n  ---\n  failureType: 'testCodeFailure'\n  error: 'failed'\n  ...\n`).join('');
        throw Object.assign(new Error('tests failed'), { status: 1, stdout: `TAP version 13\n${lines}1..${files.length}\n`, stderr: '' });
      }
      return `TAP version 13\n${files.map((f, i) => `ok ${i + 1} - ${f}`).join('\n')}\n1..${files.length}\n`;
    }
    if (command === 'node' && (args.at(-1) ?? '').endsWith('/run.mjs')) {
      const proofs = ctx?.e2eProofs ?? [];
      if (ctx?.isRevert) revertObs.e2eRuns.push(proofs);
      else if (ctx) batchObs.e2eRuns.push({ commit: ctx.commit, proofs });
      const passes = !ctx || !options.e2ePassesOn || options.e2ePassesOn(ctx.commit, tip, yard.verified);
      const entries = proofs.map(proof => passes
        ? { proof, case: proof.slice(4), executed: 1, failed: 0 }
        : { proof, case: proof.slice(4), executed: 1, failed: 1, failingStep: 'GET / returned 500' });
      return `mainworks-verdict:${(runOptions?.input ?? '').trim()} ${JSON.stringify(entries)}\n`;
    }
    return uncontained();
  };

  const reads = yard.reads({
    trial: async (commit, files, item, baseTip, onStep, onTiming, _heads, _share, signal, timeoutMs) => {
      const isRevert = item.key !== gateTrialKey;
      const e2eProofs = e2eProofsOf(item);
      if (!isRevert) batchObs.commits.push(commit);
      activeTrial = { commit, isRevert, e2eProofs };
      try {
        return await runMergeTrial({
          root: yard.coordinator, base: trialBase, mergeSha: commit, changedFiles: [...files],
          proofs: criterionProofs(item), e2eProofs, proofFiles: [],
          key: item.key, reproduce: false, retries: 0,
          remote: { hosts: [] },
          ...(baseTip ? { baseTip } : {}),
          ...(item.boundOnly ? { boundOnly: true } : {}),
          timeoutMs: timeoutMs ?? 30_000, run, signal, onStep, onTiming,
        });
      } finally { activeTrial = null; }
    },
    push: async (sha, baseTip) => {
      git(yard.coordinator, 'push', '-q', `--force-with-lease=main:${baseTip}`, 'origin', `${sha}:refs/heads/main`);
      pushes.push(sha);
      return 'pushed' as const;
    },
    createWork: async () => ({ key: 'GY-99' }),
  }) as MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> };

  const record: GateRecord = yard.bootstrap();
  const ports = { ...batchGatePorts(reads, work, () => record.verified, state), checkpoint: async () => {} };
  return { yard, tip, verified: yard.verified, record, ports, pushes, revertObs, batchObs };
}

test('integration:gate-revert-trial-runs-failing-check — reverting a large diff that broke e2e:smoke trials only the build and e2e:smoke (no test selection or browser suite), pushes it, and the next batch run verifies the reverted tip in full', { timeout: 60_000 }, async () => {
  const w = await revertWorld('revert-smoke-only', {
    // e2e:smoke fails only on tip (GY-2's merge), passes on verified, GY-1, and the revert commit.
    e2ePassesOn: (commit, tip) => commit !== tip,
  });

  const first = await runGate(w.ports, w.record);
  assert.equal(first.outcome, 'reverted', `the culprit revert lands: ${JSON.stringify(first)}`);
  assert.equal(w.pushes.length, 1, 'the revert was pushed');
  const revertSha = (first as { revertSha: string }).revertSha;
  assert.equal(w.revertObs.builds, 1, 'the revert trial ran the build');
  assert.deepEqual(w.revertObs.e2eRuns, [['e2e:smoke']], `the revert trial ran only the failing check e2e:smoke: ${JSON.stringify(w.revertObs)}`);
  assert.deepEqual(w.revertObs.selectorCalls, [], `the revert trial never ran test selection for the large diff: ${JSON.stringify(w.revertObs.selectorCalls)}`);
  assert.deepEqual(w.revertObs.testRuns, [], `the revert trial ran no unit tests from the large diff: ${JSON.stringify(w.revertObs.testRuns)}`);
  assert.equal(w.revertObs.browserRuns, 0, 'the revert trial did not run browser-tests/ from the large diff');

  // The next batch run tests the reverted tip in full and verifies it.
  const second = await runGate(w.ports, w.record);
  assert.equal(second.outcome, 'verified', `the next batch run verifies the reverted tip: ${JSON.stringify(second)}`);
  assert.equal(w.record.verified, revertSha, 'main is now verified at the reverted tip');
  assert.ok(w.batchObs.e2eRuns.some(entry => entry.commit === revertSha && entry.proofs.includes('e2e:smoke')), 'the next batch run tested the reverted tip');
});

test('integration:gate-revert-trial-runs-failing-check — a revert whose trial still fails the failing check is held and not pushed', { timeout: 60_000 }, async () => {
  const w = await revertWorld('revert-still-fails-smoke', {
    // e2e:smoke passes on verified and GY-1, fails on tip AND still fails on the revert commit.
    e2ePassesOn: (commit, tip, verified) => commit === verified || commit === git(w.yard.coordinator, 'rev-parse', `${tip}^1`),
  });

  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'held', `a revert still failing the check is held: ${JSON.stringify(outcome)}`);
  assert.deepEqual(w.pushes, [], 'the failing revert is never pushed');
  assert.equal(git(w.yard.origin, 'rev-parse', 'main'), w.tip, 'main stays at tip');
  assert.deepEqual(w.revertObs.e2eRuns, [['e2e:smoke']], 'the revert trial ran the failing check');
  assert.deepEqual(w.revertObs.selectorCalls, [], 'the revert trial never ran test selection');
  assert.equal(w.revertObs.browserRuns, 0, 'the revert trial did not run browser-tests/');
});

test('integration:gate-revert-trial-runs-failing-check — reverting a large diff that broke build runs only the build (no test selection, browser suite or e2e)', { timeout: 60_000 }, async () => {
  const w = await revertWorld('revert-build-only', {
    e2ePassesOn: () => true,
    buildPassesOn: (commit, tip) => commit !== tip,
  });

  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', `the build-breaking culprit revert lands: ${JSON.stringify(outcome)}`);
  assert.equal(w.pushes.length, 1, 'the revert was pushed');
  assert.equal(w.revertObs.builds, 1, 'the revert trial ran the build');
  assert.deepEqual(w.revertObs.e2eRuns, [], 'a build revert runs no e2e cases');
  assert.deepEqual(w.revertObs.selectorCalls, [], 'a build revert runs no test selection');
  assert.deepEqual(w.revertObs.testRuns, [], 'a build revert runs no unit tests');
  assert.equal(w.revertObs.browserRuns, 0, 'a build revert runs no browser-tests/');
});

test('integration:gate-revert-trial-runs-failing-check — reverting a large diff that broke one test file trials only the build and that test file', { timeout: 60_000 }, async () => {
  const target = manyTestFiles[0]!;
  const w = await revertWorld('revert-single-test', {
    e2ePassesOn: () => true,
    testPassesOn: (commit, files, tip) => commit !== tip || !files.includes(target),
  });
  // Seed an adopted batch whose check is the single failing test file (as a rerun/test-check batch has).
  w.record.inFlight = { tip: w.tip, startedAt: new Date(w.yard.now()).toISOString(), files: ['src/core.ts'], checks: ['build', `test:${target}`], results: {} };

  const outcome = await runGate(w.ports, w.record);
  assert.equal(outcome.outcome, 'reverted', `the test-breaking culprit revert lands: ${JSON.stringify(outcome)}`);
  assert.equal(w.pushes.length, 1, 'the revert was pushed');
  assert.equal(w.revertObs.builds, 1, 'the revert trial ran the build');
  assert.deepEqual(w.revertObs.selectorCalls, [], 'the revert trial never ran test selection');
  assert.deepEqual(w.revertObs.testRuns, [[target]], `the revert trial ran only ${target}: ${JSON.stringify(w.revertObs.testRuns)}`);
  assert.equal(w.revertObs.browserRuns, 0, 'the revert trial did not run browser-tests/');
});
