import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from '../tests/helpers/temp-dirs.js';
import { withEnv } from '../tests/helpers/env.js';
import { gitRepo } from '../tests/helpers/git-repo.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
test('remote shards keep real install-move sockets short and clean scratch after passing and failing cases', { timeout: 120_000 }, async () => {
  const disk = await temporaryDirectory('shard-socket-disk'), links = await temporaryDirectory('shard-socket-links');
  const alias = join(links, 'disk');
  await symlink(disk, alias);
  const scratch = await withEnv({ TMPDIR: alias }, () => temporaryDirectory('shard-socket-path'));
  const observed = join(scratch, 'observed.json');
  const { root } = await gitRepo({ root: join(scratch, 'long-remote-trial-allocation', 'repo'), files: {
    'graphyard.json': JSON.stringify({ delivery: { mode: 'local', applications: [{ id: 'site', kind: 'static', directory: 'site' }], cases: { socket: 'site', failure: 'site' } } }),
    'site/index.html': '<h1>fixture</h1>',
    'observe.cjs': `require('fs').writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ tmp: process.env.TMPDIR, cwd: process.cwd(), real: require('fs').realpathSync(process.env.TMPDIR) }));`,
    'e2e/cases/socket.json': JSON.stringify({ id: 'socket', title: 'Real install move under a remote shard', tags: ['api'], target: 'any', required: false, steps: [
      { kind: 'command', name: 'observe scratch', run: 'node observe.cjs', timeoutSeconds: 30 },
      { kind: 'command', name: 'real socket, refusal, failed copy and successful move', run: `node --import '${join(repo, 'node_modules/tsx/dist/loader.mjs')}' '${join(repo, 'tests/helpers/run-tests.ts')}' '${join(repo, 'tests/install-move-skips-mask-and-never-strands-an-install.test.ts')}'`, timeoutSeconds: 60 },
    ] }),
    'e2e/cases/failure.json': JSON.stringify({ id: 'failure', title: 'A failed case still cleans its scratch', tags: ['api'], target: 'any', required: false, steps: [{ kind: 'command', name: 'record then fail', run: 'node observe.cjs && exit 1', timeoutSeconds: 30 }] }),
  } });
  for (const name of ['socket', 'failure']) {
    await writeFile(join(root, 'list'), `e2e/cases/${name}.json\n`);
    let status = 0;
    try { execFileSync(process.execPath, ['--import', join(repo, 'node_modules/tsx/dist/loader.mjs'), join(repo, 'scripts/e2e-shard.mjs'), 'list', 'records', '90000'], { cwd: root, stdio: 'pipe' }); }
    catch (error: any) { status = error.status; }
    const records = await readFile(join(root, 'records'), 'utf8');
    assert.equal(status, name === 'socket' ? 0 : 1, records);
    const paths = JSON.parse(await readFile(observed, 'utf8'));
    assert.ok(paths.real.startsWith(`${await realpath(scratch)}/`), 'temporary files stay on the allocation disk');
    assert.equal(existsSync(paths.cwd), false, 'shard checkout is removed');
    assert.equal(existsSync(dirname(dirname(paths.tmp))), false, 'short temporary alias directory is removed');
  }
});
