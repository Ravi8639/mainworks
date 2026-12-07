import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { AgentRegistry } from '../src/agent-registry.js';
import { loadMasterConfig, setupMaster } from '../src/master/config.js';
import type { MasterConfig } from '../src/master/profiles.js';
import type { Principal, Work } from '../src/model.js';
import { readReviewLedger, saveReviewerProfile } from '../src/reviewer.js';
import { liveRun } from '../src/runner/registry.js';
import { spawnHeadless } from '../src/headless-session.js';
import { headlessInventory } from '../src/session-inventory.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import type { Store } from '../src/store.js';
import { workFixture } from './helpers/work-fixture.js';
import { stateDirectory } from '../src/install/layout.js';
import { apiOk } from './helpers/api.js';
import { until } from './helpers/until.js';

// GY-5260: every pi reviewer launch failed in confinement with 'execvp .../mise/installs/pi/latest/pi:
// Permission denied', and each failure burned one of the item's review attempts. A runtime reached
// through mise's 'latest' symlink launches by its real folder inside the confinement; a binary the
// confinement cannot start is a launch failure of that runtime on that host, and the same dispatch
// moves the review to another reviewer account without charging the item.

const execFileAsync = promisify(execFile);
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const coordinatorToken = `${coordinator.id}-token-${'x'.repeat(32)}`;
const now = () => new Date().toISOString();
const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
let store: Store, registry: AgentRegistry, masterConfig: MasterConfig, url: string;
let root: string, scratch: string, bin: string, mise: string, elsewhere: string, base: string, head: string;
const homes = new Map<string, string>();

