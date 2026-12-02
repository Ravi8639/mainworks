import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { allocateSessionCheckout, removeSessionCheckout } from '../src/install/worktree-root.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('session cleanup keeps the shared root available to concurrent launches (GY-4631)', async () => {
  const { root } = await gitRepo({ label: 'cleanup-shared-root' });
  const base = await temporaryDirectory('cleanup-shared-root-sessions');
  const allocate = () => allocateSessionCheckout(base, 'review', 'GY-1', 'a'.repeat(40), randomUUID());
  const first = await allocate();
  await writeFile(join(first.directory, 'evidence'), 'failed registration');
  await removeSessionCheckout(root, base, first.directory);
  // A concurrent allocator may already have created this parent and be about to mkdir its child.
  assert.deepEqual(await readdir(base), [], 'cleanup removes the session, never the shared parent');
  const [second, third] = await Promise.all([allocate(), allocate()]);
  assert.notEqual(second.directory, third.directory);
  await removeSessionCheckout(root, base, second.directory);
  assert.deepEqual(await readdir(base), [third.directory.split('/').at(-1)]);
  await removeSessionCheckout(root, base, third.directory);
  assert.deepEqual(await readdir(base), []);
});
