import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { allocateSessionCheckout, removeSessionCheckout } from '../src/install/worktree-root.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('session cleanup removes an empty root and concurrent launches recreate it (GY-4631)', async () => {
  const { root } = await gitRepo({ label: 'cleanup-shared-root' });
  const base = await temporaryDirectory('cleanup-shared-root-sessions');
  const allocate = () => allocateSessionCheckout(base, 'review', 'GY-1', 'a'.repeat(40), randomUUID());
  const first = await allocate();
  await writeFile(join(first.directory, 'evidence'), 'failed registration');
  await removeSessionCheckout(root, base, first.directory);
  await assert.rejects(readdir(base), { code: 'ENOENT' }, 'cleanup removes the empty shared parent');
  const [second, third] = await Promise.all([allocate(), allocate()]);
  assert.notEqual(second.directory, third.directory);
  await removeSessionCheckout(root, base, second.directory);
  assert.deepEqual(await readdir(base), [third.directory.split('/').at(-1)]);
  await removeSessionCheckout(root, base, third.directory);
  await assert.rejects(readdir(base), { code: 'ENOENT' });
  for (let attempt = 0; attempt < 100; attempt++) {
    const previous = await allocate();
    const [, next] = await Promise.all([removeSessionCheckout(root, base, previous.directory), allocate()]);
    await writeFile(join(next.directory, 'evidence'), 'live session');
    assert.deepEqual(await readdir(base), [next.directory.split('/').at(-1)]);
    await removeSessionCheckout(root, base, next.directory);
  }
});
