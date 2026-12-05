import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { mergeWriterIdle, mergeWriterInFlight, mergeWriterReads, mergeWriterStep, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type MergeTrialRun } from '../src/merge-writer/executor.js';
import { findBaseFailureCulprit, type BaseFailure } from '../src/merge-writer/base-failure-revert.js';
import { revertMergeCommit } from '../src/merge-writer/serve-revert.js';
import type { Work } from '../src/model.js';
import type { Cycle } from '../src/daemon/cycle.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { cycleConfig, gitIdentity, iso, ledgerOf, ledgerRow, testStageItem, workLedger, type LedgerRow } from './helpers/merge-writer-cycle.js';
import { admin, closeTemplate, config as executorConfig, effectsFor, ensureTemplate, gitAsync, isolatedFixture, start as executorStart, worker } from './helpers/merge-executor-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-4779: on 12-03 tests/reviewer-size.test.ts went red on main and the base-failure hold then stopped
// every ordinary item for 18+ hours while hand-filed repairs failed in trial. The merge writer now
// answers a base failure itself: it runs the failing tests at main's landings (galloping back to the
// last green one, then bisecting), pushes a revert of the first landing that fails them through its
// normal trial and leased push, and sends the culprit's item back to rework naming the failing test.
// The hold lifts once the revert lands. Every trial below is the writer's real one over a temporary
// repository; only npm's install and build are stood in for.

const own = 'integration:base-failure-reverts-culprit';
before(() => ensureTemplate());
after(() => closeTemplate());
const start = Date.parse('2030-06-01T00:00:00Z');
const sizeTest = 'tests/size.test.ts', brokenFile = 'src/beta.ts';

/** The selector prints each test file that watches a changed file. */
const selector = `const watches = { 'tests/size.test.ts': ['${brokenFile}', 'src/lib.ts', 'tests/size.test.ts', 'package.json'], 'tests/app.test.ts': ['src/app.ts', 'src/lib.ts', 'tests/app.test.ts', 'package.json'] };
for (const [file, sources] of Object.entries(watches)) if (process.argv.slice(2).some(changed => sources.includes(changed))) console.log(file);
`;
/** The runner runs each selected file under node:test's TAP reporter and records what passed. */
const runner = `import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const files = readFileSync(process.argv[process.argv.indexOf('--files-from') + 1], 'utf8').split('\\n').filter(Boolean);
const records = files.map(file => {
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { encoding: 'utf8' });
  process.stdout.write(run.stdout ?? ''); process.stderr.write(run.stderr ?? '');
  return { file, durationMs: 20, passed: run.status === 0 };
});
writeFileSync(process.argv[process.argv.indexOf('--durations') + 1], records.map(record => JSON.stringify(record)).join('\\n') + '\\n');
process.exit(records.some(record => !record.passed) ? 1 : 0);
`;

/** The repository's base commit: a test that fails while src/beta.ts says "broken" (`broken` lands it so at the base), and one that reads src/lib.ts. */
function baseFiles(broken: boolean): Record<string, string> {
  const delivery = { mergeGate: { preMerge: [{ check: 'test', command: 'node scripts/run-tests.mjs', source: 'script', reason: 'fixture', selection: { command: 'node scripts/select.mjs', pattern: '^tests/[\\w./-]+\\.test\\.ts$' } }], perCandidate: [] } };
  return {
    'package.json': JSON.stringify({ name: 'site', private: true, scripts: { build: 'node -e ""', test: 'node scripts/run-tests.mjs' } }),
    'graphyard.json': JSON.stringify({ delivery }),
    'scripts/select.mjs': selector, 'scripts/run-tests.mjs': runner,
    'src/lib.ts': 'export const value = 1;\n', 'src/app.ts': "import { value } from './lib.ts';\nexport const app = value + 1;\n", 'src/alpha.ts': 'export const alpha = 1;\n',
    ...(broken ? { [brokenFile]: 'export const beta = "broken";\n' } : {}),
    'tests/size.test.ts': `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { existsSync, readFileSync } from 'node:fs';\ntest('unit:size — ${brokenFile} never says broken', () => { const file = '${brokenFile}'; assert.ok(!existsSync(file) || !readFileSync(file, 'utf8').includes('broken'), file + ' says broken'); });\n`,
    'tests/app.test.ts': `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { app } from '../src/app.ts';\ntest('unit:app — the app adds one', () => { assert.equal(app, 2); });\n`,
  };
}

