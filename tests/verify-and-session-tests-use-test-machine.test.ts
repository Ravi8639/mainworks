import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { delimiter, join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { patchEnv } from './helpers/env.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { shardHosts } from './helpers/shard-hosts.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { warmImageTag, warmLockHash } from '../src/merge-writer/remote-shards.js';
import { runWorkerVerification } from '../src/merge-writer/worker-verification.js';
import { trialHarness } from '../src/merge-writer/trial-container.js';
import { workerVerificationPump } from '../src/daemon/worker-verification.js';
import { heldSlots, slotsDirectoryVariable, verificationEnvironment, writeMachines } from '../src/master/verification-slots.js';
import { lifecycle } from './helpers/work-lifecycle.js';
import { useTestStore } from './helpers/test-store.js';
import { apiOk } from './helpers/api.js';
import type { Engine } from '../src/engine.js';
import type { Work } from '../src/model.js';

// GY-5187: Builder `verify GY-N` runs and Builder sessions' `npm run test:affected` runs use a ready
// test machine when the Lead machine is at or over its cores, and run here below its cores or with no
// free test machine, reporting as before.

const cli = new URL('../bin/graphyard.mjs', import.meta.url).pathname;
const checkout = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const computeHostTests = new URL('./helpers/compute-host-tests.ts', import.meta.url).pathname;
const worker = { id: 'worker', role: 'worker' as const }, operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const };
const credentials = [{ ...worker, token: 'worker-test-token' }, { id: 'host', role: 'coordinator' as const, token: 'host-test-token' }];
let engine: Engine, url = '';
useTestStore('verify-and-session-on-test-machine', { leaseSeconds: 600, principals: [operator, ...credentials], credentials }, ctx => { ({ engine, url } = ctx); engine.gitRunner = null; });

const image = 'mainworks-trial:verify-session-machine', imageDigest = `sha256:${'5187'.repeat(16)}`;
const lockText = JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} });
const build = 'gy-compute@host-a';
const machines = (slots: string, busy: number, hostBusy: number | null) => writeMachines(slots, [
  { name: 'lead', local: true, away: false, cores: 24, busy, celsius: 40 },
  { name: build, away: hostBusy === null, ...(hostBusy === null ? { reason: 'ssh: connect to host host-a port 22: Connection refused' } : {}), cores: 16, busy: hostBusy, celsius: 40 },
]);

async function seedHostImages(docker: string, images: Record<string, string>) {
  await mkdir(docker, { recursive: true });
  await writeFile(join(docker, 'state.json'), JSON.stringify({ images, containers: {} }));
  await writeFile(join(docker, 'images.tsv'), Object.entries(images).map(([k, v]) => `${k}\t${v}\n`).join(''));
  await writeFile(join(docker, 'image_ids.txt'), [...new Set(Object.values(images))].map(v => `${v}\n`).join(''));
}

