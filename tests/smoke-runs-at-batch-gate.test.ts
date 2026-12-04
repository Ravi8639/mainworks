import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bootstrapGate, gateRecordPath, readGateRecord, runGate, servedVerified, writeGateRecord } from '../src/batch-gate.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import { gatePortsFixture } from './helpers/gate-world.js';
import { workFixture } from './helpers/work-fixture.js';
import { loadCase } from '../src/e2e/case.js';
import { deployRecordPath, readDeployRecord } from '../src/deploy-watch.js';
import { noRelease } from '../src/model/release.js';
import { plainStage } from '../src/model/plain-stage.js';
import type { Principal, Work } from '../src/model.js';
import { adminToken, commandCase, cycleUntil, deployPass, git, pipelineWorld, repository, worldLoop, type World } from './helpers/pipeline-world.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4900: the shared smoke case runs once on the merged batch at the batch gate, never in each
// item's merge trial. The real loop over a real plane, remote and trials: an item binding e2e:smoke
// lands on a trial that ran its build, affected tests and other bound case; the gate runs smoke on
// the batch, finds the item that broke it by re-running smoke on the batch's prefixes, and reverts
// that item only; a step already failing on the verified commit reverts nothing and is filed once; a
// merge that adds a smoke step runs smoke in its own trial, and so does the re-land of a revert.

/** The fixture's smoke with two named steps, each of `broken` / `broken-2` failing one; the first logs the commit it runs on. */
const smokeCase = (log: string) => JSON.stringify({ id: 'smoke', title: 'The deploy smoke', target: 'any', required: false, steps: [
  { kind: 'command', name: 'smoke-health', run: `git rev-parse HEAD >> ${log}; test ! -e broken` },
  { kind: 'command', name: 'smoke-second', run: 'test ! -e broken-2' },
] });
const operator: Principal = { id: 'operator', role: 'admin' }, worker: Principal = { id: 'worker', role: 'worker' };
const revertsOf = (world: World) => git(world.origin, 'log', '--format=%s', 'main').split('\n').filter(subject => subject.startsWith('Revert'));
const filed = (world: World, key: string) => world.filings.filter(entry => entry.key === key);

/** The loop's cycles until `done`, failing naming the journal; a head the merge writer refused is an outcome here, not an error. */
async function cycles(loop: ReturnType<typeof worldLoop>, what: string, done: () => boolean | Promise<boolean>) {
  for (const deadline = Date.now() + 90_000; ;) {
    await loop.cycle();
    if (await done()) return;
    if (Date.now() > deadline) assert.fail(`${what}: ${loop.lines.slice(-12).join('\n')}`);
    await sleep(20);
  }
}

/** `item`'s head handed in as a branch of main's tip writing `files` (the claim, workspace and submit of `world.submit`, for an item the loop filed). */
async function handIn(world: World, item: Work, files: Record<string, string>) {
  const branch = `graphyard/reland-${randomUUID().slice(0, 8)}`;
  git(world.checkout, 'fetch', '-q', 'origin', 'main');
  git(world.checkout, 'checkout', '-qb', branch, 'origin/main');
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(world.checkout, path)), { recursive: true }); await writeFile(join(world.checkout, path), content); }
  git(world.checkout, 'add', '-A'); git(world.checkout, 'commit', '-qm', item.title);
  const head = git(world.checkout, 'rev-parse', 'HEAD');
  git(world.checkout, 'checkout', '-q', '--detach');
  let current = (await world.work()).find(entry => entry.id === item.id)!;
  if (!current.ready) current = await world.engine.execute(operator, 'ready', current.id, {}, randomUUID()) as Work;
  current = await world.engine.execute(worker, 'claim', current.id, {}, randomUUID()) as Work;
  await world.engine.execute(worker, 'workspace', current.id, { epoch: current.epoch, host: 'fixture', path: join(world.root, branch), branch }, randomUUID());
  await world.engine.execute(worker, 'submit', current.id, { epoch: current.epoch, head }, randomUUID());
}

