import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { headlessReviewAnswer, reviewPrompt, reviewRetryPrompt, reviewRoundSection } from '../src/reviewer.js';

const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

// GY-5103 re-recorded the five product digests: the page-refusal rule replaced the product questions' closing sentence, and the product-only walkthrough, head, evidence and screenshot lines were tightened to stay within the word budget.
// GY-5270 re-recorded the four control-plane code-review digests: blockingStandardSection added the page-guard/seed/data-layout-guard-ignore blocking line and tightened the opening sentence to stay within the 700-word budget.
test('unit:reviewer-size — src/reviewer.ts keeps prompt text byte-identical (GY-4581)', () => {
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
    'ed9ce4e38236b6a568ee45827df4c3d751ad2baa4608df1ff375e897ea5aa507',
    '0e5475645321afc65d7c6a7fff044f9979729322090121ad026f883bf2bcba13',
    '3bc2ea667d05c04d1eab82a247ac5275b90d518e0cc0ca01d487436955c11625',
    '32fec6fac7547efbac03a0f65e8d5864129ba41e7e886f3ae0366375785b8f4e',
    '54efcb7f26c49a45d6a9e4e57df2a887551a056f5c7cc77c8de75a5082f64ae4',
    '31748f4e624328ec3a6d8a38b716cada3eb4725fd7b81d2aa9e2cc7932261c74',
    '760cb9490a3405c44551e1ab8376d66dacd532f2de2797945595ffcad6423fbf',
    '062db6439f09b0ed912ab690b8f3dc30e2d64344961d5d9f3bb1595a486b1671',
    '130af6a77dec211d2d1f201fd477493f80eaf7f957edf192c390c8584601d38c',
    '15fa6ed3e130551dd2c3aa18e5a101f3c8e6de0c1881e8343d09eeb89fbd779b',
    '334a3f41516c3a4436ecd18113c8d757498b5d416ca1611cd208f71e3d563838',
  ];
  assert.deepEqual(actualDigests, expectedDigests);
});
