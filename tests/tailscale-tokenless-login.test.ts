import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import type { Principal } from '../src/model.js';
import { signInDatabase } from './helpers/sign-in-database.js';
import { localRequest } from './helpers/local-request.js';
import { listen } from './helpers/http-server.js';
import { patchEnv } from './helpers/env.js';
import { pointServeAtSocket, type ServeStatus } from '../src/tailnet.js';

// GY-5349: a human browser needs no token. On the serve socket only tailscaled reaches, its
// Tailscale-User-Login names the person (the owner is admin, anyone else on the tailnet reads); a
// browser on this machine is the owner. requireBrowserToken in settings turns both off.
// Agent clients send no browser headers, so they still need their own scoped tokens.
function socketRequest(socketPath: string, path: string, headers: Record<string, string> = {}, method = 'GET', body?: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const sent = request({ socketPath, path, method, headers: { Host: 'mainworks.tailnet.ts.net', 'Content-Type': 'application/json', ...headers } }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }));
    });
    sent.on('error', reject);
    sent.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('e2e:tailscale-tokenless-login — tailnet and loopback browsers sign in without a token unless requireBrowserToken is on; agents keep their tokens', async () => {
  const database = await signInDatabase();
  const owner: Principal = { id: 'owner-admin', role: 'admin', sessionKind: 'human', displayName: 'Owner' };
  const adminToken = `owner-${'x'.repeat(32)}`;
  const engine = new Engine(database.store, 120, 'owner/project');
  engine.gitRunner = null;
  const http = server(engine, [{ ...owner, token: adminToken }]);
  const { port, url, close } = await listen(http);
  const directory = await mkdtemp(join(tmpdir(), 'serve-sock-'));
  const socketPath = join(directory, 'serve.sock');
  const socket = await http.serveSocket(socketPath);
  const restoreEnv = patchEnv({ GRAPHYARD_LOCAL_VIEW_PORT: undefined, MAINWORKS_LOCAL_VIEW_PORT: undefined, GRAPHYARD_REQUIRE_BROWSER_TOKEN: undefined, MAINWORKS_REQUIRE_BROWSER_TOKEN: undefined });
  try {
    const setOwner = await localRequest(url, '/api/owner', { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` }, body: { name: 'Owner', email: 'Owner@Example.com' } });
    assert.equal(setOwner.status, 200, JSON.stringify(setOwner.body));
    const browser = { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin', Authorization: 'Bearer' };

    // The owner on the tailnet is the owner admin; an invited tailnet user reads.
    const ownerTailnet = await socketRequest(socketPath, '/api/status', { 'Tailscale-User-Login': 'owner@example.com', 'Sec-Fetch-Site': 'none' });
    assert.equal(ownerTailnet.status, 200, JSON.stringify(ownerTailnet.body));
    assert.deepEqual([ownerTailnet.body.actor.id, ownerTailnet.body.actor.role, ownerTailnet.body.actor.sessionKind], ['owner-admin', 'admin', 'human']);
    const invited = await socketRequest(socketPath, '/api/status', { 'Tailscale-User-Login': 'friend@example.com' });
    assert.equal(invited.status, 200, JSON.stringify(invited.body));
    assert.deepEqual([invited.body.actor.id, invited.body.actor.role, invited.body.actor.sessionKind], ['friend@example.com', 'reader', 'human']);
    // Tailscale's header is trusted on the serve socket alone, and never from a cross-site page.
    assert.equal((await socketRequest(socketPath, '/api/status')).status, 401, 'no login on the serve socket');
    assert.equal((await socketRequest(socketPath, '/api/status', { 'Tailscale-User-Login': 'owner@example.com', Origin: 'http://evil.example', 'Sec-Fetch-Site': 'cross-site' })).status, 401);
    assert.equal((await localRequest(url, '/api/status', { headers: { Host: 'mainworks.tailnet.ts.net', 'Tailscale-User-Login': 'owner@example.com' } })).status, 401, 'TCP port ignores the header');
    // The owner on the tailnet acts as the owner: a write goes through.
    const ownerWrite = await socketRequest(socketPath, '/api/owner', { 'Tailscale-User-Login': 'owner@example.com', Origin: 'http://mainworks.tailnet.ts.net', 'Sec-Fetch-Site': 'same-origin' }, 'POST', { name: 'Owner', email: 'owner@example.com' });
    assert.equal(ownerWrite.status, 200, JSON.stringify(ownerWrite.body));
    assert.equal((await socketRequest(socketPath, '/api/owner', { 'Tailscale-User-Login': 'friend@example.com', 'Sec-Fetch-Site': 'same-origin' }, 'POST', { name: 'Friend', email: 'friend@example.com' })).status, 403);

    // A browser on this machine is the owner admin by default, for reads and writes alike.
    const local = await localRequest(url, '/api/status', { headers: browser });
    assert.equal(local.status, 200, JSON.stringify(local.body));
    assert.deepEqual([local.body.actor.id, local.body.actor.role, local.body.actor.sessionKind], ['owner-admin', 'admin', 'human']);
    assert.equal((await localRequest(url, '/api/owner', { method: 'POST', headers: browser, body: { name: 'Owner', email: 'owner@example.com' } })).status, 200);
    // A cross-site page on this machine gets nothing.
    assert.equal((await localRequest(url, '/api/status', { headers: { ...browser, Origin: 'http://evil.example', 'Sec-Fetch-Site': 'cross-site' } })).status, 401);

    // Agent clients send no browser headers: tokenless they stay at most the local reader and cannot act.
    const agentRead = await localRequest(url, '/api/status');
    assert.deepEqual([agentRead.status, agentRead.body.actor?.role], [200, 'reader']);
    assert.equal((await localRequest(url, '/api/caretaker/reports', { method: 'POST', body: { report: {} } })).status, 401);
    assert.equal((await localRequest(url, '/api/owner', { method: 'POST', body: { name: 'Agent', email: 'agent@example.com' } })).status, 401);
    // Their scoped tokens still work and still name the agent, not the owner.
    const minted = await localRequest(url, '/api/caretaker-identity', { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(minted.status, 200, JSON.stringify(minted.body));
    const caretaker = await localRequest(url, '/api/status', { headers: { ...browser, Authorization: `Bearer ${minted.body.token}` } });
    assert.deepEqual([caretaker.status, caretaker.body.actor.id, caretaker.body.actor.role], [200, 'caretaker', 'caretaker']);
    assert.equal((await localRequest(url, '/api/status', { headers: { ...browser, Authorization: 'Bearer not-a-token' } })).status, 401, 'a wrong token is refused, never the owner');

    // requireBrowserToken in settings: every tokenless browser request is refused.
    process.env.MAINWORKS_REQUIRE_BROWSER_TOKEN = 'true';
    assert.equal((await localRequest(url, '/api/status', { headers: browser })).status, 401);
    assert.equal((await socketRequest(socketPath, '/api/status', { 'Tailscale-User-Login': 'owner@example.com' })).status, 401);
    assert.equal((await socketRequest(socketPath, '/api/status', { 'Tailscale-User-Login': 'friend@example.com' })).status, 401);
    assert.equal((await localRequest(url, '/api/status', { headers: { ...browser, 'Sec-Fetch-Site': 'none' } })).status, 401, 'a typed address too');
    const headerless = await localRequest(url, '/api/status');
    assert.deepEqual([headerless.status, headerless.body.actor?.role], [200, 'reader'], 'a local agent read is unchanged');
    const withToken = await localRequest(url, '/api/status', { headers: { ...browser, Authorization: `Bearer ${adminToken}` } });
    assert.deepEqual([withToken.status, withToken.body.actor.role], [200, 'admin']);
  } finally {
    restoreEnv();
    await new Promise<void>(resolve => socket.close(() => resolve()));
    await close();
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('e2e:tailscale-tokenless-login — upgrade points the tailnet mapping at the serve socket, once, and leaves other ports alone', async () => {
  const socket = '/install/compose/serve/serve.sock';
  const status: ServeStatus = { TCP: { '4310': {}, '8080': {} }, Web: {
    'host.tailnet.ts.net:4310': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4310' } } },
    'host.tailnet.ts.net:8080': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } },
  } };
  const calls: string[][] = [];
  // A stand-in tailscale CLI that applies serve commands to its status, as tailscaled does.
  const tailscale = async (args: string[]) => {
    calls.push(args);
    if (args[1] === 'status') return JSON.stringify(status);
    const port = args[2].replace(/^--https?=/, '');
    status.Web![`host.tailnet.ts.net:${port}`] = { Handlers: { '/': { Proxy: args[3] } } };
    return '';
  };
  assert.match(await pointServeAtSocket('4310', socket, tailscale) ?? '', /serve socket \(port 4310\)/);
  assert.deepEqual(calls[1], ['serve', '--bg', '--http=4310', `unix:${socket}`]);
  assert.equal(status.Web!['host.tailnet.ts.net:8080'].Handlers!['/'].Proxy, 'http://127.0.0.1:8080', 'another app keeps its mapping');
  // A second upgrade finds it already on the socket and changes nothing.
  assert.equal(await pointServeAtSocket('4310', socket, tailscale), null);
  assert.equal(calls.length, 3);
  // A refused serve says what to run.
  status.Web!['host.tailnet.ts.net:4310'] = { Handlers: { '/': { Proxy: 'http://127.0.0.1:4310' } } };
  const refused = await pointServeAtSocket('4310', socket, async args => { if (args[1] === 'status') return JSON.stringify(status); throw Object.assign(new Error('x'), { stderr: 'Access denied: serve config denied' }); });
  assert.match(refused ?? '', /did not finish \(Access denied: serve config denied\)/);
});
