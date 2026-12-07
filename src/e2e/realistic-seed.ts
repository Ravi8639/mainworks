// GY-5264: the one realistic seed every reviewer screenshot renders against, so bugs that need real
// volumes show before the owner sees them: 5,000 closed items, 40 open items, 5 Caretaker faults,
// and titles at the 200-character limit. It is built once into its own template cluster beside the
// migrated one (src/e2e/warm-postgres.ts) and restored with `CREATE DATABASE ... TEMPLATE`, a file
// copy that takes well under a second.
//
// The items are filed and closed through the real HTTP API; the 5,000 closed items are copies of
// one item the API closed, written in one statement (the API would take minutes for 5,000).
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, chmod, cp, mkdtemp, rename, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Engine } from '../engine.js';
import { server } from '../server/index.js';
import { Store } from '../store.js';
import { sreFaultItem } from '../daemon/control-plane.js';
import { repositoryPolicy, setRepositoryPolicy } from '../model-boundary/repository-policy.js';
import { reserveTestPorts } from '../cli/test-isolation.js';
import { postgresBinaries, startCluster, type LocalPaths } from '../install/local-runtime.js';
import { templateCluster, templateDatabase, warmPassword, warmUser } from './warm-postgres.js';

/** The seeded database each seeded cluster holds, for `CREATE DATABASE ... TEMPLATE`. */
export const seedDatabase = 'graphyard_realistic_seed';
export const seedCounts = { closed: 5_000, open: 40, faults: 5 } as const;

/** A title at the 200-character limit, as long ones are written: the point first, then detail. */
export const longTitle = (n: number) => `Item ${n}: the Work list keeps a very long title readable on a phone and a laptop, with the item's goal, the page it changes and the reason it matters, so the row wraps instead of spilling sideways`.padEnd(200, '.').slice(0, 200);

/** Fill the migrated database at `url` with the seed. */
async function seed(url: string) {
  const store = new Store(url);
  await store.init();
  const engine = new Engine(store, 120, 'owner/project');
  engine.gitRunner = null;
  // Every item carries an e2e proof, which the create route accepts only from a repository that declares how to serve a head:
  // the seed is the same whichever checkout builds it.
  const policy = repositoryPolicy();
  setRepositoryPolicy({ ...policy, e2e: { ...policy.e2e, serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const token = randomUUID();
  const http = server(engine, [{ id: 'seed-operator', role: 'admin', sessionKind: 'human', token }]);
  await new Promise<void>(done => http.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${origin}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() } });
    if (!response.ok) throw new Error(`seed ${path}: ${response.status} ${await response.text()}`);
    return response.json() as Promise<{ id: string; key: string }>;
  };
  const item = (title: string, n: number) => ({
    title, why: 'The owner sees the dashboard as it looks with real volumes.', simplest: 'One realistic seed every screenshot uses.',
    goal: ['Statuses tell the truth', 'Ship faster', 'Owner sees every station'][n % 3], type: (['feature', 'bug', 'chore'] as const)[n % 3], priority: n % 5,
    description: `Seeded item ${n}.`, criteria: [{ id: 'AC-1', text: `Item ${n} works end to end`, proofs: ['e2e:realistic-seed'] }],
  });
  try {
    for (let n = 1; n <= seedCounts.open; n++) {
      const created = await post('/api/work', item(n % 2 ? longTitle(n) : `Open item ${n} with a short title`, n));
      if (n % 4) await post(`/api/work/${created.id}/ready`, { reason: 'Seeded' });
    }
    for (let n = 1; n <= seedCounts.faults; n++)
      await post('/api/work', sreFaultItem({ title: `Caretaker fault ${n}: the loop on host-${n} stopped reading its pane and restarted ${n} times in the last hour`, description: `Seen by the caretaker on host-${n}.`, faultKey: `caretaker-fault:seed-${n}`, reason: 'Filed by the caretaker' }));
    const closed = await post('/api/work', item(longTitle(0), 0));
    await post(`/api/work/${closed.id}/close`, { kind: 'obsolete', reason: 'Seeded as closed' });
  } finally {
    setRepositoryPolicy(policy);
    await new Promise(done => http.close(done));
    http.closeAllConnections();
  }
  // The other closed items: copies of the one the API closed, each with its own id, key and title, closed over the past year.
  await store.pool.query(`
    WITH source AS (SELECT document FROM work_items WHERE document->>'stage' = 'done' LIMIT 1),
    copies AS (SELECT gen_random_uuid() AS id, nextval(pg_get_serial_sequence('work_items', 'number')) AS number, n FROM generate_series(1, $1::int) n)
    INSERT INTO work_items(id, number, document)
    SELECT c.id, c.number, s.document || jsonb_build_object('id', c.id, 'key', 'GY-' || c.number,
      'title', CASE WHEN c.n % 10 = 0 THEN rpad('Closed item ' || c.n || ': a long title that names the page, the cause and the fix so the row has to wrap on every width ', 200, '.') ELSE 'Closed item ' || c.n || ' ' || md5(c.n::text) END,
      'closure', (s.document->'closure') || jsonb_build_object('at', to_char((now() - c.n * interval '105 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    FROM copies c, source s`, [seedCounts.closed - 1]);
  await store.close();
}

