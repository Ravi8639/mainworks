import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('integration:login-home-every-role-borrows — the whole file passes with read-only system temp directories and redirected TMPDIR', async () => {
  const root = resolve('.graphyard');
  await mkdir(root, { recursive: true });
  const redirected = await temporaryDirectory('login-home-redirected-tmp', root);
  const probe = join(redirected, 'probe.mjs');
  await writeFile(probe, `
    import assert from 'node:assert/strict';
    import { writeFile, readFile } from 'node:fs/promises';
    import { temporaryDirectory } from ${JSON.stringify(new URL('./helpers/temp-dirs.ts', import.meta.url).href)};
    for (const parent of ['/tmp', '/var/tmp']) {
      await assert.rejects(temporaryDirectory('login-home-readonly-probe', parent), { code: 'EROFS' });
    }
    const writable = await temporaryDirectory('login-home-writable-probe');
    await writeFile(writable + '/probe', 'writable');
    assert.equal(await readFile(writable + '/probe', 'utf8'), 'writable');
  `);
  const { NODE_TEST_CONTEXT: _, ...environment } = process.env;
  const { stdout } = await promisify(execFile)('bwrap', [
    '--bind', '/', '/', '--ro-bind', '/tmp', '/tmp', '--ro-bind', '/var/tmp', '/var/tmp',
    '--bind', process.cwd(), process.cwd(), '--setenv', 'TMPDIR', redirected,
    '--', process.execPath, '--import', 'tsx', '--import', probe, '--test', '--test-reporter=tap',
    'tests/login-home-every-role-borrows.test.ts',
  ], { env: environment, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  assert.match(stdout, /# fail 0/);
});
