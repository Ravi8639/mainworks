import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeWriterIdle, mergeWriterReads, mergeWriterStep, mergeWriterSummary } from '../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { baseFailureReason, type MergeRecordEvent, type MergeTrialRun } from '../src/merge-writer/executor.js';
import type { ChildRun } from '../src/child-runner.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { Work } from '../src/model/work.js';
import { cycleConfig, iso, ledgerOf, sha, testStageItem } from './helpers/merge-writer-cycle.js';

// GY-4815: when a recorded base failure clears on a later base tip, every item whose current
// candidate was refused only for that base failure is re-queued for trial within one merge-writer
// cycle without waiting out baseFailureHoldMs or Lead action; items refused for anything else stay unchanged.

const start = Date.parse('2030-06-01T01:28:00Z');
const red = sha('red-main'), stillRed = sha('still-red-main'), green = sha('green-main');
const head1 = sha('head-1'), head2 = sha('head-2'), head3 = sha('head-3'), head4 = sha('head-4'), head5 = sha('head-5');
const failingTest = 'tests/reviewer-size.test.ts';
const baseReason = baseFailureReason({ tip: red, files: [failingTest], tests: ['unit:reviewer-size'] });

const config = cycleConfig({ run: { mergeWriter: { deployKeyFile: '/keys/deploy', parallel: 2 } } });

const refusedRecently = (key: string, head: string, atMs: number, reason: string, cause: 'host-fault' | 'trial-failed' | 'conflict') =>
  ledgerOf(key, [
    { kind: 'intent', head, baseTip: red, mergeSha: sha(`refused:${key}:${head}`), risk: 'normal', at: iso(atMs) },
    { kind: 'refused', head, reason, cause },
  ] as MergeRecordEvent[])!;

const item = (id: string, key: string, head: string, createdAt: number, extra: Partial<Work> = {}): Work =>
  ({ ...testStageItem(key, 10, start, { createdAt, head, baseTip: red, files: [`src/${key.toLowerCase()}.ts`] }), id, type: 'bug', ...extra });

function substitutedGit(tip: { at: string }): ChildRun {
  const sources: Record<string, string> = {
    [failingTest]: "import { limit } from '../src/reviewer.js';\n",
    'src/reviewer.ts': 'export const limit = 1038;\n',
    'src/unrelated.ts': 'export const x = 1;\n',
  };
  const mainSince: Record<string, string> = {
    [stillRed]: 'src/unrelated.ts\n',
    [green]: `${failingTest}\n`,
  };
  return async (_command, args) => {
    const argv = args.slice(args[0] === '-C' ? 2 : 0), [verb] = argv;
    if (verb === 'fetch' || verb === 'update-ref' || verb === 'push') return '';
    if (verb === 'rev-parse' && argv.at(-1) === 'refs/remotes/origin/main^{commit}') return `${tip.at}\n`;
    if (verb === 'rev-parse' && argv.at(-1)!.endsWith('^{commit}')) return `${argv.at(-1)!.slice(0, 40)}\n`;
    if (verb === 'rev-list') return '';
    if (verb === 'merge-tree') {
      if (argv.includes(head4)) throw Object.assign(new Error('merge conflict'), { status: 1, stdout: `${sha('conflict-tree')}\0CONFLICT (content): Merge conflict in src/app.ts\n`, stderr: '' });
      return `${sha('tree')}\0`;
    }
    if (verb === 'commit-tree') return `${sha(`merge:${argv.at(-3)}`)}\n`;
    if (verb === 'ls-tree') return `${Object.keys(sources).join('\n')}\n`;
    if (verb === 'show' && argv[1] === '-s') return '1\n1\n';
    if (verb === 'show') return sources[argv[1]!.split(':')[1]!]!;
    if (verb === 'diff') {
      const range = argv.at(-1)!;
      if (argv.includes('--name-status')) return `M\tsrc/change.ts\n`;
      return mainSince[range] ?? '';
    }
    throw new Error(`substituted git has no answer for: ${argv.join(' ')}`);
  };
}

