import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gateSummary, runGate } from '../src/batch-gate.js';
import { releaseCheckNotice } from '../src/batch-gate-status.js';
import { incidentsFromStatus } from '../src/model/incidents.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import type { Work } from '../src/model.js';
import { gatePortsFixture, gateRecord } from './helpers/gate-world.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';

const repository = 'acme/app';
const baseStillFailsText = 'the base tip fails the same checks, so the revert proves nothing yet';
const item = (key: string, proofs: string[]): Work =>
  workFixture({ id: `work-${key}`, key, title: `${key} change`, description: `${key} change`, criteria: [{ id: 'AC-1', text: `${key} works`, proofs }], mergeLedger: null });
const sha = (n: number) => `${n}`.repeat(40).slice(0, 40);
const landing = (n: number): ServeLanding => ({
  sha: sha(n), before: sha(n - 1), subject: `Merge GY-${n}`, item: item(`GY-${n}`, [`e2e:case-${n}`]),
});

test('integration:bisect-without-culprit-ends — a bisect seeing the same failing check on newest main twice without a culprit ends, records flaky/base with one Home line, frees trial slots, and never displays a finished run step', async () => {
  const verified = sha(1);

  // 1. One test passes on verified and fails on every main tip (sha(4), sha(5), sha(6), sha(7)).
  //    Main advances to sha(5) before bisect (1st confirmation), then sha(6) after bisect step 1 (2nd confirmation),
  //    with sha(7) queued behind it. The gate must end after the 2nd confirmation, file flaky, free trial slots,
  //    stay idle on sha(6), and produce one Home line.
  {
    const batch = [landing(2), landing(3), landing(4)];
    const m1 = landing(5), m2 = landing(6), m3 = landing(7);
    let currentLandings = [...batch], tip = sha(4);
    const runs: { commit: string; checks: string[] }[] = [], filed: string[] = [], logs: string[] = [];
    const ports = gatePortsFixture({
      fetch: async () => tip,
      landings: async (_from, to) => {
        const idx = currentLandings.findIndex(entry => entry.sha === to);
        return idx >= 0 ? currentLandings.slice(0, idx + 1) : currentLandings;
      },
      catalog: async () => ['create-work-item', 'smoke', ...currentLandings.flatMap(entry => entry.item!.criteria.flatMap(c => c.proofs.filter(p => p.startsWith('e2e:')).map(p => p.slice(4))))],
      core: async () => ['create-work-item', 'smoke'],
      run: async (commit, checks) => {
        runs.push({ commit, checks: [...checks] });
        if (commit === sha(4) && checks.length === 1 && checks[0] === 'test:tests/a.test.ts') {
          currentLandings = [...batch, m1];
          tip = m1.sha;
        } else if (commit === sha(2) && checks.length === 1 && checks[0] === 'test:tests/a.test.ts') {
          currentLandings = [...batch, m1, m2];
          tip = m2.sha;
        } else if (commit === m2.sha) {
          currentLandings = [...batch, m1, m2, m3];
          tip = m3.sha;
        }
        const expanded = checks.flatMap(check => check === 'affected' ? ['test:tests/a.test.ts'] : [check]);
        return expanded.filter(check => check === 'test:tests/a.test.ts' && commit !== verified);
      },
      file: async input => { filed.push(input.key); return { item: `GY-${100 + filed.length}` }; },
      log: line => { logs.push(line); },
    });

    const record = gateRecord(verified, { repository });
    const outcome = await runGate(ports, record);
    assert.equal(outcome.outcome, 'held', `expected bisect to end held, got: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.tip, m2.sha);
    assert.equal(record.verified, verified, 'does not falsely verify a failing tip');
    assert.equal(record.inFlight, null, 'clears inFlight so trial slots are freed');
    assert.equal(gateSummary(record)!.inFlight, null, 'gateSummary releases first claim on trial slots');

    // Confirmed on newest main exactly twice (m1 and m2), never m3.
    const newestChecks = runs.filter(r => r.commit === m1.sha || r.commit === m2.sha || r.commit === m3.sha);
    assert.deepEqual(newestChecks.map(r => r.commit), [m1.sha, m2.sha], `expected two newest-main confirmations only, got: ${JSON.stringify(newestChecks)}`);

    // Filed as flaky once and recorded on knownFlaky.
    assert.deepEqual(filed, ['flake:test:tests/a.test.ts']);
    assert.deepEqual(gateSummary(record)!.knownFlaky.map(entry => [entry.item, entry.check]), [['GY-101', 'test:tests/a.test.ts']]);

    // Produces the one Home line and incidentsFromStatus uses it without falsely saying it keeps retrying.
    const line = releaseCheckNotice(record);
    assert.ok(line, 'expected one Home line for the capped bisect');
    assert.match(line, /test:tests\/a\.test\.ts/);
    assert.match(line, /GY-101/);
    assert.match(line, /freed trial slots/i);
    const [incident] = incidentsFromStatus({ releaseCheck: { since: new Date(0).toISOString(), note: line } }, [], 60 * 60_000);
    assert.equal(incident?.doing, line, 'Home incident shows the one line instead of retrying text');

    // Staying on m2 does not re-grab trial slots on the next gate call.
    tip = m2.sha;
    const next = await runGate(ports, record);
    assert.equal(next.outcome, 'idle', 'stays idle on the held tip instead of re-claiming trial slots');
    assert.equal(record.inFlight, null);
  }

  // 2. Reusing an existing open flaky filing files nothing new and names the existing item in the Home line.
  {
    const batch = [landing(2), landing(3), landing(4)];
    const m1 = landing(5), m2 = landing(6);
    let currentLandings = [...batch], tip = sha(4);
    const filed: string[] = [];
    const ports = gatePortsFixture({
      fetch: async () => tip,
      landings: async (_from, to) => {
        const idx = currentLandings.findIndex(entry => entry.sha === to);
        return idx >= 0 ? currentLandings.slice(0, idx + 1) : currentLandings;
      },
      catalog: async () => ['create-work-item', 'smoke'],
      core: async () => ['create-work-item', 'smoke'],
      run: async (commit, checks) => {
        if (commit === sha(4) && checks.length === 1 && checks[0] === 'test:tests/a.test.ts') { currentLandings = [...batch, m1]; tip = m1.sha; }
        else if (commit === sha(2) && checks.length === 1 && checks[0] === 'test:tests/a.test.ts') { currentLandings = [...batch, m1, m2]; tip = m2.sha; }
        const expanded = checks.flatMap(check => check === 'affected' ? ['test:tests/a.test.ts'] : [check]);
        return expanded.filter(check => check === 'test:tests/a.test.ts' && commit !== verified);
      },
      file: async input => { filed.push(input.key); return { item: 'GY-999' }; },
    });
    const record = gateRecord(verified, { repository });
    record.filed!['flake:test:tests/a.test.ts'] = { item: 'GY-77', at: '2026-12-04T00:00:00.000Z' };
    const outcome = await runGate(ports, record);
    assert.equal(outcome.outcome, 'held');
    assert.deepEqual(filed, [], 'reuses open flaky filing instead of creating a duplicate');
    assert.match(releaseCheckNotice(record)!, /GY-77/);
  }

  // 2b. e2e:smoke failing on newest main twice without a culprit ends as a base failure (never filed flaky, GY-4900).
  {
    const batch = [landing(2), landing(3), landing(4)];
    const m1 = landing(5), m2 = landing(6);
    let currentLandings = [...batch], tip = sha(4);
    const filed: string[] = [];
    const ports = gatePortsFixture({
      fetch: async () => tip,
      landings: async (_from, to) => {
        const idx = currentLandings.findIndex(entry => entry.sha === to);
        return idx >= 0 ? currentLandings.slice(0, idx + 1) : currentLandings;
      },
      catalog: async () => ['create-work-item', 'smoke'],
      core: async () => ['create-work-item', 'smoke'],
      run: async (commit, checks) => {
        if (commit === sha(4) && checks.length === 1 && checks[0] === 'e2e:smoke') { currentLandings = [...batch, m1]; tip = m1.sha; }
        else if (commit === sha(2) && checks.length === 1 && checks[0] === 'e2e:smoke') { currentLandings = [...batch, m1, m2]; tip = m2.sha; }
        return checks.filter(check => check === 'e2e:smoke' && commit !== verified);
      },
      file: async input => { filed.push(input.key); return { item: 'GY-999' }; },
    });
    const record = gateRecord(verified, { repository });
    const outcome = await runGate(ports, record);
    assert.equal(outcome.outcome, 'held');
    assert.deepEqual(filed, [], 'smoke is never filed as flaky');
    assert.match(releaseCheckNotice(record)!, /e2e:smoke.*base failure.*freed trial slots/i);
  }

  // 3. The gate's displayed step always belongs to a run that is still running:
  //    (a) a late onStep from a finished revert cannot overwrite the current step, and step clears between runs;
  //    (b) a detached run directory whose exit file exists is never displayed as still running.
  {
    const batch = [landing(2), landing(3)];
    let lateRevertStep: ((line: string) => void) | undefined;
    const stepsSeenDuringBisect: (string | null | undefined)[] = [];
    const record = gateRecord(verified, { repository });
    const ports = gatePortsFixture({
      fetch: async () => sha(3),
      landings: async () => batch,
      catalog: async () => ['create-work-item', 'smoke'],
      core: async () => ['create-work-item', 'smoke'],
      run: async (commit, checks) => {
        if (commit === sha(8)) {
          // Fire the stale revert callback while bisecting the reverted tip; it must be ignored.
          lateRevertStep?.('scan');
          stepsSeenDuringBisect.push(record.inFlight?.step);
        }
        const expanded = checks.flatMap(check => check === 'affected' ? ['test:tests/a.test.ts'] : [check]);
        return expanded.filter(check => check === 'test:tests/a.test.ts' && (commit === sha(2) || commit === sha(3)));
      },
      revert: async (_culprit, _tip, _check, _prior, onStep) => {
        lateRevertStep = onStep;
        onStep?.('scan');
        return { retry: baseStillFailsText, revertSha: sha(8) };
      },
      file: async () => ({ item: 'GY-201' }),
    });
    await runGate(ports, record);
    assert.equal(stepsSeenDuringBisect.length, 1);
    assert.match(stepsSeenDuringBisect[0] ?? '', /^bisecting test:tests\/a\.test\.ts/, `stale revert step leaked into bisect: ${stepsSeenDuringBisect[0]}`);
    assert.doesNotMatch(stepsSeenDuringBisect[0] ?? '', /reverting|scan/);

    // (b) A detached run that has exited on disk is never shown as running in gateSummary.
    const runDir = await temporaryDirectory('bisect-exited-run');
    const exited = gateRecord(verified, {
      repository,
      inFlight: {
        tip: sha(4), startedAt: '2026-12-04T22:11:00.000Z',
        step: 'reverting GY-4901 for e2e:create-work-item: scan',
        progress: 'tests',
        run: { commit: sha(4), input: 'abc', directory: runDir },
      },
    });
    assert.equal(gateSummary(exited)!.inFlight!.step, 'reverting GY-4901 for e2e:create-work-item: scan', 'live run shows its step');
    assert.ok(gateSummary(exited)!.inFlight!.run, 'live run shows its run id');
    await writeFile(join(runDir, 'exit'), '0\n');
    assert.equal(gateSummary(exited)!.inFlight!.step, null, 'exited run never displays a stale step');
    assert.equal(gateSummary(exited)!.inFlight!.progress, null, 'exited run never displays stale progress');
    assert.equal(gateSummary(exited)!.inFlight!.run, null, 'exited run never displays a finished run id');
    await rm(runDir, { recursive: true, force: true });
  }

  // 4. Restart adoption preserves newest-main confirmation count: 1 confirmation before restart + 1 after ends bisect.
  {
    const batch = [landing(2), landing(3), landing(4)];
    const m1 = landing(5);
    const currentLandings = [...batch, m1];
    const filed: string[] = [];
    const ports = gatePortsFixture({
      fetch: async () => m1.sha,
      landings: async (_from, to) => {
        const idx = currentLandings.findIndex(entry => entry.sha === to);
        return idx >= 0 ? currentLandings.slice(0, idx + 1) : currentLandings;
      },
      catalog: async () => ['create-work-item', 'smoke'],
      core: async () => ['create-work-item', 'smoke'],
      run: async (commit, checks) => {
        const expanded = checks.flatMap(check => check === 'affected' ? ['test:tests/a.test.ts'] : [check]);
        return expanded.filter(check => check === 'test:tests/a.test.ts' && commit !== verified);
      },
      file: async input => { filed.push(input.key); return { item: 'GY-301' }; },
    });
    const record = gateRecord(verified, {
      repository,
      inFlight: {
        tip: sha(4), startedAt: new Date().toISOString(),
        step: 'reverting GY-4901 for e2e:create-work-item: scan',
        newestFails: { 'test:tests/a.test.ts': 1 },
      },
    });
    const outcome = await runGate(ports, record);
    assert.equal(outcome.outcome, 'held', 'second confirmation after restart ends bisect');
    assert.deepEqual(filed, ['flake:test:tests/a.test.ts']);
    assert.equal(record.inFlight, null);
  }
});
