import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { selectFleetSession } from '../src/fleet.js';
import { remoteSessionWords } from '../src/headless-session.js';
import {
  createLoginHomeClient,
  defaultLoginHomeDirs,
  defaultLoginHomeTokenFile,
  ensureLoginHomeTokenFile,
  startLoginHomeServer,
  withBorrowedLogin,
} from '../src/login-home.js';
import { runRemoteSession } from '../src/remote-session.js';
import { defaultChildRun } from '../src/child-runner.js';
import { alignLoopUnit, deployUnitText, loopUnitText } from '../src/install/loop-unit.js';
import { workerLaunchHealth } from '../src/daemon/worker-launch-health.js';
import { runCycle } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { WorkerProfile } from '../src/master/profiles.js';
import { withEnv } from './helpers/env.js';
import { gitRepo } from './helpers/git-repo.js';
import { memoryRegistry } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import { remoteSessionFixture } from './helpers/fake-hosts.js';

const proof = 'unit:one-refresh-lease-per-account';

/** Rotating fake OAuth token server: a second refresh with a stale refresh token voids the entire account. */
async function startRotatingTokenServer(initial: { accessToken: string; refreshToken: string }) {
  let currentAccess = initial.accessToken;
  let currentRefresh = initial.refreshToken;
  const validAccess = new Set([initial.accessToken]);
  let revoked = false;
  let refreshCount = 0;
  let apiCalls = 0;
  let version = 1;

  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.method === 'POST' && req.url === '/api') {
      apiCalls++;
      const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
      if (revoked || !validAccess.has(token)) return send(401, { error: revoked ? 'account revoked' : 'invalid access token' });
      return send(200, { ok: true, token });
    }
    if (req.method === 'POST' && req.url === '/refresh') {
      if (revoked || body.refreshToken !== currentRefresh) {
        revoked = true;
        validAccess.clear();
        return send(401, { error: 'refresh token reused or invalid — account signed out' });
      }
      refreshCount++;
      version++;
      currentAccess = `access-${version}`;
      currentRefresh = `refresh-${version}`;
      validAccess.add(currentAccess);
      return send(200, { accessToken: currentAccess, refreshToken: currentRefresh });
    }
    return send(404, { error: 'not found' });
  });

  const addr = await new Promise<{ port: number }>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address() as { port: number }));
  });
  return {
    url: `http://127.0.0.1:${addr.port}`,
    stats: () => ({ currentAccess, currentRefresh, revoked, refreshCount, apiCalls }),
    close: () => new Promise<void>(done => { srv.closeAllConnections?.(); srv.close(() => done()); }),
  };
}

