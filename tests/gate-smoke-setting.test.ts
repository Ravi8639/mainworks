import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { bootstrapGate, gateRecordPath, readGateRecord, writeGateRecord } from '../src/batch-gate.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { fleetCommand } from '../src/cli/master/fleet.js';
import { loadStoredMasterConfig, masterSettingsFromArgs, saveMasterSettings } from '../src/master/config.js';
import { herdrSubcommand, isHerdrCommand } from '../src/master/herdr.js';
import type { MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { batchGateFlights } from '../src/daemon/trial-slots.js';
import { smokeProof } from '../src/model/proof.js';
import { apiOk } from './helpers/api.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { coordinatorToken, pipelineLoop, pipelineWorld, repository, type World } from './helpers/pipeline-world.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4960: an install can turn the smoke case off in its release check (owner decision 12-05); the
// daily diagnostics still run it. The real loop over a real plane, remote and trials, the setting
// changed through the real `lead config`: with gateSmoke=off the gate leaves e2e:smoke out of its
// case list, runs every other case as before and its outcome says smoke was skipped by the owner
// setting; unset or on, it runs smoke as today. Under off, the daily diagnostics still run smoke and
// file its failing step, and a merge that changes a smoke step still runs smoke in its own trial.

const proof = 'integration:gate-smoke-setting';
/** What a batch's outcome says when the setting left its smoke out. */
const skipped = `${smokeProof} skipped by the owner setting (mainworks lead config gateSmoke=off)`;
const operator = 'gate-smoke-operator';
/** The fixture's smoke with two named steps, the first failing once a commit holds `broken`; the first logs the commit it runs on. */
const smokeCase = (log: string) => JSON.stringify({ id: 'smoke', title: 'The deploy smoke', target: 'any', required: false, steps: [
  { kind: 'command', name: 'smoke-health', run: `git rev-parse HEAD >> ${log}; test ! -e broken` },
  { kind: 'command', name: 'smoke-second', run: 'test ! -e broken-2' },
] });

type Loop = ReturnType<typeof pipelineLoop>;
type Gate = () => NonNullable<ReturnType<typeof readGateRecord>>;
/** One trial the loop ran: its item key (the gate's and the diagnostics' are `batch-gate`), its commit and the e2e cases it was asked for. */
interface Trial { key: string; commit: string; proofs: string[] }

/** The loop's cycles until `done`, failing naming the journal; a head the merge writer refused is an outcome here, not an error. */
async function cycles(loop: Loop, what: string, done: () => boolean | Promise<boolean>) {
  for (const deadline = Date.now() + 90_000; ;) {
    await loop.cycle();
    if (await done()) return;
    if (Date.now() > deadline) assert.fail(`${what}: ${loop.lines.slice(-12).join('\n')}`);
    await sleep(20);
  }
}

/** The gate's trials since `mark` on `commit`: which e2e cases each was asked for. */
const gateTrials = (trials: readonly Trial[], mark: number, commit: string) => trials.slice(mark).filter(run => run.key === 'batch-gate' && run.commit === commit);

/**
 * This install's lead checkout: the world's checkout holding the lead's own `.graphyard/master.json`,
 * with its coordinator and operator-agent credentials beside it. `write` is the file a fresh install
 * holds, with or without an operator-agent identity; `config` runs the real `mainworks lead config`.
 */
async function leadInstall(world: World) {
  const credentials = await temporaryDirectory('gate-smoke-setting-credentials');
  const token = (name: string, value: string) => { const file = join(credentials, name); writeFileSync(file, value, { mode: 0o600 }); chmodSync(file, 0o600); return file; };
  const coordinatorFile = token('coordinator.token', coordinatorToken), operatorFile = token('operator-agent.token', `gate-smoke-setting-operator-${'z'.repeat(32)}`);
  mkdirSync(join(world.checkout, '.graphyard'), { recursive: true });
  const file = join(world.checkout, '.graphyard', 'master.json');
  const write = (identity: boolean) => {
    const config = loopConfig({ ...world.config, credentialFile: coordinatorFile, cliPath: resolve('bin/graphyard.mjs'), ...(identity ? { operatorAgent: { id: operator, credentialFile: operatorFile } } : {}) });
    writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 }); chmodSync(file, 0o600);
  };
  const stored = () => loadStoredMasterConfig(world.checkout);
  /** The real `mainworks lead config FIELD=VALUE`, as the lead session runs it; what it printed. */
  const config = async (args: string[]) => {
    const printed = await fleetCommand({ id: 'config', args, root: world.checkout, master: await stored(), print: (value: unknown) => value, coordinator: { actor: { id: 'graphyard-master-app' } } } as never);
    return printed as { changed?: string[] };
  };
  /** The real `mainworks lead status`, with real git over the checkout and the plane a request away. */
  const status = async () => await masterStatusReport(world.checkout, await stored(), path => apiOk(world.url, coordinatorToken, path), async (command: string, args: string[]) =>
    isHerdrCommand(command) ? (herdrSubcommand(args)[1] === 'list' ? JSON.stringify({ agents: [] }) : '') : command === 'git' ? execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) : '') as unknown as { batchGate: { smoke: Record<string, unknown> } | null };

  return { write, stored, config, status };
}

