import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { headlessReviewAnswer, reviewPrompt, reviewRetryPrompt, reviewRoundSection } from '../src/reviewer.js';

const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

test('unit:reviewer-size — src/reviewer.ts shrinks by at least 40 lines while keeping prompt text byte-identical (GY-4581)', () => {
  const binding = { key: 'GY-4581', pr: 12, sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyRevision: 3 };
  const cfg = { repository: 'acme/app', cliPath: '/opt/mainworks/bin/graphyard.mjs' };
  const checkout = { directory: '/var/lib/mainworks/review-1', worktree: '/var/lib/mainworks/review-1/checkout' };
  const criteria = [{ id: 'AC-1', text: 'Shrink reviewer.ts by at least 40 lines', proofs: ['e2e:smoke'] }];
  const historyWithFindings = { previousHead: 'c'.repeat(40), changesRequested: 1, earlierFindings: ['src/reviewer.ts:10 — fix'] };
  const historyPlain = { previousHead: 'c'.repeat(40), changesRequested: 1 };

  const outputs = [
    reviewPrompt(cfg, binding, checkout, undefined, criteria, historyPlain, ['src/reviewer.ts', 'web/app.tsx']),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, historyWithFindings, ['src/reviewer.ts'], null, null, null, { head: binding.sha, baseTip: binding.baseSha }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, ['src/reviewer.ts'], null, null, null, { head: binding.sha, baseTip: binding.baseSha, postMerge: { mergeSha: binding.sha } }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, ['src/reviewer.ts'], null, null, null, { head: binding.sha, baseTip: binding.baseSha, answer: headlessReviewAnswer(binding.key) }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true, previewUrl: 'http://127.0.0.1:4100/' }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true, servedUrl: 'http://127.0.0.1:4200/', answer: headlessReviewAnswer(binding.key, true, '/var/lib/mainworks/shots') }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true, noApp: true }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true }),
    headlessReviewAnswer(binding.key, true),
    reviewRetryPrompt(cfg.repository, { ...binding, checkout: checkout.directory, mode: 'control-plane', reviewRound: historyWithFindings }, criteria, cfg.cliPath),
    reviewRoundSection(binding.sha, historyWithFindings),
    reviewRoundSection(binding.sha, historyPlain),
  ];

  // Record exact SHA-256 digests of the baseline prompts so refactoring cannot alter a single byte.
  const actualDigests = outputs.map(sha);
  const expectedDigests = [
    'df5b07c118c963d524ada1ff6e75ce5ade60783f4a6cd1eed4b9f9072b4ac5a0',
    '15f004d13073e52866dc00c6336b02e713e0abf77afe08cc4215cc4cdf5b03f9',
    '8ff6dba3b0fc9564b51cfbefd2500a3a68b8a044062b7bf7467385c6abb77baf',
    '2876330b5d8ba87af3f5c484971ce0baffb10777cd7767d322188c37801288bf',
    '129fa205630d74e782732097526cbcf852b24e9e2d936ea7ec97a981917d312c',
    'eddad6e323c8a8c0c914955758069fd8911b4ea81c937f5310e164eae6ea1f6c',
    'ddc31ba4a59381b9115b040e2967e9a5d51bd3caa67ad9f7488a328506d50e85',
    '40e3ad72dcded8223ba1fb3d34bdb60df822f709f903f9590f7c1bb92511ec1f',
    '11701b31b4e879f49ce1721333289cb97e67da640a6f3d8cf46bb8b4c575f43e',
    'bb03b1467f881a7329cc9b05f1f026608a2b536f11fe43800b1501c248550e03',
    '15fa6ed3e130551dd2c3aa18e5a101f3c8e6de0c1881e8343d09eeb89fbd779b',
    '334a3f41516c3a4436ecd18113c8d757498b5d416ca1611cd208f71e3d563838',
  ];
  assert.deepEqual(actualDigests, expectedDigests);
});
