import './helpers/temp-dirs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeWriterIdle, mergeWriterReads, mergeWriterStep } from '../src/daemon/cycle-merge-writer.js';
import { boundDaemonState, daemonStateSchema, emptyDaemonState } from '../src/daemon/state.js';
import { baseFailureReason, type MergeTrialRun } from '../src/merge-writer/executor.js';
import type { ChildRun } from '../src/child-runner.js';
import type { Cycle } from '../src/daemon/cycle.js';
import type { Work } from '../src/model/work.js';
import { cycleConfig, refusedLedger, sha, testStageItem } from './helpers/merge-writer-cycle.js';

// GY-3140: main failed unit:model-purity and the merge writer kept trialling unrelated heads for
// 20-30 minutes each, only to refuse every one with the base failure. While a base failure is
// recorded on main's current tip, a head that is neither a hotfix nor a base repair starts no trial
// (GY-3563): it is refused at once with the base failure and trialled once main moves on.

const start = Date.parse('2030-06-01T00:00:00Z');
const broken = sha('broken-main'), repaired = sha('repaired-main');
const unrelated = sha('unrelated-head'), repair = sha('repair-head'), earlier = sha('earlier-head');
const failingTest = 'tests/failing.test.ts';

const config = cycleConfig({ run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });

const reason = baseFailureReason({ tip: broken, files: [failingTest], tests: ['unit:failing'] });
const refusedOn = (key: string, head: string, why: string) => refusedLedger(key, head, broken, why, 'host-fault');

const item = (id: string, key: string, head: string, created: number, extra: Partial<Work> = {}): Work =>
  ({ ...testStageItem(key, 1, start, { createdAt: created, head, baseTip: broken, files: [] }), id, ...extra });

/** A git host whose main tip is `tip.at`; the failing test imports src/lib.ts, which the repair head changes and the unrelated head does not. */
function substitutedGit(tip: { at: string }): ChildRun {
  const sources: Record<string, string> = { [failingTest]: "import { value } from '../src/lib.js';\n", 'src/lib.ts': 'export const value = 1;\n', 'src/app.ts': 'export const app = 1;\n' };
  const changes: Record<string, string> = { [unrelated]: 'src/app.ts\n', [repair]: 'src/lib.ts\n' };
  return async (command, args) => {
    const argv = args.slice(args[0] === '-C' ? 2 : 0), [verb] = argv;
    if (verb === 'fetch' || verb === 'update-ref' || verb === 'push') return '';
    if (verb === 'rev-parse' && argv.at(-1) === 'refs/remotes/origin/main^{commit}') return `${tip.at}\n`;
    if (verb === 'rev-parse' && argv.at(-1)!.endsWith('^{commit}')) return `${argv.at(-1)!.slice(0, 40)}\n`;
    if (verb === 'rev-list') return '';
    if (verb === 'merge-tree') return `${sha('tree')}\0`;
    if (verb === 'commit-tree') return `${sha(`merge:${argv.at(-3)}`)}\n`;
    if (verb === 'ls-tree') return `${Object.keys(sources).join('\n')}\n`;
    if (verb === 'show' && argv[1] === '-s') return '1\n1\n';
    if (verb === 'show') return sources[argv[1]!.split(':')[1]!]!;
    if (verb === 'diff') { const range = argv.at(-1)!; return range.includes('...') ? changes[range.split('...')[1]!] ?? '' : 'src/lib.ts\n'; }
    throw new Error(`substituted git has no answer for: ${argv.join(' ')}`);
  };
}