test(`${proof} — gateSmoke=off through lead config leaves smoke out of the batch gate's case list, which says so in its outcome; unset or on, the gate runs smoke as before; the setting changes only by an operator identity, is recorded with who and when, and lead status shows it under batchGate`, { timeout: 280_000 }, async () => {
  const log = join(await temporaryDirectory('gate-smoke-setting-log'), 'ran');
  const ranAt = async () => new Set((await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean));
  // The base commit already fails smoke's first step, as main does while the owner waits for a fix.
  const world = await pipelineWorld('gate-smoke-setting', { 'e2e/cases/smoke.json': smokeCase(log), broken: 'yes\n' });
  const gateFile = gateRecordPath(world.checkout), gate: Gate = () => readGateRecord(gateFile)!;
  const filed = (key: string) => world.filings.filter(entry => entry.key === key);
  const item = async (id: string) => (await world.work()).find(entry => entry.id === id)!;
  try {
    // The rollout serves the base, and the daily diagnostics have already run.
    await writeGateRecord(gateFile, { ...bootstrapGate(repository, world.base), diagnosticsAt: new Date().toISOString() });
    const lead = await leadInstall(world);

    // AC-2: the setting takes on or off only, and changes only through an operator identity.
    assert.throws(() => masterSettingsFromArgs(['gateSmoke=maybe']), /gateSmoke takes on or off/);
    lead.write(false);
    await assert.rejects(lead.config(['gateSmoke=off']), /operator-agent identity/, 'an install with no operator-agent identity cannot turn smoke off');
    await assert.rejects(saveMasterSettings(world.checkout, masterSettingsFromArgs(['gateSmoke=off'])), /requires the master operator-agent identity/, 'a write that skips lead config is refused too');
    assert.equal((await lead.stored()).run.gateSmoke, undefined, 'a refused change writes nothing');
    lead.write(true);
    let config = await lead.stored();
    assert.deepEqual((await lead.status()).batchGate?.smoke, { on: true }, 'lead status shows smoke on while the setting is unset');

    // One loop over the install. Each cycle reads the config as the loop reloaded it, so a change applies without a restart; every trial is recorded with the cases it was asked for.
    const trials: Trial[] = [];
    const watch = (reads: MergeWriterReads): MergeWriterReads => ({
      ...reads, trial: async (mergeSha, files, asked, ...rest) => {
        trials.push({ key: asked.key, commit: mergeSha, proofs: asked.criteria.flatMap(criterion => criterion.proofs).filter(name => name.startsWith('e2e:')) });
        return reads.trial(mergeSha, files, asked, ...rest);
      },
    });
    const startLoop = () => pipelineLoop({ ...world, get config() { return config; }, snapshot: world.work }, { gate: true, wrapMergeWriter: watch });
    let loop = startLoop();
    /** One clean change that binds smoke, landed and gated: the item, the record and the loop's outcome line once the gate verified a commit holding its merge, and where the trials of that gate begin. */
    const gated = async (title: string, files: Record<string, string | null>) => {
      const mark = trials.length, change = await world.submit(title, files, { proofs: [smokeProof] });
      await cycles(loop, `${title} lands and the gate verifies it`, async () => (await item(change.id)).stage === 'done' && gate().lastOutcome?.outcome === 'verified' && gate().verified === world.main());
      const tip = world.main();
      // The flight journals its outcome line once the record is written; the cycles go on until it has.
      await cycles(loop, 'the gate journals its outcome line', () => loop.lines.some(line => line.includes(`Batch gate on ${tip.slice(0, 12)}: verified`)));
      return { item: await item(change.id), record: gate(), tip, mark, line: loop.lines.find(line => line.includes(`Batch gate on ${tip.slice(0, 12)}: verified`))! };
    };

    // AC-1 (unset): the gate runs smoke as today. It fails on the batch and on the verified commit at the same step, so the batch verifies on a known red.
    const unset = await gated('A clean change under the unset setting', { 'unset.txt': 'unset\n' });
    assert.equal(unset.record.lastOutcome!.reason, null);
    assert.ok(unset.line.endsWith(`: Batch gate on ${unset.tip.slice(0, 12)}: verified`), `the outcome line of a batch that ran smoke says nothing about skipping: ${unset.line}`);
    assert.equal(unset.record.lastOutcome!.cases![smokeProof.slice(4)], 'fail', 'the gate judged smoke');
    assert.ok(gateTrials(trials, unset.mark, unset.tip).some(run => run.proofs.includes(smokeProof)), 'the gate asked for smoke on the batch');
    assert.ok(gateTrials(trials, unset.mark, world.base).some(run => run.proofs.includes(smokeProof)), 'and on the verified commit');
    assert.ok((await ranAt()).has(world.base), 'smoke ran');
    assert.equal(filed('known-red:e2e:smoke').length, 1, 'the step is filed once');
    const otherCases = Object.fromEntries(Object.entries(unset.record.lastOutcome!.cases!).filter(([id]) => id !== smokeProof.slice(4)));
    assert.ok(Object.keys(otherCases).length > 0, `the gate's other cases: ${Object.keys(otherCases).join(', ')}`);

    // AC-2: the operator-agent identity turns it off; the setting records who and when, and lead status shows it in the gate section.
    assert.deepEqual((await lead.config(['gateSmoke=off'])).changed, ['gateSmoke']);
    config = await lead.stored();
    assert.deepEqual({ enabled: config.run.gateSmoke?.enabled, by: config.run.gateSmoke?.by }, { enabled: false, by: operator }, 'the change is recorded with who');
    assert.ok(Math.abs(Date.now() - Date.parse(config.run.gateSmoke!.at)) < 60_000, 'and with when');
    assert.deepEqual((await lead.status()).batchGate?.smoke, { on: false, by: operator, at: config.run.gateSmoke!.at }, 'lead status shows smoke off, with who set it and when');

    // AC-1 (off): the gate leaves e2e:smoke out of its case list, runs every other case as before, and its outcome says so.
    const off = await gated('A clean change under gateSmoke=off', { 'off.txt': 'off\n' });
    assert.deepEqual(Object.keys(off.item.mergeLedger!.trial!.proofs).sort(), ['e2e:fixture', 'unit:declared'], "the item's own trial leaves smoke to the gate, as before");
    assert.deepEqual(gateTrials(trials, off.mark, off.tip).map(run => run.proofs), [Object.keys(otherCases).map(id => `e2e:${id}`)], "the gate's case list is every other case, without e2e:smoke");
    assert.ok(trials.slice(off.mark).filter(run => run.key === 'batch-gate').every(run => !run.proofs.includes(smokeProof)), 'no gate trial asked for smoke: not on the batch, the verified commit or a prefix');
    assert.deepEqual(off.record.lastOutcome!.cases!, otherCases, 'every other case ran as before');
    assert.equal(off.record.lastOutcome!.reason, skipped, 'the recorded outcome reads that smoke was skipped by the owner setting');
    assert.ok(off.line.endsWith(`: Batch gate on ${off.tip.slice(0, 12)}: verified: ${skipped}`), `the loop's outcome line says so too: ${off.line}`);

    // AC-3 (off): the daily diagnostics still run smoke and still file its failing step. A day later the run is due again, and a restarted loop reads that; the old loop's flights settle first, so none writes the record over the change.
    await Promise.all([batchGateFlights.get(loop.state)?.gate, batchGateFlights.get(loop.state)?.diagnostics]);
    await writeGateRecord(gateFile, { ...gate(), diagnosticsAt: null });
    loop = startLoop();
    const dayMark = trials.length;
    await cycles(loop, 'the daily diagnostics run under gateSmoke=off', () => gate().diagnosticsAt !== null);
    const day = gate();
    assert.equal(day.diagnosticsRun?.outcome, 'failed');
    assert.match(day.diagnosticsRun?.reason ?? '', /e2e:smoke/);
    assert.ok(gateTrials(trials, dayMark, day.verified!).some(run => run.proofs.includes(smokeProof)), 'the daily run asked for smoke');
    assert.match(day.diagnosticFailures?.[smokeProof]?.detail ?? '', /smoke-health/, 'the failing step is kept');
    assert.equal(filed(`diagnostic:${smokeProof}`).length, 1, 'the step is filed');
    assert.match((await world.work()).find(entry => entry.faultKey === `diagnostic:${smokeProof}`)!.description!, /smoke-health/, 'the filing names the failing step');

    // AC-3 (off): a merge that changes a smoke step still runs smoke in its own trial: a failing one is refused, a passing one lands with smoke counted.
    const failing = await world.submit('A change that adds a failing smoke step', { 'e2e/cases/smoke.d/GY-1.json': JSON.stringify({ kind: 'command', name: 'added-step', run: 'exit 1' }) }, { proofs: [smokeProof] });
    await cycles(loop, 'the trial of a head that changes a smoke step runs smoke', async () => (await item(failing.id)).mergeLedger?.state === 'refused');
    const refused = await item(failing.id);
    assert.match(refused.mergeLedger!.refusal!.reason, /^trial failed: e2e case smoke: step 1 smoke-health/);
    assert.deepEqual(refused.mergeLedger!.trial!.proofs[smokeProof], { executed: 1, failed: 1 }, "smoke ran in the item's own trial");
    const passing = await world.submit('A change that adds a passing smoke step', { 'e2e/cases/smoke.d/GY-2.json': JSON.stringify({ kind: 'command', name: 'added-passing-step', run: 'true' }), broken: null }, { proofs: [smokeProof] });
    await cycles(loop, 'the head whose added smoke step passes lands and the gate verifies it without smoke', async () => (await item(passing.id)).stage === 'done' && gate().lastOutcome?.outcome === 'verified' && gate().verified === world.main());
    assert.deepEqual((await item(passing.id)).mergeLedger!.trial!.proofs[smokeProof], { executed: 1, failed: 0 }, "smoke ran in the item's own trial");
    assert.equal(gate().lastOutcome!.reason, skipped, 'the gate still leaves smoke out');

    // AC-2: the same identity turns it back on, recorded the same way.
    await lead.config(['gateSmoke=on']);
    config = await lead.stored();
    assert.deepEqual({ enabled: config.run.gateSmoke?.enabled, by: config.run.gateSmoke?.by }, { enabled: true, by: operator });
    assert.deepEqual((await lead.status()).batchGate?.smoke, { on: true, by: operator, at: config.run.gateSmoke!.at }, 'lead status shows smoke on again, with who set it and when');

    // AC-1 (on): the gate runs smoke again, as before the setting existed.
    const on = await gated('A clean change under gateSmoke=on', { 'on.txt': 'on\n' });
    assert.equal(on.record.lastOutcome!.reason, null);
    assert.deepEqual(gateTrials(trials, on.mark, on.tip).map(run => run.proofs), [Object.keys(unset.record.lastOutcome!.cases!).map(id => `e2e:${id}`)], 'the case list is the unset one again, smoke included');
    assert.deepEqual(on.record.lastOutcome!.cases!, { ...otherCases, [smokeProof.slice(4)]: 'pass' }, 'the gate judged smoke: it passes now that main is fixed');
  } finally { await world.close(); }
});