test('integration:smoke-runs-at-batch-gate — a merge trial leaves smoke to the gate, which runs it on the batch, bisects its prefixes and reverts only the item that broke it; the re-land\'s trial runs smoke', { timeout: 280_000 }, async () => {
  const log = join(await temporaryDirectory('smoke-runs-at-batch-gate-log'), 'ran');
  const ranAt = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const world = await pipelineWorld('smoke-runs-at-batch-gate', { 'e2e/cases/smoke.json': smokeCase(log) });
  const gateFile = gateRecordPath(world.checkout), gate = () => readGateRecord(gateFile)!;
  try {
    // The rollout serves the base commit, which the daily diagnostics have already measured.
    await writeGateRecord(gateFile, { ...bootstrapGate(repository, world.base), diagnosticsAt: new Date().toISOString() });
    const clean = await world.submit('A clean change binding smoke', { 'clean.txt': 'clean\n' }, { proofs: ['e2e:smoke'] });
    const breaker = await world.submit('A change that breaks smoke', { broken: 'yes\n' }, { proofs: ['e2e:smoke'] });
    const loop = worldLoop(world, { gate: false });

    // AC-1: both trials run the build, the affected tests and the other bound case, never smoke; a change that breaks smoke lands.
    await cycleUntil(loop, 'both changes land with no trial running smoke', async () => (await world.work()).filter(item => [clean.id, breaker.id].includes(item.id)).every(item => item.stage === 'done'));
    const landed = await world.work(), cleanItem = landed.find(item => item.id === clean.id)!, breakerItem = landed.find(item => item.id === breaker.id)!;
    for (const item of [cleanItem, breakerItem]) {
      assert.deepEqual(Object.keys(item.mergeLedger!.trial!.proofs).sort(), ['e2e:fixture', 'unit:declared'], `${item.key}'s trial counts its build-side proofs and its other bound case, and leaves smoke to the gate`);
      assert.deepEqual(item.mergeLedger!.trial!.proofs['e2e:fixture'], { executed: 1, failed: 0 });
    }
    assert.deepEqual(await ranAt(), [], 'no merge trial ran smoke');

    // AC-2: both are merged and wait for the gate; nothing serves them until it verifies a commit holding their merges.
    assert.equal(plainStage(cleanItem, Date.now(), noRelease, { serves: true, commit: world.base, check: null }), 'Merged, not live yet');
    assert.equal(servedVerified(gateFile, repository), world.base, 'the served commit is still the one before the batch');
    assert.equal(await deployPass(world), 'unchanged', 'the deploy watch serves nothing of the unverified batch');

    // AC-3: the gate runs smoke on the batch, again on the verified commit and on the batch's first prefix, and reverts only the breaker.
    const tipBeforeGate = world.main();
    loop.gating(true);
    await cycleUntil(loop, 'the gate reverts the change that broke smoke', () => gate().lastOutcome?.outcome === 'reverted');
    const record = gate();
    assert.equal(record.lastOutcome!.reason, `reverted ${breaker.key} for failing e2e:smoke`);
    assert.deepEqual(record.merges.map(merge => [merge.item, merge.reverted]), [[breaker.key, true]], 'only the breaker is reverted; a landing is recorded as kept when its batch verifies');
    const ran = new Set(await ranAt()), landings = [cleanItem.mergeLedger!.mergeSha!, breakerItem.mergeLedger!.mergeSha!];
    assert.ok(ran.has(world.base), 'smoke ran on the verified commit to judge the failure against it');
    assert.ok(ran.has(world.main()) || landings.some(sha => ran.has(sha)), 'smoke ran on the batch tip');
    assert.ok(landings.some(sha => sha !== tipBeforeGate && ran.has(sha)), `smoke re-ran on a batch prefix: ${[...ran].join(', ')}`);
    assert.equal(revertsOf(world).length, 1, 'one revert lands on main');
    assert.throws(() => git(world.origin, 'cat-file', '-e', `${world.main()}:broken`), 'main no longer holds the breaker\'s change');
    assert.equal(git(world.origin, 'cat-file', '-e', `${world.main()}:clean.txt`), '', 'the clean landing stays');

    // The recut batch passes smoke, so a commit holding the clean change's merge is verified and served: its smoke criterion is met.
    const tip = world.main();
    await cycleUntil(loop, 'the recut batch verifies', () => gate().verified === tip);
    assert.equal(git(world.checkout, 'merge-base', '--is-ancestor', cleanItem.mergeLedger!.mergeSha!, gate().verified!), '', 'the verified commit contains the clean merge');
    assert.deepEqual(gate().merges.map(merge => [merge.item, merge.reverted]), [[breaker.key, true], [clean.key, false]], 'the clean landing is kept');
    assert.equal(await deployPass(world), 'deployed');
    assert.equal(readDeployRecord(deployRecordPath(world.checkout))?.tip, tip);

    // The revert's re-land binds smoke from its head, so its own trial runs smoke: the same breaking change is refused before it merges again.
    const reland = (await world.work()).find(item => item.title.startsWith(`Re-land ${breaker.key}`))!;
    assert.ok(reland, 'the revert filed the re-land');
    assert.ok(reland.criteria.some(criterion => criterion.proofs.includes('e2e:smoke') && /from this head/i.test(criterion.text)), 'the re-land asks for smoke from its head');
    const { trialE2eProofsOf } = await import('../src/merge-writer/executor.js');
    assert.deepEqual(trialE2eProofsOf(reland, []), ['e2e:fixture', 'e2e:smoke'], 'a merge trial of the re-land runs smoke');
    await handIn(world, reland, { broken: 'yes\n' });
    await cycles(loop, 'the re-land\'s trial refuses the unfixed change', async () => (await world.work()).find(item => item.id === reland.id)?.mergeLedger?.state === 'refused');
    const refused = (await world.work()).find(item => item.id === reland.id)!;
    assert.match(refused.mergeLedger!.refusal!.reason, /^trial failed: e2e case smoke: step 1 smoke-health/);
    assert.deepEqual(refused.mergeLedger!.trial!.proofs['e2e:smoke'], { executed: 1, failed: 1 }, 'smoke ran in the re-land\'s own trial');
  } finally { await world.close(); }
});

