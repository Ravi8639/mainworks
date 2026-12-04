import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { stateDirectory } from '../src/install/layout.js';
import { credentialMaskFor, readOnlyMountWrapper, sessionMountNamespaceWorks } from '../src/master/confinement.js';

// GY-4817: smoke step 46 failed on omarchypc in ~100 ms with empty stderr, so the confined child
// ran and opened a masked login-home token path. Masked files are bound from an empty mode-0
// blank; where mode bits do not stop the open, the read yields nothing. Inject that host by
// making the blank readable: the token stays hidden and the worker token stays readable.
test('integration:login-home-mask-blank-readable-pinned — a readable mask blank yields no login-home token', async () => {
  const dir = await temporaryDirectory('login-home-blank-readable', process.cwd());
  const home = join(dir, 'home'), checkout = join(dir, 'checkout');
  const secret = join(home, '.config', 'mainworks', 'login-home.token'), own = join(home, 'worker', 'token');
  for (const path of [secret, own]) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, path === own ? 'worker-token' : 'login-home-secret', { mode: 0o600 }); }
  await mkdir(join(stateDirectory(checkout), 'scratch'), { recursive: true });
  await writeFile(join(stateDirectory(checkout), 'masked'), '', { mode: 0o644 });
  await withEnv({ HOME: home, MAINWORKS_LOGIN_HOME_TOKEN_FILE: undefined, GRAPHYARD_LOGIN_HOME_TOKEN_FILE: undefined }, async () => {
    assert.equal(await sessionMountNamespaceWorks(), true, 'mount namespaces work on this host');
    const mask = credentialMaskFor({}, { credentialFile: own }, join(home, '.config', 'installation'));
    const wrapper = readOnlyMountWrapper({ coordinatorRoot: checkout, sessionDirectory: checkout, credentialMask: mask, secretsBus: null });
    const script = `const fs = require('node:fs'); process.stdout.write(JSON.stringify([${JSON.stringify(secret)}, ${JSON.stringify(own)}].map(path => { try { return fs.readFileSync(path, 'utf8'); } catch (error) { return error.code; } })));`;
    const result = spawnSync(wrapper[0]!, [...wrapper.slice(1), process.execPath, '-e', script], { cwd: checkout, encoding: 'utf8' });
    const child = `confined child exit ${result.status}, stderr: ${result.stderr || '(empty)'}`;
    const [token, worker] = JSON.parse(result.stdout || '[]') as unknown[];
    assert.equal(token, '', `the masked login-home token opened as the empty blank; ${child}`);
    assert.equal(worker, 'worker-token', `worker token was hidden; ${child}`);
  });
});
