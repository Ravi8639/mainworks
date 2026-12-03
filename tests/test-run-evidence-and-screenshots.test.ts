import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { listen } from './helpers/http-server.js';
import { api } from './helpers/api.js';
import { localRequest } from './helpers/local-request.js';
import type { Principal } from '../src/model.js';
import type { Engine } from '../src/engine.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { caseDirectory, loadCases, syncCases } from '../src/e2e/case.js';
import { recordRuns, runCases } from '../src/e2e/runner.js';
import { trialScreenshotBytesMax } from '../src/merge-writer/e2e-trial.js';

// GY-4732: Tests page shows screenshots and step evidence for completed test runs.
// Verifies storing and reading per-step evidence and captured PNG screenshots across e2e record,
// merge trial, and batch gate runs; verifies GET /api/tests/runs/:runId/screenshots/:name returns
// 200 image/png, 404 for unknown run/name, 401 when unauthenticated, and GET /api/tests stays lean.

const operator: Principal = { id: 'operator', role: 'admin' };
const coordinator: Principal = { id: 'coordinator', role: 'coordinator' };
const worker: Principal = { id: 'worker-1', role: 'worker' };
const tokens = new Map([
  [operator.id, `operator-${'a'.repeat(32)}`],
  [coordinator.id, `coordinator-${'b'.repeat(32)}`],
  [worker.id, `worker-${'c'.repeat(32)}`],
]);
const credentials = [
  { ...operator, token: tokens.get(operator.id)! },
  { ...coordinator, token: tokens.get(coordinator.id)! },
  { ...worker, token: tokens.get(worker.id)! },
];

let url: string, engine: Engine;
useTestStore('test-run-evidence-and-screenshots', { repository: 'owner/demo', credentials }, ctx => { ({ url, engine } = ctx); });

const gitEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
const git = (cwd: string, ...args: string[]) => new Promise<string>((resolve, reject) =>
  execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...gitEnv } }, (err, stdout) => err ? reject(err) : resolve(String(stdout ?? '').trim())));

const call = (actor: Principal, path: string, body?: unknown, key?: string) =>
  api(url, tokens.get(actor.id)!, path, { body, key });

const apiFor = (actor: Principal) => async (path: string, data?: unknown, key?: string) => {
  const { status, body } = await call(actor, path, data, key);
  if (status >= 300) throw Object.assign(new Error(body?.error ?? `HTTP ${status}`), { status });
  return body;
};

// Minimal valid 1x1 PNG bytes.
const validPng = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const validPngBase64 = validPng.toString('base64');
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');