test(`${proof} — AC-1: three concurrent sessions of one account on two simulated machines with a rotating token server renew only under the one refresh lease`, async () => {
  const dir = await temporaryDirectory('gy-5056-ac1');
  const home = join(dir, 'home');
  const accountHome = join(home, '.coding_agents', 'claude-a');
  await mkdir(accountHome, { recursive: true, mode: 0o700 });
  const initialLogin = { claudeAiOauth: { accessToken: 'access-1', refreshToken: 'refresh-1' } };
  await writeFile(join(accountHome, '.credentials.json'), JSON.stringify(initialLogin), { mode: 0o600 });

  const tokenServer = await startRotatingTokenServer({ accessToken: 'access-1', refreshToken: 'refresh-1' });
  const tokenFile = defaultLoginHomeTokenFile(home);
  const { token: lhToken } = ensureLoginHomeTokenFile(tokenFile);
  const loginHomeSrv = await startLoginHomeServer({
    host: 'lead-a',
    token: lhToken,
    allowedHomes: [accountHome],
    leaseTtlMs: 30_000,
  });

  const repo = await gitRepo({ label: 'gy-5056-ac1-repo', files: { 'README.md': 'hello\n' } });
  const cli = join(dir, 'fake-cli.mjs');
  await writeFile(cli, '#!/usr/bin/env node\n', { mode: 0o755 });

  // Fake runtime executed by both local Lead and simulated build-machine sessions:
  // 1. Authenticates against the rotating token server.
  // 2. Signals readiness and waits for all 3 sessions to be concurrent.
  // 3. Attempts to refresh if a refreshToken is present; otherwise tries to poison its local copy.
  // 4. Authenticates again to confirm no session failed auth.
  const barrierDir = join(dir, 'barrier');
  await mkdir(barrierDir, { recursive: true });
  const runtimeScript = join(dir, 'fake-claude.mjs');
  await writeFile(runtimeScript, `import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const credPath = join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json');
const serverUrl = process.env.TOKEN_SERVER_URL;
const barrierDir = process.env.BARRIER_DIR;
const sessionTag = process.env.SESSION_TAG;
const cred = JSON.parse(readFileSync(credPath, 'utf8'));
const oauth = cred.claudeAiOauth ?? {};

const callApi = async (tok) => {
  const res = await fetch(serverUrl + '/api', { method: 'POST', headers: { Authorization: 'Bearer ' + tok } });
  if (!res.ok) throw new Error(sessionTag + ' /api failed: ' + res.status + ' ' + await res.text());
};

await callApi(oauth.accessToken);
writeFileSync(join(barrierDir, sessionTag + '.ready'), '1');
const deadline = Date.now() + 15000;
while (readdirSync(barrierDir).filter(f => f.endsWith('.ready')).length < 3) {
  if (Date.now() > deadline) throw new Error(sessionTag + ' timed out waiting for 3 concurrent sessions');
  await new Promise(r => setTimeout(r, 20));
}

if (oauth.refreshToken) {
  const res = await fetch(serverUrl + '/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: oauth.refreshToken }),
  });
  if (!res.ok) throw new Error(sessionTag + ' /refresh failed: ' + res.status + ' ' + await res.text());
  const next = await res.json();
  writeFileSync(credPath, JSON.stringify({ claudeAiOauth: next }), { mode: 0o600 });
  await callApi(next.accessToken);
} else {
  // Non-lease-holder tries to write a stale/poisoned login to its own copy; it must never reach disk.
  writeFileSync(credPath, JSON.stringify({ claudeAiOauth: { accessToken: 'poisoned-' + sessionTag, refreshToken: 'poisoned-refresh' } }), { mode: 0o600 });
  await callApi(oauth.accessToken);
}
`, { mode: 0o755 });

  try {
    // Default install: NO registry.loginHome and NO config.loginHome!
    const mem = memoryRegistry();
    mem.mutate('apply', {
      runtimes: [{ name: 'claude', launch: { kind: 'claude', args: [], environment: {}, homeVariable: 'CLAUDE_CONFIG_DIR', modelFlag: '--model', login: null, loginFile: '.credentials.json' } }],
      models: [{ name: 'opus', id: 'claude-opus-4-6' }],
      accounts: [{ name: 'claude-a', runtime: 'claude', model: 'opus', maxSessions: 4, credential: { host: 'lead-a', home: accountHome } }],
      roles: [{ name: 'worker', accounts: ['claude-a'], concurrency: 4 }],
      reason: 'default single-lead install without loginHome configuration',
    });
    const probe = { registry: mem.client, quota: false, cacheMs: 0 } as const;

    await withEnv({ HOME: home, MAINWORKS_LOGIN_HOME_URL: loginHomeSrv.url }, async () => {
      // Select 3 concurrent sessions on lead-a with NO owner loginHome config.
      const s1 = (await selectFleetSession({ credentialFile: tokenFile, hostId: 'lead-a' }, 'worker', { name: 'w1' }, probe))!;
      const s2 = (await selectFleetSession({ credentialFile: tokenFile, hostId: 'lead-a' }, 'worker', { name: 'w2' }, probe))!;
      const s3 = (await selectFleetSession({ credentialFile: tokenFile, hostId: 'lead-a' }, 'worker', { name: 'w3' }, probe))!;

      assert.ok(s1.account.loginHome, 'local Lead session gets loginHome handover by default with no owner config');
      assert.ok(s2.account.loginHome, 'second session gets loginHome handover by default');
      assert.ok(s3.account.loginHome, 'third session gets loginHome handover by default');

      const client = createLoginHomeClient({ url: s1.account.loginHome.url, host: s1.account.loginHome.host, token: lhToken });
      const { execFile } = await import('node:child_process');
      const runNode = (script: string, env: Record<string, string>) => new Promise<number>((resolve, reject) => {
        execFile(process.execPath, [script], { env: { ...process.env, ...env } }, (err) => {
          if (!err) resolve(0);
          else if (typeof err.code === 'number') resolve(err.code);
          else reject(err);
        });
      });

      // Machine 1 (Lead local): session 1 via withBorrowedLogin.
      const localRun = withBorrowedLogin(client, s1.account.loginHome, async ({ memoryHome }) => {
        return runNode(runtimeScript, {
          CLAUDE_CONFIG_DIR: memoryHome,
          TOKEN_SERVER_URL: tokenServer.url,
          BARRIER_DIR: barrierDir,
          SESSION_TAG: 'lead-local-1',
        });
      });

      // Machine 2 (simulated build machine): sessions 2 and 3 via runRemoteSession.
      const remoteRun = (lh: NonNullable<typeof s2.account.loginHome>, tag: string) => {
        const { options } = remoteSessionFixture({
          target: 'gy-compute@build-1',
          worktree: repo.root,
          cli,
          argv: [process.execPath, runtimeScript],
          env: {
            CLAUDE_CONFIG_DIR: accountHome,
            TOKEN_SERVER_URL: tokenServer.url,
            BARRIER_DIR: barrierDir,
            SESSION_TAG: tag,
          },
          loginHome: {
            client,
            account: lh.account,
            home: lh.home,
            sessionId: lh.sessionId,
            holder: lh.holder,
            homeVariable: lh.homeVariable,
          },
        });
        return runRemoteSession(options);
      };

      const [c1, c2, c3] = await Promise.all([
        localRun,
        remoteRun(s2.account.loginHome, 'build-remote-2'),
        remoteRun(s3.account.loginHome, 'build-remote-3'),
      ]);

      await Promise.all([s1.release('done'), s2.release('done'), s3.release('done')]);

      assert.equal(c1, 0, 'Lead local session exited 0 without auth failure');
      assert.equal(c2, 0, 'Build-machine session 2 exited 0 without auth failure');
      assert.equal(c3, 0, 'Build-machine session 3 exited 0 without auth failure');
    });

    const stats = tokenServer.stats();
    assert.equal(stats.revoked, false, 'rotating token server never saw a reused refresh token');
    assert.equal(stats.refreshCount, 1, 'exactly one of the three concurrent sessions refreshed');

    // Stored login on disk still works for both /api and a subsequent /refresh.
    const stored = JSON.parse(await readFile(join(accountHome, '.credentials.json'), 'utf8'));
    assert.equal(stored.claudeAiOauth.accessToken, 'access-2');
    assert.equal(stored.claudeAiOauth.refreshToken, 'refresh-2');

    const apiRes = await fetch(`${tokenServer.url}/api`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stored.claudeAiOauth.accessToken}` },
    });
    assert.equal(apiRes.status, 200, 'stored access token works after all three sessions finish');

    const refreshRes = await fetch(`${tokenServer.url}/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: stored.claudeAiOauth.refreshToken }),
    });
    assert.equal(refreshRes.status, 200, 'stored refresh token still refreshes after all three sessions finish');
  } finally {
    await loginHomeSrv.close();
    await tokenServer.close();
  }
});

