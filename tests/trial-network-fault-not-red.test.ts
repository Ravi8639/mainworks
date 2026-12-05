import { test } from 'node:test';
import assert from 'node:assert/strict';
import { networkFaultHost } from '../src/merge-writer/trial.js';
import { reportTrialHostFault } from '../src/daemon/control-plane.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { loopEffects } from './helpers/loop-fixture.js';
import { cycleConfig,mergeWriterReadsFixture } from './helpers/merge-writer-cycle.js';

// GY-3249: Huck's merge trials failed at next/font fetching from Google Fonts, each counted a red
// head, and Huck's master worked around it in Huck's repository. A trial step that fails fetching
// from an external host runs once more; failing so again it is a trial-host fault: no verdict, no
// refusal, no rework, and the loop reports it upstream once per host. The fixture's build fetches
// from an unresolvable host (.invalid never resolves).

const host = 'fonts.graphyard-fixture.invalid';


test('e2e:trial-network-fault-not-red — the external host is read from resolver, socket and next/font failures; loopback and plain build errors are the head\'s', () => {
  assert.equal(networkFaultHost('TypeError: fetch failed\n  [cause]: Error: getaddrinfo ENOTFOUND fonts.googleapis.com'), 'fonts.googleapis.com');
  assert.equal(networkFaultHost('Error: getaddrinfo EAI_AGAIN registry.npmjs.org'), 'registry.npmjs.org');
  assert.equal(networkFaultHost('Error: connect ECONNREFUSED 142.250.72.10:443'), '142.250.72.10');
  assert.equal(networkFaultHost('Failed to fetch `Inter` from Google Fonts.'), 'fonts.googleapis.com');
  assert.equal(networkFaultHost(['Failed to compile.', '', 'src/app/layout.tsx', 'An error occurred in `next/font`.', '', 'TypeError: Cannot read properties of null (reading \'1\')'].map(line => `@hello-huck/sites:build: ${line}`).join('\n')), 'fonts.googleapis.com', 'Huck\'s turbo-prefixed next/font crash');
  assert.equal(networkFaultHost('An error occurred in `next/font`.\n\nUnknown font `Intr`'), null, 'a font the repository misnamed is the head\'s');
  assert.equal(networkFaultHost('Error: connect ECONNREFUSED 127.0.0.1:5432'), null, 'a loopback service is the build\'s own');
  assert.equal(networkFaultHost('src/index.ts(3,1): error TS2304: Cannot find name \'x\'.'), null);
});

const config = (repository: string, upstream = false) => cycleConfig({
  repository, masterAgentName: 'graphyard-master-game', ...(upstream ? { upstream: { url: 'https://upstream.example', credentialFile: '/outside/upstream.token' } } : {}),
});

test('e2e:trial-network-fault-not-red — a non-Mainworks install files the trial-host fault upstream once per host, or raises one attention line; never into the managed repository', async () => {
  const local: string[] = [], filed: { key: string; title: string }[] = [], lines: string[] = [];
  const mergeWriter = mergeWriterReadsFixture({ createWork: async (_input: unknown, key: string) => { local.push(key); return { key: 'GY-1' }; } });
  const fileUpstream: DaemonEffects['fileUpstream'] = async (input, key) => { filed.push({ key, title: input.title }); return { key: 'GY-900' }; };
  const withUpstream = { state: emptyDaemonState(config('owner/game', true)), effects: loopEffects({ mergeWriter, fileUpstream }), clock: Date.now(), log: (line: string) => lines.push(line), config: config('owner/game', true) };
  for (let cycle = 0; cycle < 3; cycle++) await reportTrialHostFault(withUpstream, host);
  assert.deepEqual(filed.map(entry => entry.key), [`trial-host-fault:${host}`], 'filed once to the upstream install');
  assert.match(filed[0]!.title, new RegExp(`cannot fetch from ${host.replace(/\./g, '\\.')}`));
  const without = { ...withUpstream, state: emptyDaemonState(config('owner/game')), effects: loopEffects({ mergeWriter }), config: config('owner/game') };
  lines.length = 0;
  for (let cycle = 0; cycle < 3; cycle++) await reportTrialHostFault(without, host);
  assert.equal(lines.filter(line => /attention failed: Mainworks fault: merge trials cannot fetch from/.test(line)).length, 1, 'one attention line across cycles');
  assert.deepEqual(local, [], 'nothing is filed into owner/game');
});