test('integration:smoke-runs-at-batch-gate — a smoke step already failing on the verified commit reverts nothing and is filed once, and an open flaky item never keeps a batch whose smoke newly fails', { timeout: 280_000 }, async () => {
  const log = join(await temporaryDirectory('smoke-known-red-log'), 'ran');
  // The base commit already fails smoke's second step.
  const world = await pipelineWorld('smoke-known-red', { 'e2e/cases/smoke.json': smokeCase(log), 'broken-2': 'yes\n' });
  const gateFile = gateRecordPath(world.checkout), gate = () => readGateRecord(gateFile)!;
  try {
    await writeGateRecord(gateFile, { ...bootstrapGate(repository, world.base), diagnosticsAt: new Date().toISOString() });
    const flaky = await apiOk(world.url, adminToken, 'work', { key: 'flake:e2e:smoke',
      body: { title: 'Flaky check on main: e2e:smoke', why: 'w', simplest: 's', type: 'bug', criteria: [{ id: 'AC-1', text: 'Deterministic', proofs: ['unit:smoke-pinned', 'e2e:fixture'] }] } }) as { key: string };
    const loop = worldLoop(world, { gate: true });

    // AC-3: the step already fails on the verified commit: nothing is reverted, the batch verifies, and the step is filed once.
    const first = await world.submit('A clean change', { 'first.txt': 'first\n' }, { proofs: ['e2e:smoke'] });
    await cycleUntil(loop, 'the first batch verifies with the step already red', async () => (await world.work()).find(item => item.id === first.id)?.stage === 'done' && gate().verified === world.main());
    assert.equal(gate().lastOutcome?.outcome, 'verified');
    assert.equal(gate().lastOutcome?.reason, null, 'the batch is verified on the known red, not kept as flaky');
    assert.deepEqual(revertsOf(world), [], 'nothing is reverted');
    assert.equal(filed(world, 'known-red:e2e:smoke').length, 1, 'the step is filed');
    assert.ok(gate().filed?.['known-red:e2e:smoke']?.item, 'and its item is recorded');
    assert.equal(gate().flaky?.[flaky.key], undefined, 'the failure is not recorded on the flaky item');

    const second = await world.submit('Another clean change', { 'second.txt': 'second\n' }, { proofs: ['e2e:smoke'] });
    await cycleUntil(loop, 'the second batch verifies', async () => (await world.work()).find(item => item.id === second.id)?.stage === 'done' && gate().verified === world.main());
    assert.equal(filed(world, 'known-red:e2e:smoke').length, 1, 'a step already filed is not filed again');
    assert.deepEqual(revertsOf(world), []);

    // A step the batch breaks, here one ahead of the known one, is new: the culprit is reverted, and the open flaky item keeps nothing.
    const breaking = await world.submit('A change that breaks the first smoke step', { broken: 'yes\n' }, { proofs: ['e2e:smoke'] });
    await cycleUntil(loop, 'the gate reverts the change that broke a new smoke step', () => gate().lastOutcome?.outcome === 'reverted');
    assert.equal(gate().lastOutcome!.reason, `reverted ${breaking.key} for failing e2e:smoke`);
    assert.equal(revertsOf(world).length, 1, 'one revert lands on main');
    assert.equal(gate().flaky?.[flaky.key], undefined, 'the flaky item excuses nothing');
    assert.deepEqual(gate().merges.map(merge => [merge.item, merge.reverted]), [[first.key, false], [second.key, false], [breaking.key, true]], 'only the breaker is reverted');

    // The recut batch fails the known step alone again and verifies: it is not held on a step that already fails on the verified commit.
    const tip = world.main();
    await cycleUntil(loop, 'the recut batch verifies', () => gate().verified === tip);
    assert.equal(gate().held, null);
    assert.equal(filed(world, 'known-red:e2e:smoke').length, 1);
  } finally { await world.close(); }
});