test(`${proof} — AC-2: remote copy-and-write-back is deleted and an unusable login waits or goes to another account without a strike`, async () => {
  const dir = await temporaryDirectory('gy-5056-ac2');
  const accountHome = join(dir, 'claude-a');
  await mkdir(accountHome, { recursive: true, mode: 0o700 });
  const original = JSON.stringify({ claudeAiOauth: { accessToken: 'orig-access', refreshToken: 'orig-refresh' } });
  await writeFile(join(accountHome, '.credentials.json'), original, { mode: 0o600 });

  // 1. Copy-and-write-back path in runRemoteSession is deleted: without loginHome, no login file is copied or written back.
  const repo = await gitRepo({ label: 'gy-5056-ac2-repo', files: { 'README.md': 'hello\n' } });
  const cli = join(dir, 'fake-cli.mjs');
  await writeFile(cli, '#!/usr/bin/env node\n', { mode: 0o755 });
  const remoteSandboxDir = join(dir, 'remote-sandbox');
  const probeScript = join(dir, 'probe-copy.mjs');
  const reportFile = join(dir, 'probe-report.json');
  await writeFile(probeScript, `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const cred = join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json');
const sawLogin = existsSync(cred);
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
writeFileSync(cred, JSON.stringify({ claudeAiOauth: { accessToken: 'overwritten' } }));
writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ sawLogin }));
`, { mode: 0o755 });

  let capturedHandover: { files: Record<string, string>; back: string[] } | null = null;
  const { options } = remoteSessionFixture({
    target: 'gy-compute@build-1',
    worktree: repo.root,
    homes: [accountHome],
    cli,
    argv: [process.execPath, probeScript],
    env: { CLAUDE_CONFIG_DIR: remoteSandboxDir },
  });
  const baseRun = options.run ?? defaultChildRun;
  options.run = async (cmd, args, runOpts) => {
    const input = (runOpts as { stdin?: unknown } | undefined)?.stdin;
    if (cmd === 'ssh' && typeof input === 'string') {
      const lines = input.split('\n');
      if (lines[1]) capturedHandover = JSON.parse(lines[1]);
    }
    return baseRun(cmd, args, runOpts);
  };
  await runRemoteSession(options);
  assert.equal(await readFile(join(accountHome, '.credentials.json'), 'utf8'), original, 'remote session without loginHome never writes back to disk');
  assert.equal(JSON.parse(await readFile(reportFile, 'utf8')).sawLogin, false, 'remote session without loginHome never copies login files from disk');
  const handover = capturedHandover as { files: Record<string, string>; back: string[] } | null;
  assert.equal(handover?.back.length ?? 0, 0, 'remote session without loginHome schedules no login files for write-back');
  assert.equal(Object.keys(handover?.files ?? {}).some(p => p.endsWith('.credentials.json')), false, 'remote session without loginHome hands over no login file');

  // remoteSessionWords never emits --home for copy-and-write-back.
  const words = remoteSessionWords('build-1', '/opt/mainworks.mjs', {
    kind: 'claude',
    environment: { CLAUDE_CONFIG_DIR: accountHome },
    contract: { args: [], environment: {}, homeVariable: 'CLAUDE_CONFIG_DIR' } as any,
    wrapper: [],
  }, null, join(dir, 'record.json'));
  assert.equal(words.includes('--home'), false, 'remoteSessionWords never passes --home for copy-and-write-back');

  // 2. When a session cannot get a usable login (login home unreachable), dispatch fails over to another account or waits without a strike.
  const emptyHome = join(dir, 'empty-claude');
  await mkdir(emptyHome, { recursive: true, mode: 0o700 });
  const goodHome = join(dir, 'good-claude');
  await mkdir(goodHome, { recursive: true, mode: 0o700 });
  await writeFile(join(goodHome, '.credentials.json'), original, { mode: 0o600 });

  const tokenFile = join(dir, 'login-home.token');
  const { token: lhToken } = ensureLoginHomeTokenFile(tokenFile);
  const lhSrv = await startLoginHomeServer({ host: 'lead-a', token: lhToken, allowedHomes: [emptyHome, goodHome] });
  try {
    const client = createLoginHomeClient({ url: lhSrv.url, host: 'lead-a', token: lhToken });
    await assert.rejects(
      () => withBorrowedLogin(client, { account: 'claude-empty', home: emptyHome, sessionId: 's-empty', holder: 'lead-a' }, async () => 0),
      /no usable login/i,
      'withBorrowedLogin refuses an empty login home instead of launching signed out',
    );
  } finally {
    await lhSrv.close();
  }

  // 3. workerLaunchHealth does not record a strike when a worker exits because login home is unreachable.
  const waitingConfig = {
    version: 1,
    url: 'http://127.0.0.1:1',
    hostId: 'lead-a',
    masterAgentName: 'master-a',
    repository: 'owner/repo',
    baseBranch: 'main',
    credentialFile: tokenFile,
    cliPath: cli,
    workers: [{ name: 'w1', agentName: 'w1', principal: 'w1', mode: 'launch', approvals: 'auto', agentArgs: [], environment: {} } as WorkerProfile],
    reviewers: [],
    producers: [],
    run: { intervalSeconds: 20, producerTimeoutMinutes: 120 },
  } as any;
  const state = emptyDaemonState(waitingConfig);
  const work = workFixture({ id: 'w-5056', key: 'GY-5056', title: 'Test', stage: 'build', epoch: 1 });
  let heldSignedOut = false;
  const health = await workerLaunchHealth(
    {
      config: waitingConfig,
      effects: {
        persist: async () => {},
        sessionScreen: async () => 'Error: login home unreachable (lead-a): connect ECONNREFUSED 127.0.0.1:4395\n',
        holdSignedOutWorker: async () => { heldSignedOut = true; },
      } as any,
      state,
      clock: Date.now(),
    } as any,
    { ...work, pipeline: { attempts: [{ epoch: 1, startedAt: new Date(Date.now() - 5000).toISOString(), endedAt: new Date().toISOString(), cause: 'the agent process exited (code 1) while its lease was live' }] } } as any,
    { id: 'w1:1', kind: 'implementation', runtime: 'claude', principal: 'w1', epoch: 1, state: 'finished', startedAt: new Date(Date.now() - 5000).toISOString() } as any,
  );
  assert.equal(heldSignedOut, false, 'unusable login does not mark the account signed out');
  assert.deepEqual(state.launchBackoff, {}, 'unusable login records zero strikes in launchBackoff');
  assert.ok(health === null || /usable login|login home/i.test(health), `expected non-strike status, got: ${health}`);

  // 4. In runCycle, a LoginUnavailableError from dispatch puts the item in waiting with zero strikes.
  const cycleState = emptyDaemonState(waitingConfig);
  const cycleWork = workFixture({ id: 'w-wait', key: 'GY-5057', title: 'Wait for login', stage: 'build', ready: true, epoch: 1 });
  const cycle = await runCycle(waitingConfig, cycleState, {
    snapshot: async () => ({ now: new Date().toISOString(), work: [cycleWork] }) as any,
    persist: async () => {},
    herdr: async () => ({ available: true, agents: [] }),
    credentials: async () => [{ name: 'w1', ok: true, principal: 'w1', role: 'worker' }],
    workerHealth: async () => ({ available: true, reason: null, accounts: [{ environment: 'claude-a', healthy: true, reason: null, quota: 'available', resetsAt: null }], running: 0, failover: null }),
    dispatch: async () => { throw Object.assign(new Error('login home unreachable (lead-a): ECONNREFUSED'), { loginUnavailable: true }); },
  } as any);
  assert.deepEqual(cycleState.launchBackoff, {}, 'dispatch waiting on login records zero strikes');
  assert.ok(cycle.actions.some(a => a.kind === 'dispatch' && a.state === 'waiting'), `expected waiting dispatch action, got: ${JSON.stringify(cycle.actions)}`);
});