useTestStore('confined-runtime-through-symlink', { credentials: [{ ...coordinator, token: coordinatorToken }], storeOptions: { migrated: true } }, async ctx => {
  ({ store, url } = ctx); ctx.engine.gitRunner = null;
  // Under the checkout: visible inside the confinement, which mounts its own temporary filesystem.
  await mkdir(join(process.cwd(), '.graphyard'), { recursive: true });
  scratch = await temporaryDirectory('confined-runtime-symlink', join(process.cwd(), '.graphyard'));
  const credentials = await temporaryDirectory('credentials', scratch), checkouts = await temporaryDirectory('checkouts', scratch);
  [root, bin, mise, elsewhere] = await Promise.all(['coordinator', 'bin', 'mise', 'elsewhere'].map(label => temporaryDirectory(label, scratch)));
  const { git, head: tip } = await gitRepo({ root, files: { 'README.md': 'Named spec file.' } });
  git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
  git('update-ref', 'refs/remotes/origin/main', tip);
  await writeFile(join(root, 'Dockerfile'), 'FROM scratch\n');
  git('add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'head');
  base = tip; head = git('rev-parse', 'HEAD'); git('checkout', '-q', tip);
  await setupMaster(root, { url, token: coordinatorToken, cliPath: launcher, credentialDirectory: credentials, herdrWorkspace: 'w', run: { worktreeRoot: checkouts } });
  registry = new AgentRegistry(store);
  await saveReviewerProfile(root, { name: 'reviewer', agentName: 'independent-reviewer', kind: 'claude', agentArgs: [] });
  masterConfig = await loadMasterConfig(root);

  // mise's layout: a shim on PATH that cannot run here, and installs/muse/latest a symlink into another directory.
  await mkdir(join(mise, 'shims'));
  await writeFile(join(mise, 'shims', 'muse'), '#!/bin/sh\necho "mise ERROR No version is set for shim: muse" >&2\nexit 1\n', { mode: 0o755 });
  await writeFile(join(mise, 'shims', 'mise'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await mkdir(join(mise, 'installs', 'muse'), { recursive: true });
  await mkdir(join(elsewhere, '1.0', 'bin'), { recursive: true });
  await symlink(join(elsewhere, '1.0'), join(mise, 'installs', 'muse', 'latest'));
});

const stub = (verdict: string) => `#!/bin/sh
for a in "$@"; do
  case "$a" in *MAINWORKS_SHELL_CHECK*) printf '%s\\n' "$MAINWORKS_SHELL_CHECK"; exit 0 ;; esac
  if [ "$a" = "Reply with the single word OK." ]; then printf 'OK\\n'; exit 0; fi
done
{ printf '%s\\n' "$0"; readlink /proc/self/ns/mnt; } > "$RUNTIME_HOME/started.tmp"
mv -f "$RUNTIME_HOME/started.tmp" "$RUNTIME_HOME/started"
printf '%s\\n' '${verdict}'
`;

/** Registry reviewer accounts in order: `muse` runs the binary behind mise's 'latest' symlink, `claude` a plain one on PATH. */
async function configure(entries: { name: string; kind: 'muse' | 'claude' }[]) {
  const verdict = JSON.stringify({ verdict: 'APPROVE', body: `Reviewed head ${head} against base ${base}. AC-1 met.`, findings: [] });
  const accounts = (await registry.document(coordinator)).accounts.filter(account => !entries.some(entry => entry.name === account.name)).map(({ quota, quotaDecision, smoke, unjudged, ...account }) => ({ ...account, enabled: false }));
  const built = await Promise.all(entries.map(async entry => {
    const home = await temporaryDirectory(entry.name, scratch); homes.set(entry.name, home);
    await writeFile(join(home, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-key' } }));
    await writeFile(entry.kind === 'muse' ? join(elsewhere, '1.0', 'bin', 'muse') : join(bin, 'claude'), stub(verdict), { mode: 0o755 });
    const PATH = entry.kind === 'muse' ? `${join(mise, 'shims')}:/usr/bin:/bin` : `${bin}:/usr/bin:/bin`;
    return {
      runtime: { name: entry.name, launch: { kind: entry.kind, args: [], headlessArgs: ['one-task', '--prompt', '{request}'], environment: { PATH, HOME: home, ...(entry.kind === 'muse' ? { MISE_DATA_DIR: mise } : {}) }, homeVariable: 'RUNTIME_HOME', modelFlag: '--model', toolsFlag: '--tools' } },
      account: { enabled: true, maxSessions: null, name: entry.name, runtime: entry.name, model: 'fixture', credential: { host: masterConfig.hostId, home } },
    };
  }));
  accounts.push(...built.map(entry => entry.account));
  await registry.mutate(coordinator, 'apply', { runtimes: built.map(entry => entry.runtime), accounts, models: [{ name: 'fixture', id: 'fixture-model' }],
    roles: [{ name: 'reviewer', accounts: entries.map(entry => entry.name), concurrency: 4, policy: { args: [], tools: ['read'] } }], reason: 'confined runtime through symlink' }, randomUUID());
  await registry.observe(coordinator, { host: masterConfig.hostId, observations: entries.map(entry => ({ account: entry.name, quota: { loggedIn: true, state: 'available' }, smoke: { result: 'pass', reason: null } })) }, randomUUID());
}

const stored = async (id: string) => (await store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
function reviewItem(key: string): Work {
  const candidate = { sha: head, baseSha: base, pr: 7, branch: `graphyard/${key.toLowerCase()}-1`, author: 'graphyard-claude-1' };
  return workFixture({ id: randomUUID(), key, title: `Item ${key}`, priority: 1, criteria: [{ id: 'AC-1', text: 'The image builds', proofs: ['unit:works'] }],
    stage: 'review', revision: 3, createdAt: now(), updatedAt: now(), stageEnteredAt: now(), epoch: 1,
    workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'graphyard-claude-1' }], candidate, submission: { epoch: 1, pr: 7 }, gates: [], implementers: ['graphyard-claude-1'],
    observation: { source: 'control-plane', at: now(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
      files: ['Dockerfile'], scopeFiles: [{ path: 'Dockerfile', status: 'added', sha: head, additions: 1, deletions: 0, binary: false }], baseTip: base, baseTipContained: true } as never });
}

const run = async (command: string, args: string[], options?: { cwd?: string }) => {
  assert.notEqual(command, 'herdr', 'reviews must never call Herdr');
  return (await execFileAsync(command, args, { encoding: 'utf8', cwd: options?.cwd })).stdout;
};

/** One real dispatch cycle launching a confined headless review of `work`; returns its tick, cursor and ledger record. */
async function dispatch(work: Work, config: MasterConfig) {
  const request = { id: randomUUID(), kind: 'review' as const, provider: 'github' as const, reason: 'needs independent review', pr: 7, sha: head, baseSha: base, policyRevision: 1, state: 'requested' as const, requestedAt: now() };
  work.autoDispatch = { review: request, producers: [], history: [] };
  await store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
  const mutate = (path: string, body: unknown) => apiOk(url, coordinatorToken, path, { body });
  const effects = dispatchEffects(root, config, { snapshot: async () => ({ work: [await stored(work.id)], now: now() }), mutate, run, headless: spawnHeadless, coordinatorRoot: root });
  effects.inventory = async () => headlessInventory();
  const cursor = emptyDispatchCursor(config);
  const tick = await runDispatchTick(config, cursor, effects);
  const record = (await readReviewLedger(root)).reviews.find(entry => entry.key === work.key)!;
  assert.ok(record, `the dispatch recorded the review: ${JSON.stringify(tick)}`);
  return { tick, cursor, record, request };
}
const settled = (id: string) => until(async () => {
  const record = (await readReviewLedger(root)).reviews.find(entry => entry.id === id)!;
  return !liveRun(record.agentName) && (record.verdict || record.state !== 'pending') ? record : null;
}, 'review to settle', 20_000, 20);
const started = async (name: string) => { const [path, namespace] = (await readFile(join(homes.get(name)!, 'started'), 'utf8')).split('\n'); return { path, namespace }; };

test('e2e:confined-runtime-through-symlink — a runtime behind mise\'s latest symlink runs inside the confinement from its real folder', async () => {
  await configure([{ name: 'symlinked', kind: 'muse' }]);
  const { record } = await dispatch(reviewItem('GY-9601'), masterConfig);
  assert.equal((await settled(record.id)).verdict?.state, 'APPROVED', 'the review ran and posted its verdict');
  const child = await started('symlinked');
  assert.equal(child.path, join(elsewhere, '1.0', 'bin', 'muse'), 'launched by its real folder, never through installs/muse/latest');
  assert.notEqual(child.namespace, await readlink('/proc/self/ns/mnt'), 'inside the confinement\'s own mount namespace');
});

test('e2e:confined-runtime-through-symlink — a binary the confinement cannot start is a launch failure of its runtime on that host; the same cycle launches another reviewer and the item is not charged', async t => {
  await configure([{ name: 'unstartable', kind: 'muse' }, { name: 'fallback', kind: 'claude' }]);
  // The symlink's target is unreadable inside the confinement: the host still resolves the binary, the confined launch cannot start it.
  const file = join(stateDirectory(root), 'master.json'), saved = await readFile(file, 'utf8');
  await writeFile(file, JSON.stringify({ ...JSON.parse(saved), confinement: { maskPaths: [elsewhere] } }), { mode: 0o600 });
  t.after(() => writeFile(file, saved, { mode: 0o600 }));
  const work = reviewItem('GY-9602');
  const { tick, cursor, record } = await dispatch(work, await loadMasterConfig(root));
  assert.deepEqual(tick.launched.map(entry => entry.work), ['GY-9602'], 'one launch in the cycle');
  assert.deepEqual(tick.refused, [], 'the launch failure is never a refusal counted against the request');
  const done = await settled(record.id);
  assert.equal(done.verdict?.state, 'APPROVED', `another reviewer answered in the same cycle: ${JSON.stringify(done)}`);
  assert.equal(done.headless?.kind, 'claude', 'the review moved to the other reviewer account');
  assert.equal(done.account, 'fallback');
  assert.equal(done.attempt, 1, 'the review is not relaunched as a new attempt');
  await assert.rejects(readFile(join(homes.get('unstartable')!, 'started')), /ENOENT/, 'the unstartable binary never ran');
  assert.ok(await started('fallback'));

  const failed = (await registry.snapshot(masterConfig.hostId)).sessions.filter(session => session.account === 'unstartable');
  assert.equal(failed.length, 1, 'the unstartable runtime was tried once');
  assert.equal(failed[0].host, masterConfig.hostId, 'on this host');
  assert.ok(failed[0].endedAt, 'its session is ended');
  assert.ok(failed[0].endReason?.startsWith(`unstartable: Mainworks confinement: execvp ${join(elsewhere, '1.0', 'bin', 'muse')}`), `recorded as a launch failure of the runtime, naming its binary: ${failed[0].endReason}`);

  assert.deepEqual(cursor.failures, {}, 'no dispatch failure recorded');
  assert.equal((await stored(work.id)).epoch, 1, 'the item\'s attempt count does not grow');
  assert.equal((await readReviewLedger(root)).reviews.filter(entry => entry.key === 'GY-9602').length, 1, 'one review, no failed attempt beside it');
});