test('integration:test-run-evidence-and-screenshots — stores and serves run step evidence and PNG screenshots across e2e record, batch gate, and merge trial while keeping GET /api/tests lean', async () => {
  const opApi = apiFor(operator);
  const dir = await temporaryDirectory('gy-4732-cases');
  await mkdir(join(dir, caseDirectory), { recursive: true });
  await writeFile(join(dir, caseDirectory, 'checkout-ui.json'), JSON.stringify({
    id: 'checkout-ui',
    title: 'Checkout UI renders confirmation',
    tags: ['ui'],
    target: 'uat',
    steps: [
      { kind: 'http', name: 'health check', method: 'GET', path: '/healthz', status: 200 },
      {
        kind: 'command',
        name: 'capture checkout screenshot',
        run: `mkdir -p "$E2E_SCREENSHOTS_DIR" && node -e "require('node:fs').writeFileSync(process.env.E2E_SCREENSHOTS_DIR + '/checkout.png', Buffer.from('${validPngBase64}', 'base64')); console.log('rendered checkout total: 42 USD');"`,
        timeoutSeconds: 30,
      },
    ],
  }));
  const loaded = await loadCases(dir);
  await syncCases(opApi, loaded);

  // 1. E2E runner + recordRuns captures step evidence and PNG screenshot automatically.
  const target = await listen(createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, commit: sha('served-1') }));
  }));
  try {
    const report = await runCases(loaded, {
      url: target.url,
      token: 'unused',
      environment: 'uat',
      runId: 'e2e-run-1',
      root: dir,
      artifactsDirectory: join(dir, 'artifacts'),
    });
    assert.equal(report.passed, 1, JSON.stringify(report.cases));
    await recordRuns(opApi, loaded, report);
    assert.ok(report.cases[0]?.recorded && 'revision' in report.cases[0].recorded, JSON.stringify(report.cases[0]?.recorded));
  } finally {
    await target.close();
  }

  // 2. Batch gate (coordinator) records a run with step evidence and a PNG screenshot (plus rejects non-PNG / oversized).
  const gateRes = await call(coordinator, 'scenarios/checkout-ui/runs', {
    runId: 'gate-run-1',
    baseUrl: 'https://batch-gate.local',
    sha: sha('gate-1'),
    environment: 'batch-gate',
    durationMs: 250,
    outcome: 'fail',
    executed: 2,
    failingStep: { index: 1, name: 'verify total', reason: 'expected $42, got $0' },
    steps: [
      { index: 0, name: 'open page', kind: 'browser', outcome: 'pass', output: ['opened /checkout'] },
      { index: 1, name: 'verify total', kind: 'command', outcome: 'fail', output: ['expected $42, got $0'] },
    ],
    screenshots: [
      { name: 'gate-fail.png', data: validPngBase64, stepIndex: 1 },
      { name: 'not-a-png.png', data: Buffer.from('plain text').toString('base64') },
    ],
  }, 'gate-run-1');
  assert.equal(gateRes.status, 200, JSON.stringify(gateRes.body));

  // Oversized screenshot is rejected by schema validation.
  const oversized = 'A'.repeat(Math.ceil(trialScreenshotBytesMax / 3) * 4 + 8);
  const tooBigRes = await call(operator, 'scenarios/checkout-ui/runs', {
    revision: 1,
    runId: 'oversized-run',
    baseUrl: 'https://uat.example.test',
    sha: sha('big'),
    environment: 'uat',
    durationMs: 100,
    outcome: 'pass',
    executed: 1,
    failingStep: null,
    screenshots: [{ name: 'huge.png', data: oversized }],
  }, 'oversized-run');
  assert.equal(tooBigRes.status, 400, 'oversized PNG payload is rejected');

  // 3. Merge trial records step evidence and candidate PNG screenshot onto the case run.
  const repo = await temporaryDirectory('gy-4732-git');
  await git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'app.ts'), 'export const v = 1;\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'base');
  const baseTip = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'checkout', '-q', '-b', 'graphyard/gy-1-1');
  await writeFile(join(repo, 'app.ts'), 'export const v = 2;\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'change');
  const head = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'checkout', '-q', 'main');
  engine.gitRunner = gitRunnerFor(repo);

  const work = await opApi('work', {
    title: 'Add checkout screenshot evidence',
    why: 'Inspect checkout runs.',
    simplest: 'Record step evidence and screenshots.',
    type: 'chore',
    priority: 2,
    criteria: [{ id: 'AC-1', text: 'Checkout UI passes', proofs: ['e2e:checkout-ui'] }],
  }, 'create-work-1');
  await opApi(`work/${work.id}/ready`, {}, 'ready-1');
  const claimed = await apiFor(worker)(`work/${work.id}/claim`, {}, 'claim-1');
  await apiFor(worker)(`work/${work.id}/workspace`, { epoch: claimed.epoch, host: 'host-a', path: '/tmp/w1', branch: 'graphyard/gy-1-1' }, 'ws-1');
  const mergeSha = sha('merge-1');
  await apiFor(worker)(`work/${work.id}/submit`, { epoch: claimed.epoch, head }, 'submit-1');
  await apiFor(coordinator)(`work/${work.id}/merge-record`, { kind: 'intent', head, baseTip, mergeSha, risk: 'normal', at: new Date().toISOString() }, 'intent-1');
  await apiFor(coordinator)(`work/${work.id}/merge-record`, {
    kind: 'trial', head, baseTip, mergeSha, outcome: 'verdict', build: 'pass',
    tests: { passed: 1, failed: [], files: 1 }, files: ['src/app.ts'],
    proofs: { 'e2e:checkout-ui': { executed: 1, failed: 0 } }, durationMs: 120, attempts: [],
    e2e: [{
      proof: 'e2e:checkout-ui', case: 'checkout-ui', executed: 1, failed: 0,
      steps: [{ index: 0, name: 'trial browser step', kind: 'command', outcome: 'pass', output: ['trial checkout ok'] }],
    }],
    screenshots: [{ case: 'checkout-ui', after: validPngBase64 }],
  }, 'trial-1');

  // 4. Read GET /api/tests and verify metadata, URLs, and no inline base64.
  const testsRes = await call(operator, 'tests');
  assert.equal(testsRes.status, 200);
  const rawJson = JSON.stringify(testsRes.body);
  assert.ok(!rawJson.includes(validPngBase64), 'GET /api/tests must never inline base64 screenshot bytes');

  const checkoutCase = (testsRes.body.cases as any[]).find(c => c.id === 'checkout-ui');
  assert.ok(checkoutCase, 'checkout-ui case is listed');
  assert.equal(checkoutCase.history.length, 3, 'all 3 completed runs (e2e record, batch gate, merge trial) are in history');

  const e2eRun = checkoutCase.history.find((r: any) => r.run.id === 'e2e-run-1');
  assert.ok(e2eRun, 'e2e record run present');
  assert.equal(e2eRun.steps?.length, 2, 'e2e run stores both http and command step summaries');
  assert.equal(e2eRun.steps[0].kind, 'http');
  assert.equal(e2eRun.steps[0].outcome, 'pass');
  assert.equal(e2eRun.steps[1].kind, 'command');
  assert.ok(e2eRun.steps[1].output.some((line: string) => line.includes('rendered checkout total: 42 USD')));
  assert.equal(e2eRun.screenshots?.length, 1, 'e2e run has 1 screenshot metadata entry');
  assert.match(e2eRun.screenshots[0].url, /^\/api\/tests\/runs\/e2e-run-1\/screenshots\/.+\.png$/);

  const gateRun = checkoutCase.history.find((r: any) => r.run.id === 'gate-run-1');
  assert.ok(gateRun, 'batch gate run present');
  assert.equal(gateRun.steps?.length, 2);
  assert.equal(gateRun.steps[1].outcome, 'fail');
  assert.equal(gateRun.screenshots?.length, 1, 'only valid PNG is kept, non-PNG is skipped');
  assert.equal(gateRun.screenshots[0].url, '/api/tests/runs/gate-run-1/screenshots/gate-fail.png');

  const trialRun = checkoutCase.history.find((r: any) => r.environment === 'merge-writer-trial');
  assert.ok(trialRun, 'merge trial run present');
  assert.equal(trialRun.steps?.length, 1);
  assert.equal(trialRun.steps[0].name, 'trial browser step');
  assert.equal(trialRun.screenshots?.length, 1);
  assert.match(trialRun.screenshots[0].url, /^\/api\/tests\/runs\/[^/]+\/screenshots\/after\.png$/);

  // 5. Fetch PNG screenshots at GET /api/tests/runs/:runId/screenshots/:name.
  for (const run of [e2eRun, gateRun, trialRun]) {
    const shotUrl: string = run.screenshots[0].url;
    const okRes = await fetch(`${url}${shotUrl}`, { headers: { Authorization: `Bearer ${tokens.get(operator.id)}` } });
    assert.equal(okRes.status, 200, `${shotUrl} returns 200`);
    assert.equal(okRes.headers.get('content-type'), 'image/png', `${shotUrl} returns image/png`);
    const bytes = Buffer.from(await okRes.arrayBuffer());
    assert.deepEqual(bytes, validPng, `${shotUrl} returns exact PNG bytes`);
  }

  // 6. 404 for unknown runId and unknown name.
  const unknownRun = await fetch(`${url}/api/tests/runs/no-such-run/screenshots/gate-fail.png`, {
    headers: { Authorization: `Bearer ${tokens.get(operator.id)}` },
  });
  assert.equal(unknownRun.status, 404, 'unknown runId returns 404');

  const unknownName = await fetch(`${url}/api/tests/runs/gate-run-1/screenshots/no-such-shot.png`, {
    headers: { Authorization: `Bearer ${tokens.get(operator.id)}` },
  });
  assert.equal(unknownName.status, 404, 'unknown screenshot name returns 404');

  // 7. Rejected (401) when unauthenticated (remote Host or invalid token).
  const unauthRemote = await localRequest(url, '/api/tests/runs/gate-run-1/screenshots/gate-fail.png', {
    headers: { Host: 'graphyard.example' },
  });
  assert.equal(unauthRemote.status, 401, 'unauthenticated remote request is rejected with 401');

  const badToken = await fetch(`${url}/api/tests/runs/gate-run-1/screenshots/gate-fail.png`, {
    headers: { Authorization: 'Bearer invalid-token' },
  });
  assert.equal(badToken.status, 401, 'invalid bearer token is rejected with 401');
});
