import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { seedCounts, startSeededPostgres } from '../src/e2e/realistic-seed.js';
import { pageShotsFor, touchedPages } from '../src/review-page-shots.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { ensureDashboardBuilt } from './helpers/run-tests.js';

// GY-5264: one realistic seed, restored from a prebuilt Postgres template, that reviewer screenshots
// render against instead of a tiny fixture: 5,000 closed items, 40 open, 5 Caretaker faults and
// titles at the 200-character limit. A reviewer screenshot request for a web/ change captures its
// pages from the real control plane on a fresh copy of it, at 1140 px among its widths.

const root = fileURLToPath(new URL('..', import.meta.url));

test('e2e:realistic-seed — the shared seed restores in under 2 s with real volumes, and a reviewer screenshot request for a web/ change renders against it at 1140 px', { timeout: 600_000 }, async () => {
  const postgres = await startSeededPostgres();
  try {
    const started = performance.now();
    const url = await postgres.restore('restored_seed');
    const restoreMs = performance.now() - started;
    assert.ok(restoreMs < 2_000, `the seed restores in under 2 s (took ${Math.round(restoreMs)} ms)`);

    const db = new pg.Client({ connectionString: url });
    await db.connect();
    try {
      const { rows: [counts] } = await db.query(`SELECT
        count(*) FILTER (WHERE document->>'stage' = 'done' AND document ? 'closure' AND document->'closure' <> 'null') AS closed,
        count(*) FILTER (WHERE document->>'stage' <> 'done') AS open,
        count(*) FILTER (WHERE document->>'stage' <> 'done' AND document->>'faultKey' LIKE 'caretaker-fault:%') AS faults,
        count(*) FILTER (WHERE length(document->>'title') >= 200) AS long_titles,
        count(DISTINCT document->>'key') AS keys, count(*) AS items
        FROM work_items`);
      assert.ok(Number(counts.closed) >= 5_000, `at least 5,000 closed items (${counts.closed})`);
      assert.ok(Number(counts.open) >= 40, `at least 40 open items (${counts.open})`);
      assert.ok(Number(counts.faults) >= 5, `at least 5 Caretaker faults (${counts.faults})`);
      assert.ok(Number(counts.long_titles) >= 20, `titles of 200+ characters (${counts.long_titles})`);
      assert.equal(Number(counts.keys), Number(counts.items), 'every item has its own key');
      // The index the dashboard reads agrees with the documents.
      const { rows: [index] } = await db.query(`SELECT count(*) FILTER (WHERE stage = 'done') AS done, count(*) AS items FROM work_index`);
      assert.equal(Number(index.items), Number(counts.items));
      assert.ok(Number(index.done) >= seedCounts.closed);
    } finally { await db.end(); }
  } finally { await postgres.stop(); }

  // A reviewer screenshot request for a web/ change, as the review launcher makes it.
  if (!existsSync(join(root, 'dist/index.html'))) await ensureDashboardBuilt(root);
  const dist = join(root, 'dist');
  const pages = touchedPages(['web/pages/work.tsx'])!;
  const out = await temporaryDirectory('realistic-seed-shots');
  const run = (command: string, args: string[], options?: { cwd?: string; timeoutMs?: number }) =>
    execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd, timeout: options?.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  const shots = await pageShotsFor({ run, cwd: root, pages, out, before: dist, after: dist, baseTip: 'b'.repeat(40), head: 'a'.repeat(40) });
  assert.ok(shots.widths.includes(1140), `1140 px is among the widths (${shots.widths.join(', ')})`);
  for (const side of ['before', 'after']) {
    const name = `${side}-work-1140.png`;
    assert.ok(shots.names.includes(name), `the request names ${name}`);
    const bytes = await readFile(join(out, name));
    assert.equal(bytes.readUInt32BE(16), 1140, `${name} is 1140 px wide`);
    // The page shows the seed's items: its long titles and its open count.
    const text = await readFile(join(out, `${side}-work-1140.txt`), 'utf8');
    assert.match(text, /the Work list keeps a very long title readable on a phone and a laptop/, `${side}: the Work page at 1140 px shows the seed's long titles`);
    assert.match(text, /Caretaker fault \d/, `${side}: the Work page shows the seed's Caretaker faults`);
  }
  assert.deepEqual(shots.notLoaded, [], 'every page loaded its work snapshot from the seeded control plane');
});