test('unit:base-failure-holds-unrelated-trials — while main fails, only the base repair is trialled; the rest are refused at once and trialled once main moves on', async () => {
  const tip = { at: broken }, trialled: string[] = [], probes: string[] = [], recorded: { key: string; event: any }[] = [], performed: any[] = [];
  const reads = mergeWriterReads(config, '/repo/checkout', substitutedGit(tip), {
    base: 'main',
    record: async (target, event) => { recorded.push({ key: target.key, event }); return {}; },
    // GY-4779: the writer's own bisect probe (key `base-revert`) is a trial of the failing test on main, never of a head; the stub passes it, so no landing is red and the hold stays.
    trial: async (input): Promise<MergeTrialRun> => { (input.key === 'base-revert' ? probes : trialled).push(input.key!); return { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: [failingTest], proofs: { 'unit:item-works': { executed: 1, failed: 0 } } }; },
  });
  const state = emptyDaemonState(config);
  // GY-3 is the head whose trial found the base failure (since returned to its worker); GY-1 (older, so first in the queue) touches nothing the failing test selects; GY-2 is the repair.
  const recorder = item('w3', 'GY-3', earlier, start - 9_000, { mergeLedger: refusedOn('GY-3', earlier, reason), reworkRequested: true });
  const work = [item('w1', 'GY-1', unrelated, start - 5_000), item('w2', 'GY-2', repair, start - 1_000, { title: `Base branch main fails unit test: ${failingTest}` }), recorder];
  let clock = start;
  const step = async () => { clock += 1000; await mergeWriterStep({ state, effects: { mergeWriter: reads, persist: async () => {}, rework: async () => {} }, now: () => clock, snapshot: { work }, performed } as unknown as Cycle); await mergeWriterIdle(state); };

  await step();
  assert.deepEqual(trialled, ['GY-2'], 'only the repair head is trialled while main fails');
  assert.deepEqual(probes, [], 'the bisect waits for the repair\'s trial: it takes main as it stands once no flight is live');
  const held = recorded.filter(entry => entry.key === 'GY-1');
  assert.deepEqual(held.map(entry => entry.event), [{ kind: 'refused', head: unrelated, reason, cause: 'host-fault' }], 'the unrelated head is refused at once with the base failure, no intent and no trial');
  assert.match(state.actions[`merge-writer-base-hold:GY-1:${unrelated}`]!.detail, /the trial slots go to its hotfixes and base repairs/);
  assert.ok(recorded.some(entry => entry.key === 'GY-2' && entry.event.kind === 'pushed'), 'the repair head is trialled and lands');

  // The ledger now holds the refusal; a second cycle on the same broken tip neither trials nor refuses it again.
  work[0] = { ...work[0]!, mergeLedger: refusedOn('GY-1', unrelated, reason) };
  work.splice(1, 1);
  const before = recorded.length;
  await step();
  assert.deepEqual(trialled, ['GY-2']);
  assert.equal(recorded.length, before, 'a held head is refused once, not on every cycle');
  assert.equal(probes.length, 1, 'the writer ran the failing test on main\'s tip once to find the merge that turned it red, and keeps the hold while no landing is red');

  // Main moves on (the repair landed and passes): the held head is queued again and trialled.
  tip.at = repaired;
  await step();
  assert.deepEqual(trialled, ['GY-2', 'GY-1'], 'once main moves past the failure, the held head is trialled');
});

test('unit:base-failure-holds-unrelated-trials — a base failure naming more failing tests than the loop state keeps is bisected and remembered within the state\'s caps, so the state still saves', async () => {
  // A refusal reason naming 25 failing test files and 60 tests (as a widespread base failure, or an older writer, records it).
  const files = Array.from({ length: 25 }, (_, index) => `tests/wide-${index}.test.ts`), tests = Array.from({ length: 60 }, (_, index) => `unit:wide-${index}`);
  const wide = `base failure: tests ${files.join(', ')} fail on the base tip ${broken} too: ${tests.join('; ')}`;
  const sources = Object.fromEntries(files.map(file => [file, "import { value } from '../src/lib.js';\n"]));
  const git: ChildRun = async (command, args) => {
    const argv = args.slice(args[0] === '-C' ? 2 : 0), [verb] = argv;
    if (verb === 'fetch' || verb === 'update-ref') return '';
    if (verb === 'rev-parse' && argv.at(-1) === 'refs/remotes/origin/main^{commit}') return `${broken}\n`;
    if (verb === 'rev-list') return '';
    // The failing tests are absent at the tip the bisect probes, so no landing is red and the hold stays.
    if (verb === 'ls-tree') return '';
    if (verb === 'show') return sources[argv[1]!.split(':')[1]!] ?? 'export const value = 1;\n';
    if (verb === 'diff') return '';
    throw new Error(`substituted git has no answer for: ${argv.join(' ')}`);
  };
  const reads = mergeWriterReads(config, '/repo/checkout', git, { base: 'main', record: async () => ({}),
    trial: async (): Promise<MergeTrialRun> => ({ build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: [], proofs: {} }) });
  const state = emptyDaemonState(config);
  const work = [item('w1', 'GY-1', unrelated, start - 5_000, { mergeLedger: refusedOn('GY-1', unrelated, wide), reworkRequested: true })];
  await mergeWriterStep({ state, effects: { mergeWriter: reads, persist: async () => {}, rework: async () => {} }, now: () => start, snapshot: { work }, performed: [] } as unknown as Cycle);
  await mergeWriterIdle(state);
  await mergeWriterStep({ state, effects: { mergeWriter: reads, persist: async () => {}, rework: async () => {} }, now: () => start + 1000, snapshot: { work }, performed: [] } as unknown as Cycle);
  const [answer] = state.mergeWriter.baseRevert?.answered ?? [];
  assert.ok(answer, JSON.stringify({ baseRevert: state.mergeWriter.baseRevert, actions: Object.values(state.actions).map(action => action.detail) }));
  assert.deepEqual([answer.failingFiles, answer.failingTests], [files.slice(0, 20), tests.slice(0, 50)], 'the first 20 files and 50 tests are kept');
  assert.doesNotThrow(() => daemonStateSchema.parse(boundDaemonState(structuredClone(state))), 'the loop state saves');
});