test('integration:base-failure-clear-requeues — when a base failure clears, items refused only for that base failure are re-queued within one cycle while items refused for other causes stay unchanged', async () => {
  const tip = { at: red };
  const trialled: string[] = [];
  const recorded: { key: string; event: MergeRecordEvent }[] = [];
  const performed: unknown[] = [];

  const gy1 = item('w1', 'GY-1', head1, start - 20 * 60_000, {
    mergeLedger: refusedRecently('GY-1', head1, start - 7 * 60_000, baseReason, 'host-fault'),
  });
  const gy2 = item('w2', 'GY-2', head2, start - 18 * 60_000, {
    mergeLedger: refusedRecently('GY-2', head2, start - 5 * 60_000, baseReason, 'host-fault'),
  });
  const gy3 = item('w3', 'GY-3', head3, start - 16 * 60_000, {
    mergeLedger: refusedRecently('GY-3', head3, start - 6 * 60_000, 'trial failed: tests/gy3.test.ts failed', 'trial-failed'),
  });
  const gy4 = item('w4', 'GY-4', head4, start - 14 * 60_000, {
    mergeLedger: refusedRecently('GY-4', head4, start - 4 * 60_000, 'conflict: src/app.ts', 'conflict'),
  });
  const gy5 = item('w5', 'GY-5', head5, start - 12 * 60_000, {
    mergeLedger: refusedRecently('GY-5', head5, start - 2 * 60_000, 'trial failed: docker daemon restarted mid-run', 'host-fault'),
  });
  const work = [gy1, gy2, gy3, gy4, gy5];

  const reads = mergeWriterReads(config, '/repo/checkout', substitutedGit(tip), {
    base: 'main',
    record: async (target, event) => { recorded.push({ key: target.key, event }); return {}; },
    // GY-4779: the writer's own bisect probe (key `base-revert`) runs the failing test on main, never a head; the stub passes it, so no landing is red and the hold stays.
    trial: async (input): Promise<MergeTrialRun> => {
      if (input.key !== 'base-revert') trialled.push(input.key!);
      return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: [failingTest], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } };
    },
  });
  const placed = { ...reads, cores: 8, parallel: 2, memory: async () => ({ totalBytes: 16 * 2 ** 30, availableBytes: 16 * 2 ** 30 }) };
  const state = emptyDaemonState(config);
  let clock = start;
  const step = async () => {
    clock += 1000;
    await mergeWriterStep({ state, effects: { mergeWriter: placed, persist: async () => {}, rework: async () => {} }, now: () => clock, snapshot: { work }, performed } as unknown as Cycle);
    await mergeWriterIdle(state);
  };

  // While main is still red (and after an unrelated commit), neither base-refused item is queued or trialled.
  await step();
  assert.deepEqual([...trialled], [], 'nothing trials while the base failure still stands on red');
  assert.deepEqual(mergeWriterSummary(state.mergeWriter).queue, [], 'nothing is queued while held on red');

  tip.at = stillRed;
  await step();
  assert.deepEqual([...trialled], [], 'an unrelated commit on main does not clear the base failure');
  assert.deepEqual(mergeWriterSummary(state.mergeWriter).queue, [], 'base-refused items stay unqueued while main stays red');

  // Main moves to green (modifying the failing test): within ONE merge-writer cycle, with no Lead
  // action and well within baseFailureHoldMs, both GY-1 and GY-2 are queued for trial again.
  tip.at = green;
  await step();
  const queued = mergeWriterSummary(state.mergeWriter).queue;
  assert.deepEqual(queued.map(entry => entry.key), ['GY-1', 'GY-2'], 'both items refused only for the cleared base failure are queued for trial in one cycle');
  assert.ok(queued.every(entry => !(entry as { waiting?: string }).waiting), 'neither re-queued item is held waiting for a green base');
  assert.deepEqual(recorded.filter(entry => entry.event.kind === 'pushed').map(entry => entry.key).sort(), ['GY-1', 'GY-2'], 'both cleared items run through trial and push');

  // Items refused for other causes (trial-failed, conflict, non-base host-fault) are unchanged and not re-queued.
  assert.ok(recorded.some(entry => entry.key === 'GY-1' && entry.event.kind === 'refused' && entry.event.cause === 'stale'), 'GY-1 base-failure refusal is cleared as stale on the ledger');
  assert.ok(recorded.some(entry => entry.key === 'GY-2' && entry.event.kind === 'refused' && entry.event.cause === 'stale'), 'GY-2 base-failure refusal is cleared as stale on the ledger');
  assert.ok(!recorded.some(entry => entry.key === 'GY-3' && entry.event.kind === 'refused' && entry.event.cause === 'stale'), 'trial-failed item is not cleared as a base failure');
  assert.ok(!recorded.some(entry => entry.key === 'GY-4' && entry.event.kind === 'refused' && entry.event.cause === 'stale'), 'conflict item is not cleared as a base failure');
  assert.ok(!recorded.some(entry => entry.key === 'GY-5' && entry.event.kind === 'refused' && entry.event.cause === 'stale'), 'non-base host-fault item is not cleared as a base failure');
  assert.ok(!trialled.includes('GY-3') && !trialled.includes('GY-4') && !trialled.includes('GY-5'), 'items refused for other causes are not trialled');
});

