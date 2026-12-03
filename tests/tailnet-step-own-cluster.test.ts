// GY-4733: the 21:32Z trial of 9195b094 showed smoke step 72's Postgres connections terminated right
// after fixture:start ('terminating connection due to administrator command') and the process alive to
// the 120 s kill, so the trial could only say "the command did not finish within 120 s". Three changes,
// none of which changes an assertion of the step's test:
// - the tailnet step starts and stops its own Postgres (startPostgres) instead of using the helper's
//   process-wide cluster, and its server's lines join the step's output, so a trial shows what the
//   server did and not only what the store saw;
// - its teardown closes the store and stops that cluster, on every exit of the test;
// - run-fast.mjs ends a run whose tests have settled with the run's result, though a file left a
//   timer or a child open; a test still in flight is never cut.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { livePostmasters } from '../src/postgres-stop.js';
import { databaseUrl, startPostgres } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const fast = join(root, 'tests', 'helpers', 'run-fast.mjs'), tailnet = join(root, 'tests', 'install-reached-only-on-its-tailnet.test.ts');
/** The e2e step's environment: the host basics and the target, as src/e2e/steps.ts stepEnvironment gives a command step. */
async function stepEnvironment() {
  const tmp = await temporaryDirectory('tailnet-step-env');
  return { PATH: process.env.PATH!, HOME: process.env.HOME!, LANG: process.env.LANG ?? 'C.UTF-8', TMPDIR: tmp, TARGET_URL: 'http://127.0.0.1:4310' };
}
const at = (lines: readonly string[], pattern: RegExp) => { const index = lines.findIndex(line => pattern.test(line)); assert.ok(index >= 0, `${pattern} is in the step's output; got:\n${lines.join('\n')}`); return index; };

test('unit:tailnet-step-own-cluster — the step\'s Postgres is its own: it starts after served-install:start, is ready before served-install:ready, and shuts down inside the test\'s teardown, its lines in the step\'s output', async () => {
  const run = await promisify(execFile)(process.execPath, [fast, tailnet], { cwd: root, timeout: 90_000, env: await stepEnvironment(), maxBuffer: 16 << 20 });
  const lines = `${run.stdout}\n${run.stderr}`.split('\n');
  const started = at(lines, /tailnet-phase .*served-install:start$/);
  const ready = at(lines, /\[postgres\] .*database system is ready to accept connections/);
  assert.ok(started < ready && ready < at(lines, /tailnet-phase .*served-install:ready$/), 'the cluster the step started is the one served-install uses');
  const teardown = at(lines, /tailnet-phase .*teardown:start$/), done = at(lines, /tailnet-phase .*teardown:done$/);
  assert.ok(teardown < at(lines, /\[postgres\] .*received fast shutdown request/) && at(lines, /\[postgres\] .*database system is shut down/) < done, 'the test itself stops its cluster');
  assert.match(run.stdout, /pass 1/, run.stdout);
  assert.equal(lines.filter(line => /database system is ready to accept connections/.test(line)).length, 1, 'one cluster serves the step');
  assert.equal(lines.some(line => /\[store\] database connection lost/.test(line)), false, 'nothing terminates the store\'s connections');
});

test('unit:run-fast-settled-run — a run whose tests have settled ends with its result though its file left a timer and a child open; a slow test still in flight is never cut', async () => {
  const directory = await temporaryDirectory('run-fast-settled');
  const pidFile = join(directory, 'child.pid');
  const failing = join(directory, 'fails-and-lingers.test.ts');
  await writeFile(failing, `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
test('fails and leaves a timer and a child', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await writeFile(${JSON.stringify(pidFile)}, String(child.pid));
  setInterval(() => {}, 1000);
  assert.equal(1, 2);
});
`);
  const failingRun = await promisify(execFile)(process.execPath, [fast, failing], { cwd: root, timeout: 40_000, env: { ...process.env, MAINWORKS_RUN_FAST_LINGER_MS: '1000' } }).catch(error => error);
  assert.equal(failingRun.code, 1, `the failed run ends as a failure at once, not at a step's kill: ${failingRun.stdout}${failingRun.stderr}`);
  assert.match(`${failingRun.stderr}${failingRun.stdout}`, /✖ fails and leaves a timer and a child/, 'the failure is printed before the process ends');
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.equal((await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => 'Z')).replace(/^.*\) /s, '').startsWith('Z'), true, 'the child the file left behind is gone');

  const slow = join(directory, 'slow.test.ts');
  await writeFile(slow, `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
test('slow but progressing', async () => { await delay(2500); assert.equal(1, 1); });
`);
  const slowRun = await promisify(execFile)(process.execPath, [fast, slow], { cwd: root, timeout: 40_000, env: { ...process.env, MAINWORKS_RUN_FAST_LINGER_MS: '1000' } });
  assert.match(slowRun.stdout, /pass 1/, slowRun.stdout);
  assert.equal(slowRun.stderr, '', 'a test in flight is not taken for a lingering process');
});

test('unit:database-url-own-cluster — with a cluster named, databaseUrl creates the database there and starts none of this process\'s own', async () => {
  const before = livePostmasters().length;
  const cluster = await startPostgres();
  try {
    const own = livePostmasters().length;
    assert.equal(own, before + 1, 'the caller\'s cluster is the only one started');
    const url = await databaseUrl('own_cluster', { migrated: true, cluster: cluster.url });
    assert.equal(new URL(url).port, new URL(cluster.url).port, 'the database sits on the caller\'s cluster');
    assert.equal(livePostmasters().length, own, 'no process-wide cluster was started beside it');
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      const { rows } = await client.query('SELECT current_database() AS name, inet_server_port() AS port');
      assert.equal(rows[0].name, new URL(url).pathname.slice(1));
      assert.equal(rows[0].port, Number(new URL(cluster.url).port));
    } finally { await client.end(); }
  } finally { await cluster.stop(); }
  assert.equal(livePostmasters().length, before, 'the caller\'s cluster is gone once it stops it');
});
