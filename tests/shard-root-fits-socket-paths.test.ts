import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { catalogHosts, readShardHosts } from '../src/merge-writer/remote-shards.js';
import { patchEnv } from './helpers/env.js';
import { dockerCreates, shardHosts, shardRepository, type ShardHostsFixture } from './helpers/shard-hosts.js';

// GY-4685 AC-1, AC-2: E2e shards on build machines run their checkout and temporary directories
// from a short durable root so Unix sockets 60 characters deep under the checkout stay within
// the 108-byte sockaddr_un.sun_path limit and listen without EINVAL.

const proof = 'integration:shard-root-fits-socket-paths';
const image = 'mainworks-trial:gy-4685-socket-root';
const repository = join(import.meta.dirname, '..');

let hosts: ShardHostsFixture;
let repo: { root: string; sha: string };
let recordFile: string;
let restoreEnv: (() => void) | undefined;

before(async () => {
  hosts = await shardHosts('gy-4685-hosts', ['box'], { [image]: `sha256:${'4685'.repeat(16)}` });
  recordFile = join(hosts.root, 'socket-paths.json');
  const checkScript = `
    import { createServer } from 'node:net';
    import { mkdirSync, statfsSync, writeFileSync } from 'node:fs';
    import { dirname, join } from 'node:path';

    const checkout = process.cwd();
    const rel = 'dir-twenty-five-chars-001/sub-twenty-four-chars-02/live.sock';
    if (rel.length !== 60) throw new Error('expected 60-char relative path, got ' + rel.length);
    const checkoutSock = join(checkout, rel);
    const tmpSock = join(process.env.TMPDIR || '', 'herdr-home-123456/.config/herdr/herdr.sock');
    const homeSock = join(process.env.HOME || '', '.config/herdr/herdr.sock');

    const listenOnce = (sockPath) => new Promise((resolve, reject) => {
      mkdirSync(dirname(sockPath), { recursive: true });
      const server = createServer();
      server.once('error', reject);
      server.listen(sockPath, () => server.close(() => resolve()));
    });

    const fsType = Number(statfsSync(checkout).type);
    const onTmpfs = fsType === 0x01021994 || fsType === 0x858458f6;
    await listenOnce(checkoutSock);
    await listenOnce(tmpSock);
    await listenOnce(homeSock);

    writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
      checkout,
      tmp: process.env.TMPDIR || '',
      home: process.env.HOME || '',
      checkoutSock,
      tmpSock,
      homeSock,
      onTmpfs,
    }));
  `;

  repo = await shardRepository('gy-4685-repo', [], {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module' }),
    'graphyard.json': JSON.stringify({
      delivery: { mode: 'local', applications: [{ id: 'app', kind: 'static', directory: 'public', build: null }] },
    }),
    'public/index.html': 'ok\n',
    'scripts/check-sockets.mjs': checkScript,
    'e2e/cases/socket-path.json': JSON.stringify({
      id: 'socket-path',
      title: 'Unix socket 60 chars deep under checkout listens',
      tags: ['api'],
      target: 'any',
      required: false,
      steps: [{ kind: 'command', name: 'listen on 60-char checkout socket', run: 'node scripts/check-sockets.mjs', timeoutSeconds: 30 }],
    }),
  });

  restoreEnv = patchEnv({
    GRAPHYARD_TRIAL_IMAGE: image,
    GRAPHYARD_STANDIN_NODE_MODULES: join(repository, 'node_modules'),
    PATH: `${hosts.bin}:${process.env.PATH}`,
  });
});

after(() => restoreEnv?.());

test(`${proof} — e2e shard on a stub build machine runs from a short durable root so a 60-char socket under checkout listens and cleans up`, { timeout: 120_000 }, async () => {
  const run: ChildRun = (command, args, options) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, ...options?.env, PATH: `${hosts.bin}:${process.env.PATH}` } });

  const remote = await catalogHosts({
    root: repo.root,
    commit: repo.sha,
    image,
    hosts: ['gy-compute@box'],
    run,
    deadline: Date.now() + 90_000,
    read: async (named, transport) => (await readShardHosts(named, run, 2, transport)).map((reading, index) => index === 0
      ? { ...reading, cores: 2, busy: 2, steal: 0, celsius: null }
      : { ...reading, cores: 4, busy: 0, steal: 0, celsius: 45, away: false }),
  });

  try {
    assert.equal(remote.hosts.length, 1, 'stub build machine is ready for e2e');
    const results = await remote.run('gy-compute@box', 0, ['e2e:socket-path']);
    assert.equal(results.length, 1, `expected one case result: ${JSON.stringify(results)}`);
    assert.deepEqual(
      [results[0]?.proof, results[0]?.executed, results[0]?.failed, results[0]?.failingStep ?? null],
      ['e2e:socket-path', 1, 0, null],
      `e2e shard socket check must pass: ${JSON.stringify(results[0])}`,
    );
  } finally {
    await remote.close();
  }

  const info = JSON.parse(await readFile(recordFile, 'utf8')) as {
    checkout: string;
    tmp: string;
    home: string;
    checkoutSock: string;
    tmpSock: string;
    homeSock: string;
    onTmpfs: boolean;
  };
  assert.equal(info.onTmpfs, false, `shard checkout must sit on durable storage, not tmpfs (${info.checkout})`);
  assert.ok(Buffer.byteLength(info.checkoutSock) <= 107, `checkout socket path must fit 108-byte limit, got ${Buffer.byteLength(info.checkoutSock)}: ${info.checkoutSock}`);
  assert.ok(Buffer.byteLength(info.tmpSock) <= 107, `tmp socket path must fit 108-byte limit, got ${Buffer.byteLength(info.tmpSock)}: ${info.tmpSock}`);
  assert.ok(Buffer.byteLength(info.homeSock) <= 107, `home socket path must fit 108-byte limit, got ${Buffer.byteLength(info.homeSock)}: ${info.homeSock}`);

  // Container mount: real --read-only Docker containers on build machines must bind-mount the short root writable.
  const shardRoot = dirname(dirname(info.checkout));
  const creates = await dockerCreates(hosts.state('box'));
  assert.ok(creates.length >= 1, 'stub build machine created a container for the e2e shard');
  const mounts = creates.at(-1)!.filter((_, index, argv) => argv[index - 1] === '--mount');
  assert.ok(
    mounts.includes(`type=bind,src=${shardRoot},dst=${shardRoot}`),
    `e2e container must bind-mount its short root writable (${shardRoot}): ${JSON.stringify(mounts)}`,
  );

  // Cleanup: the shard's short root directory is removed after the e2e shard ends.
  assert.equal(existsSync(shardRoot), false, `shard root ${shardRoot} must be removed after the shard finishes`);
});
