import { test } from 'node:test';
import assert from 'node:assert/strict';
import { masterMission, masterPrompt } from '../src/master/harness.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { loopConfig } from './helpers/loop-fixture.js';

// GY-5053: the Lead prompt's "bypass gates" became "bypass a gate unasked" (two words more) while
// master-mission-line's word counts stayed put, so the batch gate's sweep failed on main.
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
const base = loopConfig({ cliPath: '/bin/graphyard.mjs', credentialFile: '/credentials/master.token', hostId: 'host' });
const configs: [MasterConfig, number][] = [
  [base, 198],
  [{ ...base, supervision: 'supervised' } as MasterConfig, 239],
  [{ ...base, repository: 'cryptob1/graphyard' }, 161],
];

test('unit:e2e-master-mission-line-pinned — the counted prompt carries the Lead\'s gate rule, so the word counts track it', () => {
  for (const [config, before] of configs) {
    const rest = masterPrompt(config).slice(masterMission.length + 1);
    assert.match(rest, /weaken requirements, or bypass a gate unasked\. /, `${config.repository} prompt keeps the gate rule`);
    assert.equal(words(rest), before, `${config.repository} (${config.supervision ?? 'autonomous'}) prompt beside the mission`);
  }
});