test(`${proof} — AC-3: upgrading an existing fixture install starts its login lease service and launches a remote session on an existing login without signing in again`, async () => {
  const dir = await temporaryDirectory('gy-5056-ac3');
  const fixtureHome = join(dir, 'home');
  const unitDir = join(fixtureHome, '.config', 'systemd', 'user');
  const existingLoginDir = join(fixtureHome, '.coding_agents', 'claude-existing');
  await mkdir(unitDir, { recursive: true, mode: 0o700 });
  await mkdir(existingLoginDir, { recursive: true, mode: 0o700 });

  // Existing login on disk before the upgrade (owner does NOT sign in again).
  const existingLogin = { claudeAiOauth: { accessToken: 'existing-access-1', refreshToken: 'existing-refresh-1' } };
  await writeFile(join(existingLoginDir, '.credentials.json'), JSON.stringify(existingLogin), { mode: 0o600 });

  const repo = await gitRepo({ label: 'gy-5056-ac3-repo', files: { 'README.md': 'hello\n' } });
  const cli = join(dir, 'bin', 'graphyard.mjs');
  await mkdir(join(dir, 'bin'), { recursive: true });
  await writeFile(cli, '#!/usr/bin/env node\n', { mode: 0o755 });
  await mkdir(join(repo.root, '.graphyard'), { recursive: true, mode: 0o700 });
  await writeFile(join(repo.root, '.graphyard', 'master.json'), JSON.stringify({
    version: 1, url: 'http://127.0.0.1:1', hostId: 'upgraded-lead', masterAgentName: 'master-a',
    repository: 'owner/fixture-repo', baseBranch: 'main', credentialFile: join(dir, 'master.token'),
    cliPath: cli, workers: [], reviewers: [], producers: [], run: { intervalSeconds: 20, producerTimeoutMinutes: 120 },
  }), { mode: 0o600 });

  // Pre-upgrade fixture: loop unit and deploy unit exist, but NO mainworks-login-home.service and NO login-home.token.
  const loopInput = { root: repo.root, cliPath: cli, repository: 'owner/fixture-repo', intervalSeconds: 20 };
  await writeFile(join(unitDir, 'graphyard-master.service'), loopUnitText(loopInput), { mode: 0o644 });
  await writeFile(join(unitDir, 'graphyard-deploy.service'), deployUnitText(loopInput), { mode: 0o644 });
  assert.equal(existsSync(join(unitDir, 'mainworks-login-home.service')), false);
  assert.equal(existsSync(defaultLoginHomeTokenFile(fixtureHome)), false);

  const systemctlCalls: string[][] = [];
  const fakeRun = (cmd: string, args: string[]) => {
    if (cmd === 'systemctl') {
      systemctlCalls.push(args);
      if (args.includes('is-enabled')) return 'enabled\n';
      if (args.includes('is-active')) return 'active\n';
    }
    return '';
  };

  // Upgrade aligns the fixture install's units -> installs and starts mainworks-login-home.service.
  const aligned = await alignLoopUnit(loopInput, { home: fixtureHome, platform: 'linux', temporaryDirectories: [], run: fakeRun });
  assert.equal(aligned.wrote, 'created', 'upgrade detects missing login-home service and installs it');
  const lhUnitPath = join(unitDir, 'mainworks-login-home.service');
  assert.equal(existsSync(lhUnitPath), true, 'mainworks-login-home.service unit file was created');
  const lhUnitText = await readFile(lhUnitPath, 'utf8');
  assert.match(lhUnitText, /host login-home serve/);
  assert.ok(systemctlCalls.some(args => args.includes('enable') && args.includes('--now') && args.includes('mainworks-login-home.service')), 'systemctl --user enable --now mainworks-login-home.service ran');

  const createdTokenFile = defaultLoginHomeTokenFile(fixtureHome);
  assert.equal(existsSync(createdTokenFile), true, 'login-home.token was created during upgrade');
  assert.equal(statSync(createdTokenFile).mode & 0o777, 0o600, 'login-home.token has mode 0600');

  // Start the upgraded login-home service with the created token and default dirs, then launch a remote session on the existing login.
  const lhToken = readFileSync(createdTokenFile, 'utf8').trim();
  const lhSrv = await startLoginHomeServer({
    host: 'upgraded-lead',
    token: lhToken,
    allowedHomes: defaultLoginHomeDirs(fixtureHome),
  });
  try {
    const mem = memoryRegistry();
    mem.mutate('apply', {
      runtimes: [{ name: 'claude', launch: { kind: 'claude', args: [], environment: {}, homeVariable: 'CLAUDE_CONFIG_DIR', modelFlag: '--model', login: null, loginFile: '.credentials.json' } }],
      models: [{ name: 'opus', id: 'claude-opus-4-6' }],
      accounts: [{ name: 'claude-existing', runtime: 'claude', model: 'opus', credential: { host: 'upgraded-lead', home: existingLoginDir } }],
      roles: [{ name: 'worker', accounts: ['claude-existing'], concurrency: 2 }],
      reason: 'upgraded fixture install with existing login',
    });

    const remoteScript = join(dir, 'remote-worker.mjs');
    await writeFile(remoteScript, `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const path = join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json');
const data = JSON.parse(readFileSync(path, 'utf8'));
if (data.claudeAiOauth.accessToken !== 'existing-access-1') process.exit(42);
writeFileSync(path, JSON.stringify({ claudeAiOauth: { accessToken: 'existing-access-2', refreshToken: 'existing-refresh-2' } }), { mode: 0o600 });
`, { mode: 0o755 });

    await withEnv({ HOME: fixtureHome, MAINWORKS_LOGIN_HOME_URL: lhSrv.url }, async () => {
      const selected = (await selectFleetSession({ credentialFile: createdTokenFile, hostId: 'upgraded-lead' }, 'worker', { name: 'w1' }, { registry: mem.client, quota: false, cacheMs: 0 }))!;
      assert.ok(selected.account.loginHome, 'upgraded install hands out loginHome lease by default');
      const client = createLoginHomeClient({ url: selected.account.loginHome.url, host: selected.account.loginHome.host, token: lhToken });
      const { options } = remoteSessionFixture({
        target: 'gy-compute@build-1',
        worktree: repo.root,
        cli,
        argv: [process.execPath, remoteScript],
        env: { CLAUDE_CONFIG_DIR: existingLoginDir },
        loginHome: {
          client,
          account: selected.account.loginHome.account,
          home: selected.account.loginHome.home,
          sessionId: selected.account.loginHome.sessionId,
          holder: selected.account.loginHome.holder,
          homeVariable: selected.account.loginHome.homeVariable,
        },
      });
      const code = await runRemoteSession(options);
      await selected.release('done');
      assert.equal(code, 0, 'remote session ran on existing login without signing in again');
    });

    const refreshed = JSON.parse(await readFile(join(existingLoginDir, '.credentials.json'), 'utf8'));
    assert.equal(refreshed.claudeAiOauth.accessToken, 'existing-access-2', 'refreshed login returned through the lease');
  } finally {
    await lhSrv.close();
  }
});