/** Local runner for the trials: git keeps the test identity, and npm's install and build are stood in for. */
const run: ChildRun = async (command, args, options) => {
  options = { ...options, wrapper: undefined };
  if (command === 'git') return defaultChildRun(command, args, { ...options, env: { ...process.env, ...gitIdentity, ...options?.env } });
  if (command !== 'npm') return defaultChildRun(command, args, options);
  return '';
};

/** A delivered item whose ledger names its landing: `title`, `criteria` and `why`/`simplest` carry into its re-land. */
function delivered(key: string, title: string, mergeSha: string, at: number, criteria: Work['criteria'] = [{ id: 'AC-1', text: `${title} works`, proofs: ['unit:app'] }]): Work {
  const candidate = { sha: mergeSha, baseSha: 'b'.repeat(40), pr: 1, branch: `graphyard/${key.toLowerCase()}-1`, author: 'worker' };
  return workFixture({ id: `00000000-0000-4000-8000-${key.slice(3).padStart(12, '0')}`, key, title, description: `${title} change`, type: 'feature', priority: 1, criteria,
    candidate, submission: { epoch: 1, pr: 1 }, stage: 'done', createdAt: iso(at), stageEnteredAt: iso(at),
    observation: { source: 'control-plane', candidate, merged: true, mergeSha, files: ['src/app.ts'] } as never,
    gates: ['ready', 'build', 'review'].map(name => ({ name, passed: true, reasons: [] })),
    delivery: { mergedAt: iso(at), mergeSha, authorizationRevision: 1 },
    mergeLedger: ledgerOf(key, [{ kind: 'intent', head: mergeSha, baseTip: 'c'.repeat(40), mergeSha, risk: 'normal', at: iso(at) }, { kind: 'pushed', mergeSha, pushedAt: iso(at) }, { kind: 'reconciled', mergeSha, observedTip: mergeSha }]) });
}

/** A main with three merges past a base — the second lands src/beta.ts and breaks tests/size.test.ts, or with `brokenAtBase` the base already breaks it and the second changes a page — plus two submitted heads on its tip. */
async function world(label: string, brokenAtBase = false) {
  const base = await temporaryDirectory(label);
  const { root: pusher, origin, head: green } = await gitRepo({ root: join(base, 'pusher'), origin: true, files: baseFiles(brokenAtBase) });
  const put = async (files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(pusher, name)), { recursive: true }); writeFileSync(join(pusher, name), text); } git(pusher, 'add', '-A'); };
  const merge = async (key: string, title: string, files: Record<string, string>, at: number) => {
    git(pusher, 'checkout', '-q', '-b', key.toLowerCase());
    await put(files); git(pusher, 'commit', '-q', '-m', `${key}: ${title}`);
    git(pusher, 'checkout', '-q', 'main'); git(pusher, 'merge', '-q', '--no-ff', '-m', `Merge ${key}: ${title}`, key.toLowerCase()); git(pusher, 'push', '-q', 'origin', 'HEAD:main');
    return { sha: git(pusher, 'rev-parse', 'HEAD'), item: delivered(key, title, git(pusher, 'rev-parse', 'HEAD'), at) };
  };
  const first = await merge('GY-3001', 'alpha page', { 'src/alpha.ts': 'export const alpha = 2;\n' }, start - 3_600_000);
  const second = await merge('GY-3002', 'beta page', brokenAtBase ? { 'src/delta.ts': 'export const delta = 4;\n' } : { [brokenFile]: 'export const beta = "broken";\n' }, start - 3_500_000);
  const third = await merge('GY-3003', 'gamma page', { 'src/gamma.ts': 'export const gamma = 3;\n' }, start - 3_400_000);
  const tip = third.sha;
  // GY-3004 changes src/lib.ts, so its trial runs tests/size.test.ts.
  const head = async (key: string, files: Record<string, string>) => {
    git(pusher, 'checkout', '-q', '-b', `graphyard/${key.toLowerCase()}-1`, 'main');
    await put(files); git(pusher, 'commit', '-q', '-m', `${key}: head`); const sha = git(pusher, 'rev-parse', 'HEAD');
    git(pusher, 'push', '-q', 'origin', `graphyard/${key.toLowerCase()}-1`); git(pusher, 'checkout', '-q', 'main');
    // Chores prove nothing new: a feature's or bug's proof must fail on the base tip (GY-2984), which a green base never gives.
    return { ...testStageItem(key, 1, start, { head: sha, baseTip: tip, files: Object.keys(files) }), title: `Item ${key.slice(3)}`, type: 'chore' as const,
      criteria: [{ id: 'AC-1', text: 'The app still adds one', proofs: ['unit:app'] }] };
  };
  // Neither head breaks a test of its own: each adds an export, so its trial's failures are main's.
  const discovering = await head('GY-3004', { 'src/lib.ts': 'export const value = 1;\nexport const other = 0;\n' });
  const queued = await head('GY-3005', { 'src/app.ts': "import { value } from './lib.ts';\nexport const app = value + 1;\nexport const page = 'home';\n" });
  const coordinator = join(base, 'coordinator');
  git(base, 'clone', '-q', origin, coordinator);
  git(coordinator, 'remote', 'set-url', 'origin', origin);
  return { base, origin, pusher, coordinator, green, first, second, third, tip, discovering, queued };
}

