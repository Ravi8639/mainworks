import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withDatabase } from './helpers/postgres.js';
import { Engine } from '../src/engine.js';
import { assembleServices, authenticate, humanSignIn, mintWorkerIdentity, mintReporterIdentity, mintCaretakerIdentity } from '../src/server/auth.js';

const owner = { id: 'owner', role: 'admin', sessionKind: 'human' } as const;

test('integration:authenticate-one-query — issued, rotated, revoked and unknown bearers take at most one database query', async () => {
  const store = await withDatabase('authenticate-one-query');
  try {
    await store.init();
    const services = assembleServices(new Engine(store, 120, 'owner/project'), [{ ...owner, token: 'configured-owner' }]);
    const signIn = humanSignIn(services);
    const human = await signIn.redeem(signIn.issue(owner, true).code);
    const worker = await mintWorkerIdentity(services, owner, 'worker');
    const reporter = await mintReporterIdentity(services, owner, 'reporter');
    const caretaker = await mintCaretakerIdentity(services, owner);
    const operatorToken = 'operator-token-for-test-12345678901234567890';
    await services.operatorAgents.setup(owner, { id: 'operator', displayName: 'Operator', capabilities: [], scope: { repositories: ['owner/project'] }, token: operatorToken, reason: 'Test issuance' }, 'setup');
    let queries = 0;
    for (const pool of [store.pool, store.leasePool]) {
      const query = pool.query.bind(pool);
      pool.query = ((...args: any[]) => { queries++; return (query as any)(...args); }) as typeof pool.query;
    }
    async function check(token: string, id: string | null, lease = false) {
      queries = 0;
      if (id) assert.equal((await authenticate(services, `Bearer ${token}`, 'owner/project', lease ? 'POST' : 'GET', lease ? '/api/work/GY-1/heartbeat' : '/api/status')).id, id);
      else await assert.rejects(authenticate(services, `Bearer ${token}`, 'owner/project'), { status: 401 });
      assert.ok(queries <= 1, `${token.split('_')[0]} authentication used ${queries} queries`);
    }
    for (const [token, id] of [['configured-owner', 'owner'], [human.token, 'owner'], [worker.token, 'worker'], [reporter.token, 'reporter'], [caretaker.token, 'caretaker'], [operatorToken, 'operator']] as const) await check(token, id);
    await check(worker.token, 'worker', true);
    await check('unknown-token', null);
    await signIn.signOut(human.token); await check(human.token, null);
    const replacement = await mintWorkerIdentity(services, owner, 'worker');
    await check(worker.token, null); await check(replacement.token, 'worker');
    const rotated = 'rotated-operator-token-12345678901234567890';
    await services.operatorAgents.rotate(owner, 'operator', { token: rotated, transitionSeconds: 0, reason: 'Rotate' }, 'rotate');
    await check(operatorToken, null); await check(rotated, 'operator');
    await services.operatorAgents.revoke(owner, 'operator', { reason: 'Revoke' }, 'revoke');
    await check(rotated, null);
    for (const prefix of ['gyh_', 'gyw_', 'gyr_', 'gyk_']) await check(`${prefix}unknown`, null);
  } finally { await store.close(); }
});
