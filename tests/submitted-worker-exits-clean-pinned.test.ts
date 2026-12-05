import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { runTests } from './helpers/run-tests.js';

// The submission is committed before its response reaches the worker. A renewal can
// observe that commit and stop the worker before it writes its local marker.
// Hold only that response: the real submit, renew, stop and refusal paths still run.
const seam = `
import { ServerResponse } from 'node:http';
const end = ServerResponse.prototype.end;
ServerResponse.prototype.end = function (...args) {
  if (this.req?.url?.endsWith('/submit') && this.statusCode === 200) {
    console.log('GY-4826: held committed submit response');
    return this;
  }
  return end.apply(this, args);
};
`;

test('unit:submitted-worker-exits-clean-pinned — submission survives the supervisor stopping the worker before its submit response arrives', async () => {
  const preload = join(await temporaryDirectory('submitted-worker-pinned'), 'preload.mjs');
  await writeFile(preload, seam);
  const result = await runTests({
    args: ['tests/submitted-worker-exits-clean.test.ts'],
    stdio: 'pipe',
    environment: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}`.trim() },
  });
  assert.match(result.stdout, /GY-4826: held committed submit response/, 'the response seam must exercise a real committed submission');
  assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
});