test('e2e:verification-uses-remote-hosts — verify GY-N runs on a ready test machine at or over cores and here below cores or without a free test machine (GY-5187)', { timeout: 600_000 }, async t => {
  const warmTag = warmImageTag(imageDigest, warmLockHash(lockText), '0'.repeat(40));
  const images = { [image]: imageDigest, [warmTag]: `sha256:${'6187'.repeat(16)}` };
  const hosts = await shardHosts('verify-gy-machine', ['host-a'], images);
  const root = await temporaryDirectory('verify-gy-world', process.cwd());
  const slots = join(root, 'heavy-jobs'), answers = join(hosts.root, 'answers.jsonl');
  mkdirSync(slots, { recursive: true });
  await seedHostImages(hosts.state('host-a'), images);
  const restoreEnv = patchEnv({ [slotsDirectoryVariable]: slots, GRAPHYARD_TRIAL_IMAGE: image, GRAPHYARD_VERIFICATION_POLL_MS: '15' });
  t.after(() => restoreEnv());

  let work = await lifecycle(engine, operator, {
    type: 'chore', title: 'Verify on test machine',
    criteria: [{ id: 'AC-1', text: 'Proof passes on HEAD and fails on base', proofs: ['integration:verify-remote', 'e2e:fixture'] }],
  }, { claim: worker });

  const coordinator = await temporaryDirectory('coordinator', root), branch = `graphyard/${work.key.toLowerCase()}-1`, repository = join(root, 'worker');
  // As in a real repository, the verify record under .graphyard/ stays out of the commits.
  await gitRepo({ root: coordinator, files: { '.gitignore': '.graphyard/\n', 'package.json': JSON.stringify({ name: 'fixture', type: 'module' }), 'package-lock.json': lockText, 'src.mjs': 'export const fixed = false;\n' } });
  git(coordinator, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(coordinator, 'worktree', 'add', '-qb', branch, repository);
  const proofTest = (expectFixed: boolean) => `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { fixed } from '../src.mjs';
test('integration:verify-remote — records where it ran', () => {
  const where = process.cwd().match(/\\/hosts\\/([^/]+)\\/home\\//)?.[1] ?? 'here';
  const holders = readdirSync(${JSON.stringify(slots)}).filter(name => /^slot-\\d+$/.test(name)).flatMap(name => {
    try { const owner = JSON.parse(readFileSync(${JSON.stringify(slots)} + '/' + name + '/owner.json', 'utf8')); return [owner.label + '@' + (owner.host ?? 'here')]; } catch { return []; }
  });
  appendFileSync(${JSON.stringify(answers)}, JSON.stringify({ where, fixed, holders }) + '\\n');
  assert.equal(fixed, ${expectFixed});
});
`;
  mkdirSync(join(repository, 'tests'), { recursive: true });
  await writeFile(join(repository, 'src.mjs'), 'export const fixed = true;\n');
  await writeFile(join(repository, 'tests/verify-remote.test.mjs'), proofTest(true));
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'fix and proof');
  const passingHead = git(repository, 'rev-parse', 'HEAD');
  work = await engine.execute(worker, 'workspace', work.id, { epoch: 1, host: 'test', path: repository, branch }, randomUUID()) as Work;
  const label = `worker verification ${work.key}`;

  const run: ChildRun = (command, args, options = {}) => {
    if (command === 'npm') return '';
    const env = { ...process.env, ...options.env, PATH: `${hosts.bin}:${process.env.PATH}` };
    // Here, the verification runs without the trial container, so its harness paths name this checkout.
    if (command === 'node' && args.some(arg => arg.endsWith('verify.mjs'))) {
      const script = args.at(-1)!;
      writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, checkout));
      return defaultChildRun(command, args.map(arg => arg.replace(trialHarness, checkout)), { ...options, env, wrapper: undefined });
    }
    return defaultChildRun(command, args, { ...options, env });
  };
  const mutate = (path: string, data: unknown) => apiOk(url, 'host-test-token', path, { method: 'POST', body: data });
  const pump = workerVerificationPump(coordinator, () => 'test', mutate, () => root, undefined,
    (repo, item, input, baseBranch, parent, progress, options) => runWorkerVerification(repo, item, input, baseBranch, parent, progress, { ...options, run, image }));
  const pumping = setInterval(() => { void pump().catch(() => {}); }, 50);
  t.after(() => clearInterval(pumping));

  const session = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(name)));
  const readAnswers = async () => (await readFile(answers, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { where: string; fixed: boolean; holders: string[] });
  const runVerify = async (busy: number, hostBusy: number | null) => {
    machines(slots, busy, hostBusy);
    await rm(answers, { force: true });
    const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, GRAPHYARD_URL: url, GRAPHYARD_TOKEN: 'worker-test-token', ...session };
    let stdout = '', status = 0;
    try { stdout = String(await defaultChildRun(process.execPath, [cli, 'verify', work.key], { cwd: repository, env, timeoutMs: 240_000 })); }
    catch (error: any) { status = error.status ?? 1; stdout = String(error.stdout ?? ''); if (!stdout.trim()) throw new Error(`${error.stdout ?? ''}${error.stderr ?? ''}\ngit status: ${git(repository, 'status', '--porcelain')}`); }
    return { status, record: JSON.parse(stdout), ran: await readAnswers() };
  };

  // Above cores (64 on 24) with ready test machine (1 of 16): verify runs HEAD + base exercise on host-a.
  const remote = await runVerify(64, 1);
  assert.equal(remote.status, 0, JSON.stringify(remote.record));
  assert.equal(remote.record.head, passingHead);
  assert.equal(remote.record.ran[0].result, 'pass');
  assert.equal(remote.record.ran[0].exercise?.result, 'fail', 'base exercise ran and failed without the change');
  assert.ok(remote.ran.length >= 2, `expected HEAD and base runs, got ${JSON.stringify(remote.ran)}`);
  assert.deepEqual([...new Set(remote.ran.map(entry => entry.where))], ['host-a'], `above cores verify runs on host-a: ${JSON.stringify(remote.ran)}`);
  assert.ok(remote.ran.every(entry => entry.holders.includes(`${label}@${build}`)), `verify holds the test machine slot while running: ${JSON.stringify(remote.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'slot is released after verify');

  // Below cores (4 on 24): runs here, taking no test machine slot.
  await writeFile(join(repository, 'tests/verify-remote.test.mjs'), proofTest(true) + '// second head\n');
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'second passing head');
  const cool = await runVerify(4, 1);
  assert.equal(cool.status, 0);
  assert.equal(cool.record.ran[0].result, 'pass');
  assert.deepEqual([...new Set(cool.ran.map(entry => entry.where))], ['here'], `below cores verify runs here: ${JSON.stringify(cool.ran)}`);
  assert.ok(cool.ran.every(entry => !entry.holders.some(holder => holder.endsWith(`@${build}`))), 'below cores takes no test machine slot');

  // Above cores with a failing proof on HEAD: runs on host-a, exits non-zero, reports fail, frees slot.
  await writeFile(join(repository, 'tests/verify-remote.test.mjs'), proofTest(false));
  git(repository, 'add', '-A'); git(repository, 'commit', '-qm', 'failing head');
  const failed = await runVerify(64, 1);
  assert.equal(failed.status, 1);
  assert.equal(failed.record.ran[0].result, 'fail');
  assert.deepEqual([...new Set(failed.ran.map(entry => entry.where))], ['host-a'], `failing verify still runs on host-a above cores: ${JSON.stringify(failed.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'slot is released after failing verify');

  // Above cores with test machine full (16 of 16): runs here, taking no test machine slot.
  const full = await runVerify(64, 16);
  assert.equal(full.status, 1);
  assert.equal(full.record.ran[0].result, 'fail');
  assert.deepEqual([...new Set(full.ran.map(entry => entry.where))], ['here'], `with no free test machine verify runs here: ${JSON.stringify(full.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'no slot left held');
});

test('e2e:verification-uses-remote-hosts — Builder session npm run test:affected runs on a ready test machine at or over cores and here below cores or without a free test machine (GY-5187)', { timeout: 600_000 }, async t => {
  const warmTag = warmImageTag(imageDigest, warmLockHash(lockText), '0'.repeat(40));
  const images = { [image]: imageDigest, [warmTag]: `sha256:${'7187'.repeat(16)}` };
  const hosts = await shardHosts('session-affected-machine', ['host-a'], images);
  const root = await temporaryDirectory('session-affected-world', process.cwd());
  const slots = join(root, 'heavy-jobs'), answers = join(hosts.root, 'answers.jsonl');
  mkdirSync(slots, { recursive: true });
  await seedHostImages(hosts.state('host-a'), images);
  const restoreEnv = patchEnv({ [slotsDirectoryVariable]: slots, GRAPHYARD_TRIAL_IMAGE: image });
  t.after(() => restoreEnv());

  const repository = await temporaryDirectory('session-repo', root);
  const runner = `import { readFileSync, readdirSync, appendFileSync } from 'node:fs';
const argv = process.argv.slice(2), at = name => argv[argv.indexOf(name) + 1];
const files = argv.includes('--files-from') ? readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean) : argv.filter(arg => !arg.startsWith('-'));
const where = process.cwd().match(/\\/hosts\\/([^/]+)\\/home\\//)?.[1] ?? 'here';
const holders = readdirSync(${JSON.stringify(slots)}).filter(name => /^slot-\\d+$/.test(name)).flatMap(name => {
  try { const owner = JSON.parse(readFileSync(${JSON.stringify(slots)} + '/' + name + '/owner.json', 'utf8')); return [owner.label + '@' + (owner.host ?? 'here')]; } catch { return []; }
});
let failed = 0;
for (const file of files) {
  const passed = !file.includes('fails'); if (!passed) failed++;
  appendFileSync(${JSON.stringify(answers)}, JSON.stringify({ file, where, holders }) + '\\n');
  if (argv.includes('--durations')) appendFileSync(at('--durations'), JSON.stringify({ file, passed, durationMs: 1 }) + '\\n');
  console.log((passed ? 'ok ' : 'not ok ') + file);
}
process.exit(failed ? 1 : 0);
`;
  const testAffectedScript = `import { runHere, runOnComputeHosts } from ${JSON.stringify(computeHostTests)};
const root = process.cwd(), files = process.argv.slice(2), command = ['node', 'scripts/tests.mjs'];
process.exitCode = await runOnComputeHosts({ root, files, command }) ?? await runHere(root, files, command);
`;
  await gitRepo({
    root: repository,
    files: {
      'package.json': JSON.stringify({ name: 'fixture', type: 'module', scripts: { 'test:affected': 'node --import tsx scripts/test-affected.mjs' } }),
      'package-lock.json': lockText,
      'scripts/tests.mjs': runner,
      'scripts/test-affected.mjs': testAffectedScript,
      'tests/pass.test.ts': 'export const ok = true;\n',
      'tests/fails.test.ts': 'export const ok = false;\n',
    },
  });

  const baseEnv = { ...process.env, PATH: `${hosts.bin}${delimiter}${process.env.PATH}` };
  const sessionEnv = { ...baseEnv, ...verificationEnvironment('acme/app', baseEnv) };

  const runAffected = async (busy: number, hostBusy: number | null, files: string[]) => {
    machines(slots, busy, hostBusy);
    await rm(answers, { force: true });
    let status = 0, out = '';
    try { out = String(await defaultChildRun('npm', ['run', 'test:affected', '--', ...files], { cwd: repository, env: sessionEnv, timeoutMs: 240_000 })); }
    catch (error: any) { status = error.status ?? 1; out = `${error.stdout ?? ''}${error.stderr ?? ''}`; }
    const ran = (await readFile(answers, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { file: string; where: string; holders: string[] });
    return { status, out, ran };
  };

  // Above cores (64 on 24) with ready test machine (1 of 16): test:affected runs on host-a under a host trial slot.
  const remote = await runAffected(64, 1, ['tests/pass.test.ts']);
  assert.equal(remote.status, 0, remote.out);
  assert.match(remote.out, /ok tests\/pass\.test\.ts/);
  assert.deepEqual(remote.ran.map(entry => [entry.file, entry.where]), [['tests/pass.test.ts', 'host-a']], `above cores test:affected runs on host-a: ${JSON.stringify(remote.ran)}\n${remote.out}`);
  assert.ok(remote.ran[0]!.holders.some(holder => holder.endsWith(`@${build}`)), `holds test machine slot while running: ${JSON.stringify(remote.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'slot is released when npm exits');

  // Failing test on host-a propagates exit code 1 and frees slot.
  const failed = await runAffected(64, 1, ['tests/fails.test.ts']);
  assert.equal(failed.status, 1, failed.out);
  assert.match(failed.out, /not ok tests\/fails\.test\.ts/);
  assert.deepEqual(failed.ran.map(entry => [entry.file, entry.where]), [['tests/fails.test.ts', 'host-a']]);
  assert.deepEqual(heldSlots(slots), [], 'slot is released on failure');

  // Below cores (4 on 24): runs here, taking no test machine slot.
  const cool = await runAffected(4, 1, ['tests/pass.test.ts']);
  assert.equal(cool.status, 0, cool.out);
  assert.match(cool.out, /ok tests\/pass\.test\.ts/);
  assert.deepEqual(cool.ran.map(entry => [entry.file, entry.where]), [['tests/pass.test.ts', 'here']], `below cores test:affected runs here: ${JSON.stringify(cool.ran)}`);
  assert.ok(cool.ran[0]!.holders.every(holder => !holder.endsWith(`@${build}`)), 'below cores takes no test machine slot');

  // Above cores with test machine full (16 of 16) or away: runs here, taking no test machine slot.
  const full = await runAffected(64, 16, ['tests/pass.test.ts']);
  assert.equal(full.status, 0, full.out);
  assert.deepEqual(full.ran.map(entry => [entry.file, entry.where]), [['tests/pass.test.ts', 'here']], `with no free test machine test:affected runs here: ${JSON.stringify(full.ran)}`);
  assert.deepEqual(heldSlots(slots), [], 'no slot left held');
});
