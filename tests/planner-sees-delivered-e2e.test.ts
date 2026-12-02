import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { recordTestSelection } from '../src/merge-writer/test-selection.js';
import { plannerE2eWorld } from './helpers/planner-fixture.js';
import { cycleUntil, worldLoop } from './helpers/pipeline-world.js';

// GY-3845: on a running test install the planner prompt contains a recently delivered item's title
// and labels testSelection shares as of reachable and of all tests.
test('e2e:planner-sees-delivered — on a running test install the planner prompt contains a recently delivered item title', { timeout: 120_000 }, async () => {
  const p = await plannerE2eWorld('planner-sees-delivered', { openOnlySnapshot: true });
  try {
    // Deliver one real item through the running test install.
    const deliveredTitle = 'Record per-file trial test timings';
    const submitted = await p.world.submit(deliveredTitle, { 'site/note.txt': 'delivered\n' });
    const mergeLoop = worldLoop(p.world, { gate: false });
    await cycleUntil(mergeLoop, `${submitted.key} delivered`, async () => (await p.world.work()).find(item => item.id === submitted.id)?.stage === 'done');
    const afterMerge = (await p.world.work()).find(item => item.id === submitted.id)!;
    assert.equal(afterMerge.stage, 'done', 'submitted item was delivered on the running test install');
    assert.ok(afterMerge.delivery?.mergedAt, 'delivered item records mergedAt');

    // Record a trial selection on the install checkout so testSelection is populated.
    await mkdir(join(p.world.root, '.graphyard'), { recursive: true });
    await recordTestSelection(p.world.root, { selected: 6, reachable: 8, all: 12, key: submitted.key, files: ['proof.cjs'] });

    await p.cycle();

    const { prompts } = p;
    assert.equal(prompts.length, 1, 'planner session launched once');
    const prompt = prompts[0]!;
    assert.ok(prompt.includes(`${submitted.key}: ${deliveredTitle}`), 'planner prompt contains the recently delivered item key and title');
    assert.match(prompt, /delivered in the last (?:7|seven) days/i, 'planner prompt lists delivered items under their own heading');
    assert.match(prompt, /75%\s+of reachable/i, 'planner prompt labels selection share of reachable');
    assert.match(prompt, /50%\s+of all tests/i, 'planner prompt labels selection share of all tests');
  } finally {
    await p.close();
  }
});