/** The source of this file: a change to the seed is a new seeded template. */
const seedSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');

/** The seeded template cluster beside the migrated one: built on first use with Postgres on `port`, which the caller holds. */
export async function seedCluster(port: number): Promise<string> {
  const template = await templateCluster(port);
  const directory = `${template}-seed-${createHash('sha256').update(seedSource).digest('hex').slice(0, 12)}`;
  if (existsSync(join(directory, 'PG_VERSION'))) return directory;
  const staging = await mkdtemp(`${directory}.`);
  try {
    await cp(template, staging, { recursive: true });
    const cluster = await startCluster({ data: staging } as LocalPaths, port, await postgresBinaries());
    try {
      const admin = new pg.Client({ host: '127.0.0.1', port, user: warmUser, password: warmPassword, database: 'postgres' });
      await admin.connect();
      try { await admin.query(`CREATE DATABASE ${seedDatabase} TEMPLATE ${templateDatabase}`); } finally { await admin.end(); }
      await seed(`postgres://${warmUser}:${warmPassword}@127.0.0.1:${port}/${seedDatabase}`);
    } finally { await cluster.stop(); }
    await rename(staging, directory).catch(error => { if (!existsSync(join(directory, 'PG_VERSION'))) throw error; });
  } finally { await rm(staging, { recursive: true, force: true }); }
  return directory;
}

/**
 * A disposable cluster holding the seed: `restore(name)` copies it into a new database `name` and
 * answers its URL; `stop` stops the cluster and removes it.
 */
export async function startSeededPostgres() {
  const reservation = await reserveTestPorts();
  const port = reservation.base;
  const parent = await mkdtemp(join(tmpdir(), 'mainworks-seed-'));
  const data = join(parent, 'data');
  try {
    await cp(await seedCluster(port), data, { recursive: true });
    await chmod(data, 0o700);
    await appendFile(join(data, 'postgresql.auto.conf'), 'max_connections = 500\n');
    const cluster = await startCluster({ data } as LocalPaths, port, await postgresBinaries());
    const url = (database: string) => `postgres://${warmUser}:${warmPassword}@127.0.0.1:${port}/${database}`;
    return {
      async restore(name: string) {
        const admin = new pg.Client({ connectionString: url('postgres') });
        await admin.connect();
        try { await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)} TEMPLATE ${seedDatabase}`); } finally { await admin.end(); }
        return url(name);
      },
      stop: async () => { try { await cluster.stop(); } finally { await rm(parent, { recursive: true, force: true }); reservation.release(); } },
    };
  } catch (error) { await rm(parent, { recursive: true, force: true }); reservation.release(); throw error; }
}

/**
 * The real control plane serving the built dashboard in `dist` on a fresh copy of the seed, on a
 * loopback port: what a reviewer's screenshots of a dashboard change are taken from. `dist` is a
 * directory named dist; the process moves into its parent.
 */
export async function serveSeed(dist: string) {
  const postgres = await startSeededPostgres();
  try {
    const store = new Store(await postgres.restore(`seed_${randomUUID().replaceAll('-', '')}`));
    await store.init();
    const engine = new Engine(store, 120, 'owner/project');
    engine.gitRunner = null;
    // The server serves the dashboard from ./dist, as an install serves it.
    process.chdir(dirname(dist));
    const http = server(engine, []);
    await new Promise<void>(done => http.listen(0, '127.0.0.1', done));
    return {
      url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
      close: async () => {
        await new Promise(done => { http.close(done); http.closeAllConnections(); });
        try { await store.close(); } finally { await postgres.stop(); }
      },
    };
  } catch (error) { await postgres.stop(); throw error; }
}