const tipOf = (origin: string) => git(origin, 'rev-parse', 'main');
const show = (origin: string, rev: string, path: string) => { try { return git(origin, 'show', `${rev}:${path}`); } catch { return null; } };

type Rework = { key: string; reason: string; revertedBy?: string };

/** The loop over the coordinator checkout: real git, trial, fetch, push and holds; a ledger folded from what the flights record; a capturing rework route. */
function loopOf(yard: Awaited<ReturnType<typeof world>>, work: Work[]) {
  const config = cycleConfig({ repository: 'owner/project', run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });
  const ledger = workLedger(work), rows: LedgerRow[] = [], trials: string[] = [], reworks: Rework[] = [];
  const clock = { now: start };
  const reads = mergeWriterReads(config, yard.coordinator, run, { base: join(yard.base, 'trials'), environment: { PATH: process.env.PATH! }, now: () => clock.now,
    record: async (target, event) => { rows.push(ledgerRow(target.key, event as never)); return ledger.record(target, event as never); } }) as MergeWriterReads & { launchTrialRun?: unknown; adoptTrialRun?: unknown };
  // The flights' trials run in this process, as the serve revert's do.
  delete reads.launchTrialRun; delete reads.adoptTrialRun;
  const trial = reads.trial.bind(reads);
  reads.trial = async (sha, files, item, ...rest) => { trials.push(`${sha.slice(0, 12)} ${files.join(',')}`); return trial(sha, files, item, ...rest); };
  const state = emptyDaemonState(config);
  const effects = loopEffects({ mergeWriter: reads, rework: async (target: Work, reason: string, _binding?: string, revertedBy?: string) => { reworks.push({ key: target.key, reason, revertedBy }); } });
  const performed: unknown[] = [];
  // One trial, one settle of its refusal and the bisect it starts, one settle of the revert: three cycles, each waiting for its flights.
  const step = async () => { for (let cycle = 0; cycle < 3; cycle++) { await mergeWriterStep({ state, effects, now: () => clock.now, snapshot: { work, now: iso(clock.now) }, performed } as unknown as Cycle); await mergeWriterIdle(state); } };
  const ledgerOfKey = (key: string) => work.find(item => item.key === key)!.mergeLedger!;
  const actions = () => Object.values(state.actions).map(action => action.detail);
  return { state, ledger, rows, trials, reworks, clock, step, ledgerOfKey, actions };
}

