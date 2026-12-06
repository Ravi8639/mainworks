import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTests } from './helpers/run-tests.js';

// Run the actual spec, including its navigation, inverse actions and strip assertions.
// Only the first board response is late; neither the host nor any wait bound changes.
test('unit:keyboard-palette-pinned — every keyboard workload waits for the initial board response', async () => {
  const result = await runTests({
    browser: true,
    args: ['browser-tests/keyboard-palette.spec.ts', '--workers=1'],
    environment: { ...process.env, KEYBOARD_PALETTE_PIN_BOARD: '1' },
    stdio: 'pipe',
  });
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal((result.stdout.match(/pinned initial board response/g) ?? []).length, 4, 'each workload must exercise the late response');
  assert.match(result.stdout, /4 passed/);
});
