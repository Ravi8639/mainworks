import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostShimDigest, trialVerbs } from '../src/host-shim.js';

test('unit:host-shim-shrink — src/host-shim.ts exports its shim digest and trial verbs', () => {
  assert.match(hostShimDigest, /^[a-f0-9]{64}$/);
  assert.ok(trialVerbs.length > 0);
});