test('integration:smoke-runs-at-batch-gate — a merge that adds a smoke step runs smoke in its own trial', { timeout: 280_000 }, async () => {
  const world = await pipelineWorld('smoke-step-change');
  const loop = worldLoop(world, { gate: false });
  try {
    // AC-4: an added step that fails refuses the item from its own trial, naming the step.
    const failing = await world.submit('A change that adds a failing smoke step', { 'e2e/cases/smoke.d/GY-1.json': JSON.stringify({ kind: 'command', name: 'added-step', run: 'exit 1' }) }, { proofs: ['e2e:smoke'] });
    await cycles(loop, 'the trial refuses the head whose added smoke step fails', async () => (await world.work()).find(item => item.id === failing.id)?.mergeLedger?.state === 'refused');
    const refused = (await world.work()).find(item => item.id === failing.id)!;
    assert.match(refused.mergeLedger!.refusal!.reason, /^trial failed: e2e case smoke: step 2 added-step/);
    assert.deepEqual(refused.mergeLedger!.trial!.proofs['e2e:smoke'], { executed: 1, failed: 1 });

    // An added step that passes lands with smoke counted by its own trial.
    const passing = await world.submit('A change that adds a passing smoke step', { 'e2e/cases/smoke.d/GY-2.json': JSON.stringify({ kind: 'command', name: 'added-passing-step', run: 'true' }) }, { proofs: ['e2e:smoke'] });
    await cycles(loop, 'the head whose added smoke step passes lands', async () => (await world.work()).find(item => item.id === passing.id)?.stage === 'done');
    assert.deepEqual((await world.work()).find(item => item.id === passing.id)!.mergeLedger!.trial!.proofs['e2e:smoke'], { executed: 1, failed: 0 }, 'smoke ran in the item\'s own trial');
  } finally { await world.close(); }
});

test('integration:smoke-runs-at-batch-gate — with smoke left to the gate, a failing bound case and a failing affected test still refuse the item at its trial', { timeout: 280_000 }, async () => {
  const world = await pipelineWorld('smoke-other-refusals', { 'e2e/cases/flaky-case.json': commandCase('flaky-case', 'test ! -e case-broken') });
  const loop = worldLoop(world, { gate: false });
  try {
    const refused = async (item: Work, what: string) => {
      await cycles(loop, what, async () => (await world.work()).find(entry => entry.id === item.id)?.mergeLedger?.state === 'refused');
      const current = (await world.work()).find(entry => entry.id === item.id)!;
      assert.equal(current.stage !== 'done', true, `${item.key} did not land`);
      return current.mergeLedger!.refusal!.reason;
    };
    // AC-1: the other case the item binds still runs in its trial, and its failure refuses the item.
    const boundCase = await world.submit('A change whose bound case fails', { 'case-broken': 'yes\n' }, { proofs: ['e2e:smoke', 'e2e:flaky-case'] });
    assert.match(await refused(boundCase, 'the trial refuses the head whose bound case fails'), /^trial failed: e2e case flaky-case: step 1 flaky-case/);
    // AC-1: the affected tests still run in its trial, and their failure refuses the item.
    const affected = await world.submit('A change whose affected test fails', { 'proof.cjs': "const { test } = require('node:test');\ntest('unit:declared', () => { throw new Error('declared proof fails'); });\n" }, { proofs: ['e2e:smoke'] });
    assert.match(await refused(affected, 'the trial refuses the head whose affected test fails'), /^trial failed: /);
    assert.deepEqual(await world.work().then(items => items.filter(item => item.stage === 'done').map(item => item.key)), [], 'nothing landed');
  } finally { await world.close(); }
});

