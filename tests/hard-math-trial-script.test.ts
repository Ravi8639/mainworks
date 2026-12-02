import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { symlink, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { importTrialScript } from '../benchmarks/hard-math/fixture.js';
import { generateTrialVerdictNonce, parseTrialVerdict, trialHarness } from '../src/merge-writer/trial-container.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);

// GY-3920: the e2e trial script reads its run nonce from stdin (GY-3914). The fixture imports it in
// the test process, whose stdin never closes, so every hard-math repair run blocked on its first merge.
test('unit:hard-math-repair-pinned — an in-process e2e trial script takes its nonce from the trial input and returns its verdict', async () => {
  const directory = await temporaryDirectory('hard-math-trial-script');
  const script = join(directory, 'run.mjs'), nonce = generateTrialVerdictNonce();
  await writeFile(script, `
import { readFileSync } from 'node:fs';
import { runTrialE2eGroup } from '${trialHarness}/src/merge-writer/e2e-trial.ts';
const nonce = readFileSync(0, 'utf8').trim();
const cases = await runTrialE2eGroup({"id":"serve","kind":"command","command":"true","url":"http://127.0.0.1:1/","readySeconds":1}, [], { worktree: ${JSON.stringify(directory)}, mergeSha: 'f'.repeat(40), env: {}, scratch: ${JSON.stringify(directory)}, budgetMs: 1000, proofs: [], holds: async () => true, log: () => {} }, 'http://127.0.0.1:1');
process.stdout.write('\\n' + "mainworks-verdict:" + nonce + ' ' + JSON.stringify(cases) + '\\n');
`);
  const output = await importTrialScript(script, `${nonce}\n`, process.cwd());
  assert.deepEqual(parseTrialVerdict(output, nonce), { ok: true, value: [], stripped: '\n' });
});

// GY-4627: compiled launch tests run under plain node (without --import tsx), so importTrialScript
// must not dynamically import the .ts e2e-trial source file from disk.
test('unit:hard-math-trial-script-bundled — importTrialScript runs under plain node without tsx when bundled', async () => {
  const directory = await temporaryDirectory('hard-math-trial-script-bundled');
  const script = join(directory, 'run.mjs'), nonce = generateTrialVerdictNonce();
  await writeFile(script, `
import { readFileSync } from 'node:fs';
import { runTrialE2eGroup } from '${trialHarness}/src/merge-writer/e2e-trial.ts';
const nonce = readFileSync(0, 'utf8').trim();
const cases = await runTrialE2eGroup({"id":"serve","kind":"command","command":"true","url":"http://127.0.0.1:1/","readySeconds":1}, [], { worktree: ${JSON.stringify(directory)}, mergeSha: 'f'.repeat(40), env: {}, scratch: ${JSON.stringify(directory)}, budgetMs: 1000, proofs: [], holds: async () => true, log: () => {} }, 'http://127.0.0.1:1');
process.stdout.write('\\n' + "mainworks-verdict:" + nonce + ' ' + JSON.stringify(cases) + '\\n');
`);
  await symlink(join(process.cwd(), 'node_modules'), join(directory, 'node_modules'));
  const entry = join(directory, 'entry.ts'), bundle = join(directory, 'entry.mjs');
  await writeFile(entry, `
import { importTrialScript } from ${JSON.stringify(join(process.cwd(), 'benchmarks/hard-math/fixture.ts'))};
const out = await importTrialScript(${JSON.stringify(script)}, ${JSON.stringify(`${nonce}\n`)}, ${JSON.stringify(process.cwd())});
process.stdout.write(out);
`);
  await build({
    entryPoints: [entry], outfile: bundle, bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external',
    define: { 'import.meta.url': '__moduleUrl', 'import.meta.dirname': '__moduleDir' },
    plugins: [{ name: 'source-paths', setup(context) {
      context.onLoad({ filter: /\.(ts|mjs|js)$/ }, async ({ path }) => ({
        contents: `const __moduleUrl = ${JSON.stringify(pathToFileURL(path).href)}; const __moduleDir = ${JSON.stringify(dirname(path))};\n${await readFile(path, 'utf8')}`,
        loader: path.endsWith('.ts') ? 'ts' : 'js',
      }));
    } }],
  });
  const { stdout } = await execFileAsync(process.execPath, [bundle], { cwd: process.cwd() });
  assert.deepEqual(parseTrialVerdict(stdout, nonce), { ok: true, value: [], stripped: '\n' });
});
