import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { commandApplication, serveHead } from '../src/merge-writer/serve-head.js';
import { serveReviewHead } from '../src/review-serve.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5141: a port chosen for a serve is no one's until the command binds it, and a busy host hands it
// to the next listen(0) first. Each local launcher then starts the command again on a fresh port. The
// command's first run gives its port up to a holder outside its process group, which no cleanup of the
// command's own can reach; every later run serves.
test('unit:e2e-smoke-pinned — a serve whose port another process took before it could bind it starts again on a fresh port', { timeout: 120_000 }, async t => {
  const checkout = process.cwd(), root = await temporaryDirectory('e2e-serve-port-taken');
  const quoted = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
  const holder = join(root, 'holder.mjs'), script = join(root, 'take-once.mjs'), markers = [join(root, 'trial.taken'), join(root, 'review.taken')];
  const taken = (port: string) => new Promise<boolean>(done => { const probe = connect(Number(port), '127.0.0.1'); probe.once('connect', () => { probe.destroy(); done(true); }); probe.once('error', () => done(false)); });
  await writeFile(holder, "import { createServer } from 'node:net';\ncreateServer().listen(Number(process.argv[2]), '127.0.0.1');\nsetTimeout(() => process.exit(0), 60_000);\n");
  await writeFile(script, [
    "import { createServer } from 'node:http';", "import { spawn } from 'node:child_process';", "import { existsSync, writeFileSync } from 'node:fs';", "import { connect } from 'node:net';",
    "const [port, marker, holder] = process.argv.slice(2), taken = () => new Promise(done => { const probe = connect(Number(port), '127.0.0.1'); probe.once('connect', () => { probe.destroy(); done(true); }); probe.once('error', () => done(false)); });",
    "if (existsSync(marker)) createServer((_request, response) => response.end('served on a fresh port')).listen(Number(port), '127.0.0.1');",
    "else {",
    "  writeFileSync(marker, ''); writeFileSync(`${marker}.port`, port);",
    "  writeFileSync(`${marker}.pid`, String(spawn(process.execPath, [holder, port], { detached: true, stdio: 'ignore' }).pid));",
    "  for (const end = Date.now() + 10_000; !await taken();) { if (Date.now() > end) process.exit(2); await new Promise(done => setTimeout(done, 20)); }",
    "  console.error(`listen EADDRINUSE: address already in use 127.0.0.1:${port}`); process.exit(1);",
    "}",
  ].join('\n'));
  const serve = (marker: string) => ({ command: `${quoted(process.execPath)} ${quoted(script)} "$GRAPHYARD_E2E_SERVE_PORT" ${quoted(marker)} ${quoted(holder)}`, url: 'http://127.0.0.1:{port}/', readySeconds: 30 });
  const env = { PATH: process.env.PATH ?? '' };
  const trial = serveHead(checkout, commandApplication(serve(markers[0])), { sha: 'a'.repeat(40), env, scratch: root, budgetMs: 60_000 });
  t.after(async () => {
    for (const marker of markers) await readFile(`${marker}.pid`, 'utf8').then(pid => process.kill(Number(pid), 'SIGKILL')).catch(() => {});
    await trial.close();
  });
  const [served, reviewed] = await Promise.all([
    trial.ready,
    serveReviewHead({ root, id: 'port-taken-review', worktree: checkout, serve: serve(markers[1]), env, containment: 'setsid' }),
  ]);
  t.after(() => reviewed.close());
  for (const [marker, url] of [[markers[0], served], [markers[1], reviewed.url]] as const) {
    const lost = await readFile(`${marker}.port`, 'utf8');
    assert.notEqual(new URL(url).port, lost, 'the serve answers on a port other than the one taken from it');
    assert.equal(await fetch(url).then(response => response.text()), 'served on a fresh port');
    assert.ok(await taken(lost), 'the process that took the first port keeps it');
  }
});
