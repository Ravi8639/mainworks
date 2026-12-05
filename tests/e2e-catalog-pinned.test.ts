import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { gateLimitMs } from '../src/batch-gate.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { batchGatePorts } from '../src/daemon/cycle-batch-gate.js';
import type { MergeTrialRun } from '../src/merge-writer/executor.js';
import { catalogHosts, readShardHosts, remoteCleanMs } from '../src/merge-writer/remote-shards.js';
import { withEnv } from './helpers/env.js';
import { mergeTrialRunFixture, mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';
import { shardHosts, shardRepository } from './helpers/shard-hosts.js';

// GY-3816 bounded the diagnostics' catalog trial by the 90-minute gate ceiling and it still timed out.
// GY-3874 shards the catalog across the ready test machines and bounds it by the 45-minute limit again.

test('unit:e2e-catalog-pinned — the diagnostics trial of the whole catalog is bounded by the 45-minute limit (GY-3874)', async () => {
  const timeouts: Record<string, number | undefined> = {};
  const reads = mergeWriterReadsFixture({
    git: async args => args[0] === 'ls-tree' ? 'smoke.json' : '',
    trial: async (_commit, files, item, ...rest) => {
      const proofs = item.criteria.flatMap(criterion => criterion.proofs);
      timeouts[proofs.length ? 'catalog' : 'suite'] = rest[6] as number | undefined;
      return mergeTrialRunFixture({ tests: { passed: 1, failed: [], files: files.length }, e2e: proofs.map(proof => ({ proof, case: proof.slice(4), executed: 1, failed: 0 })) } as unknown as MergeTrialRun);
    },
  });
  const result = await batchGatePorts({ ...reads, git: reads.git! }, []).diagnose('b'.repeat(40));
  assert.deepEqual(result.failed, []);
  assert.equal(timeouts.catalog, gateLimitMs, 'GY-3874: the catalog trial is bounded by the 45-minute limit again');
});

// GY-4752: the daily e2e-catalog at 4a77bf08e500 failed with every shard "timed out during its tests after 2700s":
// the cases were done, but closing the remote session waited for the host's `clean` with only the catalog deadline
// as its bound. GY-4835 bounded that clean and pinned the full-suite trial; this pins the catalog's own path,
// catalogHosts (what shardedCatalog runs its roaming shards on), against a host whose clean never answers.

test('unit:e2e-catalog-pinned — the e2e catalog on a compute host whose clean never answers closes within remoteCleanMs, not the catalog deadline', { timeout: 240_000 }, async () => {
  const image = 'mainworks-trial:gy-4752-catalog';
  const hosts = await shardHosts('gy-4752-hosts', ['box'], { [image]: `sha256:${'4752'.repeat(16)}` });
  const repo = await shardRepository('gy-4752-repo', [], {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
    'graphyard.json': JSON.stringify({ delivery: { mode: 'local', applications: [{ id: 'app', kind: 'static', directory: 'public', build: null }] } }),
    'public/index.html': 'ok\n',
    'e2e/cases/probe.json': JSON.stringify({
      id: 'probe', title: 'Minimal e2e probe', tags: ['api'], target: 'any', required: false,
      steps: [{ kind: 'command', name: 'noop', run: 'node -e "console.log(1)"', timeoutSeconds: 30 }],
    }),
  });
  const cleans: string[] = [];
  const run: ChildRun = (command, args, options) => {
    if (command === 'ssh' && args.at(-1)?.startsWith('clean ')) { cleans.push(args.at(-1)!); return defaultChildRun('sleep', ['3600'], options); }
    return defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  };
  await withEnv({ GRAPHYARD_TRIAL_IMAGE: image, GRAPHYARD_STANDIN_NODE_MODULES: join(import.meta.dirname, '..', 'node_modules'), PATH: `${hosts.bin}:${process.env.PATH}` }, async () => {
    // The catalog's deadline is far past this test's own timeout: only a bounded clean lets close return in time.
    const remote = await catalogHosts({
      root: repo.root, commit: repo.sha, image, hosts: ['gy-compute@box'], run, deadline: Date.now() + 2_700_000,
      read: async (named, transport) => (await readShardHosts(named, run, 2, transport)).map((reading, index) => index === 0
        ? { ...reading, cores: 2, busy: 2, steal: 0, celsius: null }
        : { ...reading, cores: 4, busy: 0, steal: 0, celsius: 45, away: false }),
    });
    let results;
    try { results = await remote.run('gy-compute@box', 1, ['e2e:probe']); }
    finally {
      const started = Date.now();
      await remote.close();
      const closing = Date.now() - started;
      assert.equal(cleans.length, 1, 'the catalog asked the host to clean its run');
      assert.ok(closing < remoteCleanMs + 15_000, `closing the catalog's host session took ${Math.round(closing / 1000)} s: the host's clean held the catalog`);
    }
    assert.deepEqual([results[0]?.proof, results[0]?.executed, results[0]?.failed], ['e2e:probe', 1, 0], 'the case verdict came back');
  });
});