test(`${own} — the second of three merges breaks a test: the writer reverts it through its trial and push, sends its item back to rework with the test named, and the held heads land`, { timeout: 600_000 }, async () => {
  const yard = await world('base-revert-tests');
  const work: Work[] = [yard.discovering, yard.first.item, yard.second.item, yard.third.item];
  const loop = loopOf(yard, work);

  // GY-3004's trial finds tests/size.test.ts failing on main's tip too: it is refused for the base.
  await loop.step();
  const refusals = loop.ledger.rows.filter(row => row.work === yard.discovering.key && row.kind === 'merge.refused').map(row => row.payload as { reason: string; cause: string });
  assert.equal(refusals[0]?.cause, 'host-fault', JSON.stringify({ rows: loop.ledger.rows, actions: loop.actions(), trials: loop.trials }));
  assert.match(refusals[0]!.reason, /^base failure: tests tests\/size\.test\.ts fail on the base tip/);
  const failureTip = (loop.ledger.rows.find(row => row.work === yard.discovering.key && row.kind === 'merge.intent')!.payload as { baseTip: string }).baseTip;
  assert.equal(failureTip, yard.tip, 'the failure was found on main\'s tip');

  // The writer answered it itself: the second merge's revert is on main, through its own trial, and the first and third merges stay.
  const revert = git(yard.origin, 'rev-list', '--first-parent', '--reverse', `${yard.tip}..main`).split('\n')[0]!;
  assert.ok(revert, `a revert landed on main: ${JSON.stringify({ actions: loop.actions(), trials: loop.trials, baseRevert: loop.state.mergeWriter.baseRevert })}`);
  assert.equal(git(yard.origin, 'rev-parse', `${revert}^`), failureTip, 'the revert sits on the tip whose trial failed');
  assert.equal(git(yard.origin, 'log', '-1', '--format=%s', revert), `Revert "Merge GY-3002: beta page"`);
  assert.match(git(yard.origin, 'log', '-1', '--format=%B', revert), new RegExp(`This reverts commit ${yard.second.sha}\\.`));
  assert.equal(show(yard.origin, revert, brokenFile), null, 'the second merge\'s file came back out');
  assert.equal(show(yard.origin, revert, 'src/alpha.ts'), 'export const alpha = 2;');
  assert.equal(show(yard.origin, revert, 'src/gamma.ts'), 'export const gamma = 3;');
  assert.equal(show(yard.origin, revert, 'src/lib.ts'), 'export const value = 1;', 'no queued head landed with it');
  // The failing test ran at main's landings (galloping back to the green first merge, then bisecting) and at the revert.
  const probed = new Set(loop.trials.filter(line => line.includes(sizeTest)).map(line => line.slice(0, 12)));
  assert.ok(probed.has(yard.first.sha.slice(0, 12)) && probed.has(yard.second.sha.slice(0, 12)) && probed.has(yard.tip.slice(0, 12)), `the gallop stopped at the first merge and the bisect named the second: ${loop.trials.join('\n')}`);
  assert.ok(probed.has(revert.slice(0, 12)), 'the revert went through the writer\'s trial');
  assert.equal(mergeWriterInFlight(loop.state), false);

  // The culprit's own item goes back to rework, naming the failing test and the revert that reopens it; nothing new is filed.
  assert.equal(loop.reworks.length, 1, JSON.stringify(loop.reworks));
  const [rework] = loop.reworks;
  assert.equal(rework!.key, 'GY-3002');
  assert.equal(rework!.revertedBy, revert);
  assert.match(rework!.reason, /tests tests\/size\.test\.ts failed on main's tip/);
  assert.match(rework!.reason, /unit:size — src\/beta\.ts never says broken/);
  assert.match(rework!.reason, new RegExp(revert.slice(0, 12)));
  assert.deepEqual(loop.state.mergeWriter.baseRevert!.answered.map(entry => [entry.culprit, entry.revert?.revertSha, entry.revert?.reworked]), [['GY-3002', revert, true]]);
  assert.ok(loop.actions().some(detail => /Reverted GY-3002's merge .*GY-3002 went back to rework/.test(detail)), loop.actions().join('\n'));

  // The hold lifted with the revert: the head that found the failure is queued again at once (GY-4815) and lands on the green main.
  assert.equal(refusals[1]?.cause, 'stale', JSON.stringify(refusals));
  assert.equal(loop.ledgerOfKey(yard.discovering.key).state, 'reconciled', JSON.stringify(loop.ledger.rows.filter(row => row.work === yard.discovering.key)));
  assert.equal(show(yard.origin, 'main', 'src/lib.ts'), 'export const value = 1;\nexport const other = 0;', 'GY-3004 landed after the revert');

  // A head queued behind it is trialled at once and lands, with no Lead action.
  work.push(yard.queued);
  loop.clock.now += 1000;
  await loop.step();
  assert.equal(loop.ledgerOfKey(yard.queued.key).state, 'reconciled', JSON.stringify(loop.ledger.rows.filter(row => row.work === yard.queued.key)));
  assert.equal(show(yard.origin, 'main', 'src/app.ts'), "import { value } from './lib.ts';\nexport const app = value + 1;\nexport const page = 'home';", 'GY-3005 landed');

  assert.equal(git(yard.origin, 'log', '--first-parent', '--format=%s', `${revert}..main`), 'Merge GY-3005: Item 3005\nMerge GY-3004: Item 3004', 'nothing but the two heads landed after the revert, GY-3004 first');
  assert.equal(loop.reworks.length, 1, 'the culprit went back to rework once');
  assert.equal(loop.state.mergeWriter.baseRevert!.searching, null);
});

test(`${own} — when the test already fails on main's oldest landing, no merge is reverted, no item is sent back, and the hold stays for the repair path`, { timeout: 600_000 }, async () => {
  const yard = await world('base-revert-held', true);
  const work: Work[] = [yard.discovering, yard.first.item, yard.second.item, yard.third.item];
  const loop = loopOf(yard, work);
  await loop.step();
  assert.equal(loop.ledgerOfKey(yard.discovering.key).refusal?.cause, 'host-fault');
  assert.equal(tipOf(yard.origin), yard.tip, 'main is left as it is');
  assert.deepEqual(loop.reworks, []);
  const [answer] = loop.state.mergeWriter.baseRevert!.answered;
  assert.deepEqual([answer?.revert, answer?.culprit], [null, null]);
  assert.match(answer!.reason!, /fail on main's oldest landing \w+ too, so no landing on main turned it red/);
  assert.ok(loop.actions().some(detail => /no revert answers it: .*the hold stays for its repair/.test(detail)), loop.actions().join('\n'));
  // A head queued behind it stays held for a green main, and nothing is bisected again.
  work.push(yard.queued);
  loop.clock.now += 1000;
  const trialsBefore = loop.trials.length;
  await loop.step();
  assert.equal(loop.ledgerOfKey(yard.queued.key) ?? null, null, 'the queued head is not trialled while main is red');
  assert.match(loop.state.mergeWriter.queue.find(entry => entry.key === yard.queued.key)?.waiting ?? '', /^a green main: base failure: tests tests\/size\.test\.ts/);
  assert.equal(loop.trials.length, trialsBefore, 'no second bisect');
  assert.equal(tipOf(yard.origin), yard.tip);
});

test(`${own} — the control plane reopens a delivered item for rework only with a commit on main that reverts its merge`, { timeout: 120_000 }, async () => {
  const fx = await isolatedFixture('base-revert-reopen');
  try {
    // A real delivery: a worker's head, the executor's trial, push and reconcile.
    const head = await fx.commitOn('refs/heads/graphyard/gy-1-1', fx.baseTip, { 'src/app.ts': 'export const value = 1;\n' }, 'change 1');
    const submitted = await fx.submittedItem(1, head);
    const { reads } = fx.fixtureReads();
    const state = emptyDaemonState(executorConfig), now = () => executorStart;
    const effects = effectsFor({ work: async () => [await fx.document(submitted.id)], now, mergeWriter: reads });
    await runCycle(executorConfig, state, effects, now); await mergeWriterIdle(state); await runCycle(executorConfig, state, effects, now);
    const done = await fx.document(submitted.id);
    assert.equal(done.stage, 'done');
    const mergeSha = done.delivery!.mergeSha;
    const rework = (revertedBy: string) => fx.engine.execute(admin, 'rework', done.id, { reason: 'tests tests/app.test.ts failed on main', previousWorkerStopped: true, revertedBy }, randomUUID());

    // A commit on main that reverts nothing of it reopens nothing.
    await assert.rejects(rework(mergeSha), /does not revert GY-\d+'s delivered merge/);
    // The revert, made on main's tip and pushed, reopens it.
    const revert = await revertMergeCommit(args => gitAsync(fx.checkout, ...args), { mergeSha, before: fx.baseTip, baseTip: mergeSha, subject: 'change 1' });
    assert.ok(!('conflict' in revert));
    await assert.rejects(rework(revert.revertSha), /main does not hold \w+ yet/, 'a revert main does not hold yet reopens nothing');
    await gitAsync(fx.checkout, 'push', '-q', 'origin', `${revert.revertSha}:refs/heads/main`);
    await gitAsync(fx.checkout, 'fetch', '-q', 'origin');
    fx.invalidateGitCache();
    const reopened = await rework(revert.revertSha);
    assert.notEqual(reopened.stage, 'done');
    assert.equal(reopened.delivery, undefined);
    assert.equal(reopened.reworkRequested, true);
    assert.deepEqual([reopened.observation?.merged, reopened.observation?.mergeSha], [false, null]);
    assert.equal(reopened.lastRework?.reason, 'tests tests/app.test.ts failed on main');
    // A worker can take it again.
    const pulled = await fx.engine.pullAssignment(worker, { work: done.id }, randomUUID());
    assert.equal(pulled.assigned?.id, done.id, JSON.stringify(pulled.refused));
  } finally { await fx.close(); }
});

/** A main of `count` landings past a green base, each of one file: `Merge GY-N` commits, or what `land` makes of a given index; `answer` is what the trial says at each landing. */
async function history(label: string, count: number, answer: (commit: string, index: number) => 'red' | 'green' | 'throws' | 'no-build', land?: (pusher: string, put: (files: Record<string, string>) => void, index: number) => Promise<string>, baseHasTest = true) {
  const base = await temporaryDirectory(label);
  const { root: pusher, origin, head: green } = await gitRepo({ root: join(base, 'pusher'), origin: true, files: { 'src/lib.ts': 'export const value = 1;\n', ...(baseHasTest ? { [sizeTest]: '// test\n' } : {}) } });
  const put = async (files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(pusher, name)), { recursive: true }); writeFileSync(join(pusher, name), text); } git(pusher, 'add', '-A'); };
  const merge = async (index: number) => {
    const key = `GY-${4000 + index}`;
    git(pusher, 'checkout', '-q', '-b', key.toLowerCase()); await put({ [`src/f${index}.ts`]: `export const f${index} = ${index};\n` }); git(pusher, 'commit', '-q', '-m', `${key}: change ${index}`);
    git(pusher, 'checkout', '-q', 'main'); git(pusher, 'merge', '-q', '--no-ff', '-m', `Merge ${key}: change ${index}`, key.toLowerCase()); git(pusher, 'push', '-q', 'origin', 'HEAD:main');
    return git(pusher, 'rev-parse', 'HEAD');
  };
  const shas: string[] = [];
  for (let index = 1; index <= count; index++) shas.push(land ? await land(pusher, put, index) : await merge(index));
  const coordinator = join(base, 'coordinator');
  git(base, 'clone', '-q', origin, coordinator);
  const probed: string[] = [];
  const trial = async (commit: string): Promise<MergeTrialRun> => {
    probed.push(commit);
    const verdict = answer(commit, shas.indexOf(commit));
    if (verdict === 'throws') throw new Error('the trial host vanished');
    if (verdict === 'no-build') return { build: 'fail', tests: { passed: 0, failed: [], files: 0 }, durationMs: 1, logTail: 'npm ERR! build failed', files: [], proofs: {} } as MergeTrialRun;
    return { build: 'pass', tests: { passed: verdict === 'red' ? 0 : 1, failed: verdict === 'red' ? [sizeTest] : [], files: 1 }, durationMs: 1, logTail: '', files: [sizeTest], proofs: {} } as MergeTrialRun;
  };
  const ports = { git: async (args: readonly string[], _env?: Record<string, string>) => git(coordinator, ...args), trial: async (commit: string) => trial(commit), push: async () => 'rejected' as const };
  const failure: BaseFailure = { tip: shas.at(-1)!, files: [sizeTest], tests: ['unit:size — src/beta.ts never says broken'] };
  const items = shas.map((sha, at) => delivered(`GY-${4001 + at}`, `change ${at + 1}`, sha, start - (at + 1) * 1000));
  return { base, pusher, origin, coordinator, green, shas, items, probed, ports, failure };
}

test(`${own} — the landings since the last green tip are galloped and bisected: the fifth landing back of twelve is named in a handful of probes, and its revert takes exactly its change out`, async () => {
  const yard = await history('base-revert-bisect', 12, (_commit, index) => (index >= 7 ? 'red' : 'green'));
  const steps: string[] = [];
  const found = await findBaseFailureCulprit(yard.ports, yard.failure, yard.items, step => steps.push(step));
  assert.equal(found.outcome, 'culprit', JSON.stringify(found));
  if (found.outcome !== 'culprit') return;
  assert.equal(found.culprit.key, 'GY-4008', 'the oldest landing whose tip fails the test: the fifth back of twelve');
  assert.equal(found.culprit.mergeSha, yard.shas[7]);
  assert.deepEqual(found.culprit.item, yard.items[7]);
  // Newest first: landing 8 is index 3 (the gallop's 1, 2, 4 reach it), landing 9 index 2 passes, and the bisect lands between.
  assert.ok(yard.probed.length <= 9, `gallop and bisect probe few landings: ${yard.probed.length}`);
  assert.ok(steps.some(step => /landing 9 of 12 back/.test(step)), `the gallop's last passing landing is named in its steps: ${steps.join('\n')}`);
  assert.ok(yard.probed.includes(yard.shas[7]!) && yard.probed.includes(yard.shas[6]!), 'the culprit and the last green landing before it were both probed');
  // Its revert, made on main's tip, takes out exactly that landing's file and nothing else.
  const revert = await revertMergeCommit(yard.ports.git, { mergeSha: found.culprit.mergeSha, before: found.culprit.before, baseTip: yard.failure.tip, subject: found.culprit.subject });
  assert.ok(!('conflict' in revert));
  assert.equal(show(yard.coordinator, revert.revertSha, 'src/f8.ts'), null);
  assert.equal(show(yard.coordinator, revert.revertSha, 'src/f7.ts'), 'export const f7 = 7;');
  assert.equal(show(yard.coordinator, revert.revertSha, 'src/f9.ts'), 'export const f9 = 9;');
  assert.equal(git(yard.coordinator, 'rev-parse', `${revert.revertSha}^`), yard.failure.tip, 'the revert sits on the tip');
});

test(`${own} — a head main fast-forwarded to is one landing: the oldest red one is named, and its revert takes out every commit of it`, async () => {
  // Landing 3 is a head of two commits the writer fast-forwarded main to; the ledger's merge sha is the head.
  const yard = await history('base-revert-fast-forward', 5, (_commit, index) => (index >= 2 ? 'red' : 'green'), async (pusher, put, index) => {
    if (index !== 3) { git(pusher, 'checkout', '-q', 'main'); return (await import('node:child_process')).execFileSync('git', ['-C', pusher, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() && (await (async () => { const key = `GY-${4000 + index}`; git(pusher, 'checkout', '-q', '-b', key.toLowerCase()); await put({ [`src/f${index}.ts`]: `export const f${index} = ${index};\n` }); git(pusher, 'commit', '-q', '-m', `${key}: change ${index}`); git(pusher, 'checkout', '-q', 'main'); git(pusher, 'merge', '-q', '--no-ff', '-m', `Merge ${key}: change ${index}`, key.toLowerCase()); git(pusher, 'push', '-q', 'origin', 'HEAD:main'); return git(pusher, 'rev-parse', 'HEAD'); })()); }
    git(pusher, 'checkout', '-q', '-b', 'gy-fast');
    await put({ 'src/f3.ts': 'export const f3 = 3;\n' }); git(pusher, 'commit', '-q', '-m', 'GY-4003: first commit');
    await put({ 'src/f3b.ts': 'export const f3b = 3;\n' }); git(pusher, 'commit', '-q', '-m', 'GY-4003: second commit');
    git(pusher, 'checkout', '-q', 'main'); git(pusher, 'merge', '-q', '--ff-only', 'gy-fast');
    git(pusher, 'push', '-q', 'origin', 'HEAD:main');
    return git(pusher, 'rev-parse', 'HEAD');
  });
  const found = await findBaseFailureCulprit(yard.ports, yard.failure, yard.items);
  assert.equal(found.outcome === 'culprit' && found.culprit.key, 'GY-4003', JSON.stringify(found));
  if (found.outcome !== 'culprit') return;
  assert.equal(found.culprit.mergeSha, yard.shas[2], 'the landing is the head main fast-forwarded to');
  assert.equal(found.culprit.before, yard.shas[1], 'and it starts after the previous landing');
  const revert = await revertMergeCommit(yard.ports.git, { mergeSha: found.culprit.mergeSha, before: found.culprit.before, baseTip: yard.failure.tip, subject: found.culprit.subject });
  assert.ok(!('conflict' in revert));
  assert.equal(show(yard.coordinator, revert.revertSha, 'src/f3.ts'), null);
  assert.equal(show(yard.coordinator, revert.revertSha, 'src/f3b.ts'), null, 'both commits of the head come back out');
  assert.equal(show(yard.coordinator, revert.revertSha, 'src/f2.ts'), 'export const f2 = 2;');
});

test(`${own} — no landing is named when the test fails on main's oldest landing too, or passes on the tip already, or the landing that turns it red names no item, or a revert of it already stands`, async () => {
  const everywhere = await history('base-revert-everywhere', 5, () => 'red');
  const oldest = await findBaseFailureCulprit(everywhere.ports, everywhere.failure, everywhere.items);
  assert.equal(oldest.outcome, 'none');
  if (oldest.outcome === 'none') assert.match(oldest.reason, /fail on main's oldest landing \w+ too, so no landing on main turned it red/);
  assert.ok(everywhere.probed.length <= 4, `the gallop stops at the oldest landing: ${everywhere.probed.length}`);

  const repaired = await history('base-revert-repaired', 5, () => 'green');
  const passes = await findBaseFailureCulprit(repaired.ports, repaired.failure, repaired.items);
  assert.equal(passes.outcome, 'none');
  if (passes.outcome === 'none') assert.match(passes.reason, /passes on main's tip/);
  assert.deepEqual(repaired.probed, [repaired.failure.tip], 'only the tip is tried');

  // A landing no item names (a direct commit the snapshot holds no ledger for): there is nothing to reopen, so nothing is reverted.
  const direct = await history('base-revert-direct', 4, (_commit, index) => (index >= 1 ? 'red' : 'green'), async (pusher, put, index) => {
    if (index === 2) { await put({ 'src/direct.ts': 'export const direct = 1;\n' }); git(pusher, 'commit', '-q', '-m', 'direct: a change with no item'); git(pusher, 'push', '-q', 'origin', 'HEAD:main'); return git(pusher, 'rev-parse', 'HEAD'); }
    const key = `GY-${4000 + index}`;
    git(pusher, 'checkout', '-q', '-b', key.toLowerCase()); await put({ [`src/f${index}.ts`]: `export const f${index} = ${index};\n` }); git(pusher, 'commit', '-q', '-m', `${key}: change ${index}`);
    git(pusher, 'checkout', '-q', 'main'); git(pusher, 'merge', '-q', '--no-ff', '-m', `Merge ${key}: change ${index}`, key.toLowerCase()); git(pusher, 'push', '-q', 'origin', 'HEAD:main');
    return git(pusher, 'rev-parse', 'HEAD');
  });
  const unnamed = await findBaseFailureCulprit(direct.ports, direct.failure, direct.items.filter(item => item.key !== 'GY-4002'));
  assert.equal(unnamed.outcome, 'none', JSON.stringify(unnamed));
  if (unnamed.outcome === 'none') assert.match(unnamed.reason, /names no item \(direct: a change with no item\)/);

  // A merge whose revert already stands is never reverted twice.
  const twice = await history('base-revert-twice', 6, (_commit, index) => (index < 0 || index >= 3 ? 'red' : 'green'));
  const first = await findBaseFailureCulprit(twice.ports, twice.failure, twice.items);
  assert.equal(first.outcome === 'culprit' && first.culprit.key, 'GY-4004');
  if (first.outcome !== 'culprit') return;
  const revert = await revertMergeCommit(twice.ports.git, { mergeSha: first.culprit.mergeSha, before: first.culprit.before, baseTip: twice.failure.tip, subject: first.culprit.subject });
  assert.ok(!('conflict' in revert));
  git(twice.coordinator, 'update-ref', 'refs/remotes/origin/main', revert.revertSha);
  const again = await findBaseFailureCulprit(twice.ports, { ...twice.failure, tip: revert.revertSha }, twice.items);
  assert.equal(again.outcome, 'none', JSON.stringify(again));
  if (again.outcome === 'none') assert.match(again.reason, /GY-4004's merge \w+ is already reverted/);
});

test(`${own} — a probe that reaches no verdict is tried again later, a commit that no longer builds ends the search, and a test missing at a landing cannot fail there`, async () => {
  const vanishing = await history('base-revert-vanishing', 5, (_commit, index) => (index === 3 ? 'throws' : index >= 3 ? 'red' : 'green'));
  const thrown = await findBaseFailureCulprit(vanishing.ports, vanishing.failure, vanishing.items);
  assert.equal(thrown.outcome, 'retry', JSON.stringify(thrown));
  if (thrown.outcome === 'retry') assert.match(thrown.reason, /reached no verdict: the trial host vanished/);

  const unbuilt = await history('base-revert-unbuilt', 5, (_commit, index) => (index === 2 ? 'no-build' : index >= 3 ? 'red' : 'green'));
  const none = await findBaseFailureCulprit(unbuilt.ports, unbuilt.failure, unbuilt.items);
  assert.equal(none.outcome, 'none', JSON.stringify(none));
  if (none.outcome === 'none') assert.match(none.reason, /the build fails at \w+ \(/);

  // The test file exists only from landing 3 on: older landings pass without a trial, so landing 3 is the first red one.
  const added = await history('base-revert-added', 6, () => 'red', async (pusher, put, index) => {
    const key = `GY-${4000 + index}`;
    git(pusher, 'checkout', '-q', '-b', key.toLowerCase());
    await put({ [`src/f${index}.ts`]: `export const f${index} = ${index};\n`, ...(index === 3 ? { [sizeTest]: '// the test arrives\n' } : {}) });
    git(pusher, 'commit', '-q', '-m', `${key}: change ${index}`);
    git(pusher, 'checkout', '-q', 'main'); git(pusher, 'merge', '-q', '--no-ff', '-m', `Merge ${key}: change ${index}`, key.toLowerCase()); git(pusher, 'push', '-q', 'origin', 'HEAD:main');
    return git(pusher, 'rev-parse', 'HEAD');
  }, false);
  const found = await findBaseFailureCulprit(added.ports, added.failure, added.items);
  assert.equal(found.outcome === 'culprit' && found.culprit.key, 'GY-4003', JSON.stringify(found));
  assert.ok(!added.probed.includes(added.shas[0]!) && !added.probed.includes(added.shas[1]!), 'the landings without the test are not tried');
});