test('integration:smoke-runs-at-batch-gate — a batch adopted across a restart keeps smoke\'s results and not their steps, so a cached smoke failure runs again before it is judged', async () => {
  // The daemon restarted mid-batch: the adopted record holds smoke failing on the tip, its re-run, the verified commit and a prefix, with no failing step kept.
  const [verified, prefix, tip] = ['a', 'b', 'c'].map(letter => letter.repeat(40)) as [string, string, string];
  const checks = ['e2e:other', 'e2e:smoke'], key = (commit: string, run: readonly string[]) => `${commit} ${[...run].sort().join(' ')}`;
  const landing = (sha: string, before: string, itemKey: string): ServeLanding => ({ sha, before, subject: `Merge ${itemKey}`, item: workFixture({ id: itemKey, key: itemKey, title: itemKey }) });
  const gateAfterRestart = async (steps: Record<string, string | null>) => {
    const record = { ...bootstrapGate(repository, verified), inFlight: { tip, startedAt: new Date().toISOString(), files: ['src/a.ts'], checks, whole: false, results: {
      [key(tip, checks)]: ['e2e:smoke'], [key(tip, ['e2e:smoke'])]: ['e2e:smoke'], [key(verified, ['e2e:smoke'])]: ['e2e:smoke'], [key(prefix, ['e2e:smoke'])]: ['e2e:smoke'],
    } } };
    const seen = { assertions: {}, flaked: new Set<string>(), steps: {} as Record<string, string | null> }, ran: string[] = [], reverted: string[] = [];
    const outcome = await runGate(gatePortsFixture({
      seen, fetch: async () => tip, catalog: async () => ['other', 'smoke'], landings: async () => [landing(prefix, verified, 'GY-1'), landing(tip, prefix, 'GY-2')],
      run: async (commit, run) => { ran.push(key(commit, run)); for (const check of run) seen.steps[`${commit} ${check}`] = check === 'e2e:smoke' ? steps[commit]! : null; return run.filter(check => check === 'e2e:smoke' && steps[commit]); },
      revert: async target => { reverted.push(target.item.key); return { revertSha: 'd'.repeat(40) }; },
    }), record);
    assert.ok(!ran.includes(key(tip, checks)), 'the whole batch run is not repeated');
    return { outcome, reverted };
  };
  // Every commit fails the step already failing on the verified commit: a known red, nothing is reverted.
  const known = await gateAfterRestart({ [verified]: 'step 2 smoke-second: exit 1', [prefix]: 'step 2 smoke-second: exit 1', [tip]: 'step 2 smoke-second: exit 1' });
  assert.equal(known.outcome.outcome, 'verified');
  assert.deepEqual(known.reverted, [], 'a known red step reverts nothing after a restart');
  // The tip's merge newly breaks the first step; the prefix fails only the known step, so its merge is not the culprit.
  const broken = await gateAfterRestart({ [verified]: 'step 2 smoke-second: exit 1', [prefix]: 'step 2 smoke-second: exit 1', [tip]: 'step 1 smoke-health: exit 1' });
  assert.equal(broken.outcome.outcome, 'reverted');
  assert.deepEqual(broken.reverted, ['GY-2'], 'the bisect reverts the merge that broke the new step');
});

test('integration:smoke-runs-at-batch-gate — the create-work-item case carries a step that runs this proof against the candidate', async () => {
  // A feature adds or changes the e2e case its criteria name: the bound proof is a step of create-work-item, so the merge trial and the batch gate run it.
  const { definition } = await loadCase(process.cwd(), 'e2e/cases/create-work-item.json');
  const step = definition.steps.find(entry => entry.kind === 'command' && entry.run.includes('tests/smoke-runs-at-batch-gate.test.ts'));
  assert.ok(step, `create-work-item has ${definition.steps.length} steps and none runs the bound proof`);
  assert.equal(step.kind === 'command' && step.run, "test ! -e tests/smoke-runs-at-batch-gate.test.ts || node --import tsx tests/helpers/run-tests.ts tests/smoke-runs-at-batch-gate.test.ts");
  assert.ok(step.kind === 'command' && (step.timeoutSeconds ?? 0) >= 300, 'the step has time for the real loop it runs');
});

