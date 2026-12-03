import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

// GY-4733: smoke's GY-4551 step timed out at 120 s on loaded build machines. Timed on two starved
// cores, each of its two files spent ~3.6 s loading the server's source graph through tsx and the
// terminal file ~3 s more in the server's quadratic frame buffering of its 36 MB message. The compiled
// launch path pays off only if a run compiles just the launch tests it selected, not all of them.
test('unit:tailnet-step-fixture-cost — both GY-4551 step files load from the compiled launch bundle, a run compiles only the launch tests it selected, and the terminal frame reader buffers a large message without recopying it per chunk', async () => {
  for (const name of ['install-reached-only-on-its-tailnet', 'terminal-open-only-to-permitted-roles']) {
    const entry = JSON.parse(await readFile(new URL(`./helpers/compiled-launch-tests.d/${name}.json`, import.meta.url), 'utf8'));
    assert.equal(entry, `tests/${name}.test.ts`, `${name} is declared on the compiled launch path`);
  }
  const runner = await readFile(new URL('./helpers/run-tests.ts', import.meta.url), 'utf8');
  assert.match(runner, /buildLaunchTests\(scratch, selection\.args\)/, 'the runner compiles only the selected launch tests');
  const terminal = await readFile(new URL('../src/server/terminal.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(terminal, /pending = Buffer\.concat\(\[pending, chunk\]\)/, 'readFrames does not recopy everything buffered on every chunk');
  assert.doesNotMatch(terminal, /\.map\(\(byte, index\) => byte \^ mask/, 'readFrames unmasks without a callback per byte');
});
