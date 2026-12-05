import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Work } from '../src/model.js';
import { buildBoard } from '../src/model/board.js';
import { NOW, board, dashboard } from './helpers/dashboard-fixture.js';
import WorkPage, { workFilters } from '../web/pages/work.js';
import WorkDetails from '../web/pages/work-details.js';
import HomePage from '../web/pages/home.js';
import GuidePage from '../web/pages/guide.js';
import FirstTimeChecklist, { showChecklist } from '../web/components/home-checklist.js';

const minute = 60_000;
const at = (offset: number) => new Date(NOW + offset).toISOString();
const sha = (seed: string) => seed.repeat(40).slice(0, 40);
const allPassed = () => ['ready', 'build', 'review', 'test', 'acceptance', 'merge'].map(name => ({ name, passed: true, reasons: [] as string[] }));
const refusing = (reasons: Record<string, string[]>) => allPassed().map(gate => reasons[gate.name]?.length ? { ...gate, passed: false, reasons: reasons[gate.name] } : gate);

const rowOf = (html: string, key: string) => {
  const start = html.indexOf(`data-row="${key}"`);
  assert.ok(start >= 0, `expected row for ${key}`);
  return html.slice(start, html.indexOf('</tr>', start));
};
const stateOf = (html: string, key: string) => /data-col="state">([^<]+)</.exec(rowOf(html, key))?.[1];
const nowOf = (html: string, key: string) => /data-col="now">([^<]+)</.exec(rowOf(html, key))?.[1];
const stuckOf = (html: string, key: string) => /data-stuck="([^"]+)"/.exec(rowOf(html, key))?.[1];
const rowsIn = (html: string) => [...html.matchAll(/data-row="([^"]+)"/g)].map(match => match[1]).sort();
const filterCount = (html: string, filter: string) => Number(new RegExp(`data-filter="${filter}">[^<]*<span class="count">(\\d+)</span>`).exec(html)?.[1]);
const badgeOf = (html: string) => /<span class="badge [^"]*" data-status-badge="[^"]+"><span class="badge-dot"[^>]*><\/span>([^<]+)<\/span>/.exec(html)?.[1];
const visibleText = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

function stateScenario(): Work[] {
  const template = board().find(item => item.key === 'GY-13')!;
  const make = (n: number, title: string, fields: Partial<Work>): Work => ({
    ...template,
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    key: `GY-${n}`,
    title,
    ready: true,
    lease: null,
    sessions: [],
    blocker: null,
    hold: false,
    reworkRequested: false,
    nextAction: undefined,
    mergeLedger: null,
    candidate: null,
    submission: null,
    ...fields,
  }) as Work;
  const candidate = (n: number, seed: string) => ({
    sha: sha(seed), baseSha: sha('b'), pr: 500 + n, branch: `graphyard/gy-${n}-1`, author: 'worker', createdAt: at(-30 * minute),
  });

  // 1. Blocked: recorded blocker
  const withBlocker = make(501, 'Task with recorded blocker', {
    stage: 'build', stageEnteredAt: at(-20 * minute), blocker: 'External API key is missing',
    gates: refusing({ ready: ['External API key is missing'], build: ['Worker has not submitted implementation for this attempt'] }),
  });

  // 2. Blocked: held out of dispatch
  const withHold = make(502, 'Task on hold', {
    stage: 'ready', stageEnteredAt: at(-15 * minute), hold: true, holdReason: 'Paused for migration', heldBy: 'operator',
    gates: refusing({ build: ['Worker has not submitted implementation for this attempt'] }),
  });

  // 3. Blocked: refused head awaiting rework with no Builder working on it
  const refusedIdle = make(503, 'Refused head awaiting rework', {
    stage: 'build', stageEnteredAt: at(-10 * minute), reworkRequested: true,
    candidate: candidate(503, '3'), submission: { epoch: 1, pr: 503 },
    mergeLedger: {
      key: 'GY-503', state: 'refused', head: sha('3'), baseTip: sha('b'), mergeSha: null, risk: 'normal',
      intentAt: at(-12 * minute), pushedAt: null, observedTip: null,
      refusal: { kind: 'merge', cause: 'trial-failed', reason: 'unit test failed' }, events: 2,
    },
    gates: refusing({ build: ['Worker has not submitted implementation for this attempt'] }),
  });

  // 4. Not blocked: refused head with an active Builder working on rework
  const refusedActive = make(504, 'Refused head with active builder', {
    stage: 'build', stageEnteredAt: at(-8 * minute), reworkRequested: true,
    candidate: candidate(504, '4'), submission: { epoch: 1, pr: 504 },
    lease: { owner: 'worker-1', epoch: 2, expiresAt: at(30 * minute) },
    mergeLedger: {
      key: 'GY-504', state: 'refused', head: sha('4'), baseTip: sha('b'), mergeSha: null, risk: 'normal',
      intentAt: at(-12 * minute), pushedAt: null, observedTip: null,
      refusal: { kind: 'merge', cause: 'trial-failed', reason: 'unit test failed' }, events: 2,
    },
    gates: refusing({ build: ['Worker has not submitted implementation for this attempt'] }),
  });

  // 5. Waiting for review (even when nextAction === null places it in board.groups.blocked)
  const waitingReview = make(505, 'Task waiting for reviewer', {
    stage: 'review', stageEnteredAt: at(-14 * minute), nextAction: null,
    candidate: candidate(505, '5'), submission: { epoch: 1, pr: 505 },
    gates: refusing({ review: ['Independent approval of the current commit is required'] }),
  });

  // 6. Queued for testing: waiting for a test slot / trial (even when nextAction === null places it in board.groups.blocked)
  const queuedTesting = make(506, 'Task waiting for test slot', {
    stage: 'test', stageEnteredAt: at(-11 * minute), nextAction: null,
    candidate: candidate(506, '6'), submission: { epoch: 1, pr: 506 },
    gates: refusing({ test: [`merge writer has not trialled ${sha('6').slice(0, 12)} on ${sha('b').slice(0, 12)}`] }),
  });

  // 7. Queued for testing: waiting in merge queue with intent (queue wait)
  const queuedTrial = make(507, 'Task queued for merge trial', {
    stage: 'merge', stageEnteredAt: at(-6 * minute),
    candidate: candidate(507, '7'), submission: { epoch: 1, pr: 507 },
    mergeLedger: {
      key: 'GY-507', state: 'intent', head: sha('7'), baseTip: sha('b'), mergeSha: null, risk: 'normal',
      intentAt: at(-5 * minute), pushedAt: null, observedTip: null, refusal: null, events: 1,
    },
    gates: refusing({ test: [`merge writer has not trialled ${sha('7').slice(0, 12)} on ${sha('b').slice(0, 12)}`] }),
  });

  // 8. Not blocked: board puts it in blocked group because of a violation, with no blocker/hold/refused head
  const withViolation = make(508, 'Task with violation only', {
    stage: 'build', stageEnteredAt: at(-9 * minute), violations: ['Branch diverged from base'],
    gates: refusing({ build: ['Worker has not submitted implementation for this attempt'] }),
  });

  // 9. Not blocked: board puts it in blocked group because of a stall card (mute gate), with no blocker/hold/refused head
  const stallCard = make(509, 'Task with mute review gate', {
    stage: 'review', stageEnteredAt: at(-18 * minute), nextAction: null,
    candidate: candidate(509, '9'), submission: { epoch: 1, pr: 509 },
    gates: allPassed().map(gate => gate.name === 'review' ? { ...gate, passed: false, reasons: [] } : gate),
  });

  return [withBlocker, withHold, refusedIdle, refusedActive, waitingReview, queuedTesting, queuedTrial, withViolation, stallCard];
}

test('unit:work-state-labels — Work table, filter and task page distinguish Blocked, Waiting for review and Queued for testing with no Stuck label', () => {
  const work = stateScenario();
  const served = buildBoard(work, NOW);
  const renderWork = (filter: string | null = null) =>
    renderToStaticMarkup(createElement(WorkPage, dashboard({ work, board: served, filter: filter as any })));
  const renderTask = (key: string) =>
    renderToStaticMarkup(createElement(WorkDetails, { ...dashboard({ work, board: served }), item: work.find(item => item.key === key)! }));

  const page = renderWork();

  // AC-1: exact state labels in Work table
  assert.equal(stateOf(page, 'GY-501'), 'Blocked', 'recorded blocker -> Blocked');
  assert.equal(stateOf(page, 'GY-502'), 'Blocked', 'hold -> Blocked');
  assert.equal(stateOf(page, 'GY-503'), 'Blocked', 'refused head with no Builder -> Blocked');
  assert.equal(stateOf(page, 'GY-504'), 'Building', 'refused head with active Builder -> Building, not Blocked');
  assert.equal(stateOf(page, 'GY-505'), 'Waiting for review', 'waiting for reviewer -> Waiting for review');
  assert.equal(stateOf(page, 'GY-506'), 'Queued for testing', 'waiting for test slot -> Queued for testing');
  assert.equal(stateOf(page, 'GY-507'), 'Queued for testing', 'queued for merge trial -> Queued for testing');
  assert.equal(stateOf(page, 'GY-508'), 'Waiting', 'violation without blocker/hold/refused head or Builder -> Waiting, not Blocked or Building');
  assert.equal(stateOf(page, 'GY-509'), 'In review', 'stall card without blocker/hold/refused head -> In review, not Blocked');

  // AC-1: Now column and data-stuck reflect only real blocked items, never non-blocked board.groups.blocked items
  for (const key of ['GY-501', 'GY-502', 'GY-503']) assert.equal(stuckOf(page, key), 'true', `${key} is tinted as blocked`);
  for (const key of ['GY-504', 'GY-505', 'GY-506', 'GY-507', 'GY-508', 'GY-509']) {
    assert.equal(stuckOf(page, key), 'false', `${key} is not tinted as blocked`);
    assert.doesNotMatch(nowOf(page, key) ?? '', /^Blocked\b/, `${key} Now column never says Blocked`);
    assert.doesNotMatch(nowOf(page, key) ?? '', /Clear what blocks it/, `${key} Now column never shows agent-only blocked instruction`);
  }
  assert.doesNotMatch(nowOf(page, 'GY-501') ?? '', /^Blocked\b/, 'the State and Time columns already carry the blocked state and age');
  assert.equal(nowOf(page, 'GY-505'), 'Waiting for a reviewer', 'waiting-for-review row shows plain owner line');
  assert.equal(nowOf(page, 'GY-506'), 'Waiting for a test slot', 'queued-for-testing row shows plain owner line');
  assert.match(nowOf(page, 'GY-502') ?? '', /^On hold/, 'held item Now column states the hold without duplicating Blocked');
  assert.match(nowOf(page, 'GY-508') ?? '', /Branch diverged from base/, 'violation item Now column still shows what is wrong');
  assert.match(nowOf(page, 'GY-509') ?? '', /reports a problem without saying what it is/, 'stall card Now column still says what is missing');

  // AC-1: exact state labels on Task page match the Work row for every item
  for (const item of work) {
    const taskHtml = renderTask(item.key);
    assert.equal(badgeOf(taskHtml), stateOf(page, item.key), `task page badge matches Work row for ${item.key}`);
  }
  // Waiting tasks on Task page show plain owner Now / Next lines, never the blocked master instruction
  const reviewTask = visibleText(renderTask('GY-505'));
  assert.match(reviewTask, /Waiting for review ·/, 'waiting header shows one state label followed by its age');
  assert.match(reviewTask, /Now: Waiting for a reviewer\./, 'waiting-for-review task page shows plain Now line');
  assert.doesNotMatch(reviewTask, /Clear what blocks it/, 'waiting-for-review task page never shows blocked master instruction');
  const testTask = visibleText(renderTask('GY-506'));
  assert.match(testTask, /Queued for testing ·/, 'queued header shows one state label followed by its age');
  assert.match(testTask, /Now: Waiting for a test slot\./, 'queued-for-testing task page shows plain Now line');
  assert.doesNotMatch(testTask, /Clear what blocks it/, 'queued-for-testing task page never shows blocked master instruction');

  // Home header agrees with Work's Blocked filter count (both from served board and fallback classify)
  const shipped = board().find(item => item.stage === 'done')!;
  const homeWork = [...work, shipped];
  const homeBoard = buildBoard(homeWork, NOW);
  const homeWithBoard = visibleText(renderToStaticMarkup(createElement(HomePage, dashboard({ work: homeWork, board: homeBoard }))));
  const homeFallback = visibleText(renderToStaticMarkup(createElement(HomePage, dashboard({ work: homeWork, board: null }))));
  assert.match(homeWithBoard, /6 are moving\. 3 are blocked\./, 'Home header blocked count matches Work Blocked filter (board)');
  assert.match(homeFallback, /6 are moving\. 3 are blocked\./, 'Home header blocked count matches Work Blocked filter (fallback)');

  // AC-1: the word 'Stuck' no longer appears on Work or any Task page
  assert.doesNotMatch(visibleText(page), /\bStuck\b/, 'Work page never shows Stuck');
  for (const item of work) {
    assert.doesNotMatch(visibleText(renderTask(item.key)), /\bStuck\b/, `${item.key} task page never shows Stuck`);
  }

  // AC-2: Blocked filter replaces Stuck filter and lists only blocked items; waiting items appear under In flight
  assert.deepEqual([...workFilters], ['in-flight', 'blocked', 'up-next', 'shipped-today']);
  assert.match(page, /data-filter="blocked">Blocked <span class="count">3<\/span>/);
  assert.equal(filterCount(page, 'blocked'), 3);
  assert.equal(filterCount(page, 'in-flight'), 9);

  const blockedOnly = renderWork('blocked');
  assert.deepEqual(rowsIn(blockedOnly), ['GY-501', 'GY-502', 'GY-503']);

  const inFlight = renderWork('in-flight');
  assert.deepEqual(rowsIn(inFlight), ['GY-501', 'GY-502', 'GY-503', 'GY-504', 'GY-505', 'GY-506', 'GY-507', 'GY-508', 'GY-509']);
  assert.equal(stateOf(inFlight, 'GY-505'), 'Waiting for review');
  assert.equal(stateOf(inFlight, 'GY-506'), 'Queued for testing');
  assert.equal(stateOf(inFlight, 'GY-507'), 'Queued for testing');
});

test('unit:work-state-labels — guide and checklist text use Blocked and the waiting labels instead of Stuck', () => {
  const guide = visibleText(renderToStaticMarkup(createElement(GuidePage, { setView: () => {} })));
  assert.doesNotMatch(guide, /\bStuck\b/, 'Guide page no longer mentions Stuck');
  assert.match(guide, /\bBlocked\b/, 'Guide page names Blocked');
  assert.match(guide, /Waiting for review/, 'Guide page names Waiting for review');
  assert.match(guide, /Queued for testing/, 'Guide page names Queued for testing');

  showChecklist(); // GY-4763: Home shows the checklist only once Help asks for it.
  const checklist = visibleText(renderToStaticMarkup(createElement(FirstTimeChecklist, {})));
  assert.doesNotMatch(checklist, /\bStuck\b/, 'Checklist no longer mentions Stuck');
  assert.match(checklist, /Blocked filter/, 'Checklist names Blocked filter');
});


test('unit:work-state-labels — a submitted Builder session does not hide a refused head awaiting rework', () => {
  const item = stateScenario().find(item => item.key === 'GY-503')!;
  item.sessions = [{ id: 'worker-1:1', kind: 'implementation', principal: 'worker-1', epoch: 1, subject: item.key, runtime: 'claude', host: 'test', state: 'running', updatedAt: at(0) } as NonNullable<Work['sessions']>[number]];
  const work = [item], served = buildBoard(work, NOW);
  const props = dashboard({ work, board: served });
  const page = renderToStaticMarkup(createElement(WorkPage, props));
  const task = renderToStaticMarkup(createElement(WorkDetails, { ...props, item }));
  assert.equal(stateOf(page, item.key), 'Blocked');
  assert.equal(badgeOf(task), 'Blocked');
  assert.equal(filterCount(page, 'blocked'), 1);
});
