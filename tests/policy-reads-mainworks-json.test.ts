import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkoutRepositoryPolicy, repositoryPolicy } from '../src/model-boundary/repository-policy';
import { loadProjectDelivery } from '../src/model-boundary/project-applications';
import { declaredServe } from '../src/merge-writer/e2e-trial';
import { trialTestGateStatus } from '../src/merge-writer/trial';
import { readAppOnboarding } from '../src/app-feature-check';
import { declaredBuildArgv, packageManager } from '../src/package-manager';
import { environmentRows } from '../src/app-environments';
import { pointRepositoryRoot } from './helpers/repository-root';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const declaration = (port: number, check: string) => JSON.stringify({
  risk: { sensitive: [{ rule: `rule-${port}`, glob: 'secret/**' }] },
  e2e: {
    serve: { command: `node serve.js ${port}`, url: `http://127.0.0.1:${port}/`, readySeconds: 5 },
    environments: { [`env-${port}`]: { up: `up-${port}`, down: `down-${port}`, maxConcurrent: 1 } },
  },
  featureMap: [{ name: `feature-${port}`, url: `/${port}`, traps: [] }],
  delivery: {
    mode: 'local',
    candidateMaxChanges: port - 4100,
    mergeGate: { preMerge: [{ check, command: `npm run ${check}` }, { check: 'build', command: `npm run build-${port}` }] },
  },
});

async function fixture(files: Record<string, string>) {
  const root = await temporaryDirectory('policy-mainworks');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  return root;
}

function reads(root: string) {
  const restore = pointRepositoryRoot(root);
  try {
    const manager = packageManager(root);
    return {
      serve: declaredServe(root).serve?.url ?? null,
      checkout: checkoutRepositoryPolicy(root).risk.sensitive.map(entry => entry.rule),
      inForce: repositoryPolicy().e2e.serve?.url ?? null,
      delivery: loadProjectDelivery({}, root).candidateMaxChanges,
      checks: trialTestGateStatus(root),
      features: readAppOnboarding(root).features.map(feature => feature.name),
      build: declaredBuildArgv(root, manager),
      environments: environmentRows(root, null).filter(row => row.name !== 'local').map(row => row.name),
    };
  } finally { restore(); }
}

test('unit:policy-reads-mainworks-json — trial serve resolution and the merge writer policy read take mainworks.json, else graphyard.json, identically', async () => {
  const onlyMainworks = reads(await fixture({ 'mainworks.json': declaration(4101, 'lint') }));
  const onlyLegacyName = reads(await fixture({ 'graphyard.json': declaration(4101, 'lint') }));
  assert.equal(onlyMainworks.serve, 'http://127.0.0.1:4101/');
  assert.deepEqual(onlyMainworks.checkout, ['rule-4101']);
  assert.equal(onlyMainworks.inForce, 'http://127.0.0.1:4101/');
  assert.equal(onlyMainworks.delivery, 1);
  assert.deepEqual(onlyMainworks.checks, { configured: true, via: 'checks', checks: ['lint'] });
  assert.deepEqual(onlyMainworks.features, ['feature-4101']);
  assert.deepEqual(onlyMainworks.build, ['npm', 'run', 'build-4101']);
  assert.deepEqual(onlyMainworks.environments, ['env-4101']);
  assert.deepEqual(onlyMainworks, onlyLegacyName, 'identical content reads identically from either file');

  const both = reads(await fixture({ 'mainworks.json': declaration(4102, 'lint'), 'graphyard.json': declaration(4103, 'typecheck') }));
  assert.equal(both.serve, 'http://127.0.0.1:4102/');
  assert.deepEqual(both.checkout, ['rule-4102']);
  assert.equal(both.inForce, 'http://127.0.0.1:4102/');
  assert.equal(both.delivery, 2);
  assert.deepEqual(both.checks, { configured: true, via: 'checks', checks: ['lint'] });
  assert.deepEqual(both.features, ['feature-4102']);
  assert.deepEqual(both.build, ['npm', 'run', 'build-4102']);
  assert.deepEqual(both.environments, ['env-4102']);
});