test('integration:base-failure-clear-requeues — persisted refusals clear through the record route and both candidates land', { timeout: 90_000 }, async () => {
  const { pipelineWorld, loopReads, worldLoop, git } = await import('./helpers/pipeline-world.js');
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const world = await pipelineWorld('base-clear-records');
  try {
    const first = await world.submit('First waiting change', { 'first.txt': 'first\n' });
    const second = await world.submit('Second waiting change', { 'second.txt': 'second\n' });
    const reads = loopReads({ ...world, snapshot: world.work }, { gate: false });
    const reason = baseFailureReason({ tip: world.base, files: ['proof.cjs'], tests: ['unit:base-check'] });
    for (const work of [first, second]) {
      const head = work.candidate!.sha;
      await reads.record(work, { kind: 'intent', head, baseTip: world.base, mergeSha: head, risk: 'normal', at: new Date().toISOString() });
      await reads.record(work, { kind: 'refused', head, reason, cause: 'host-fault' });
    }
    await assert.rejects(reads.record(first, { kind: 'refused', head: world.base, reason, cause: 'stale' }), /submitted head|candidate/);
    const loop = worldLoop(world, { gate: false, wrapMergeWriter: ports => ({ ...ports, parallel: 2,
      memory: async () => ({ totalBytes: 16 * 2 ** 30, availableBytes: 16 * 2 ** 30 }) }) });
    await loop.cycle(); await mergeWriterIdle(loop.state);
    assert.equal(world.trialLog.filter(entry => entry.key !== 'base-revert').length, 0, 'persisted base refusals prevent trials of heads (GY-4779: the bisect probe of main is no head trial)');
    assert.ok((await world.work()).every(work => work.mergeLedger?.refusal?.cause === 'host-fault'));
    git(world.checkout, 'checkout', '-q', '--detach', 'origin/main');
    await writeFile(join(world.checkout, 'proof.cjs'), "const { test } = require('node:test');\ntest('unit:declared', () => {});\n// Repaired base check.\n");
    git(world.checkout, 'add', 'proof.cjs'); git(world.checkout, 'commit', '-qm', 'Repair base check');
    git(world.checkout, 'push', '-q', 'origin', 'HEAD:main');
    await loop.cycle();
    assert.deepEqual(loop.state.mergeWriter.queue.map(work => work.key), [first.key, second.key]);
    await mergeWriterIdle(loop.state);
    assert.ok((await world.work()).every(work => work.mergeLedger?.state === 'reconciled'));
    assert.equal(git(world.origin, 'show', 'main:first.txt'), 'first');
    assert.equal(git(world.origin, 'show', 'main:second.txt'), 'second');
    assert.deepEqual(loop.reworks, []);
  } finally { await world.close(); }
});
