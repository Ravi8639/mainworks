import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { Work } from '../src/model.js';
import { deliveryStages } from '../src/model/delivery-stages.js';
import { guideStages, stripStages } from '../web/stages.js';
import { PipelineRow } from '../web/components/task-evidence.js';
import GuidePage from '../web/pages/guide.js';

// GY-5169: a change that removes or renames a delivery stage updates every web/ label and timing
// for it too. 193de141b6e6 dropped the per-head trial and the item page kept "Test merge". The
// stage strip and the Guide now read the loop's one stage list through web/stages.ts, whose two
// records name every stage of that list and nothing else: a stage the loop removes, renames or adds
// fails the web build's type check until both follow. This file runs that type check — the real
// compiler under the repository's own tsconfig — on the real records, against the list as such a
// change leaves it, and renders the two views as the dashboard serves them.

const root = fileURLToPath(new URL('..', import.meta.url));
const listFile = join(root, 'src/model/delivery-stages.ts'), wordsFile = join(root, 'web/stages.ts');
const words = readFileSync(wordsFile, 'utf8');
/** The line each record is declared on, so a refusal is read as the strip's or the Guide's. */
const declared = (name: string) => words.slice(0, words.indexOf(`export const ${name}`)).split('\n').length;
const stripLine = declared('stripStages'), guideLine = declared('guideStages');

const config = ts.getParsedCommandLineOfConfigFile(join(root, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')); } })!;
const options = { ...config.options, noEmit: true };

/** The loop's list as a change leaves it: the same module with these stage ids. */
const listOf = (ids: readonly string[]) => `export const deliveryStages = ${JSON.stringify(ids)} as const;\nexport type DeliveryStage = typeof deliveryStages[number];\n`;

/**
 * What the web build's type check says about the dashboard's stage words once the loop's list reads
 * `list`: for each refusal the line of web/stages.ts it is on and its message. A list left as it is
 * reads the real file.
 */
function webBuild(list?: string): { line: number; message: string }[] {
  const host = ts.createCompilerHost(options);
  if (list) { const read = host.readFile.bind(host); host.readFile = path => path === listFile ? list : read(path); }
  const program = ts.createProgram([wordsFile], options, host);
  const file = program.getSourceFile(wordsFile)!;
  return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)].map(diagnostic => ({
    line: file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1, message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
  }));
}

/** The `data-stage` of each element inside the `class` list, in order. */
const stagesIn = (html: string, className: string) => {
  const inside = html.slice(html.indexOf(`class="${className}"`));
  return [...inside.slice(0, inside.indexOf('</ol>')).matchAll(/ data-stage="([^"]+)"/g)].map(match => match[1]!);
};

/** A change handed in and approved, waiting for the merge writer. */
const queued = {
  id: 'w-1', key: 'GY-1', candidate: { sha: 'a'.repeat(40) }, submission: { epoch: 1, pr: 0 }, policy: { review: true }, delivery: undefined,
  pipeline: { attempts: [{ epoch: 1, owner: 'builder', claimedAt: '2026-12-07T08:00:00.000Z', endedAt: '2026-12-07T08:10:00.000Z', end: 'submitted' }], submittedAt: '2026-12-07T08:10:00.000Z', resubmittedAt: '2026-12-07T08:10:00.000Z', reworkRounds: 0, interventions: { blocked: 0, requirements: 0 } },
  observation: { reviews: [{ reviewer: 'reviewer', sha: 'a'.repeat(40), state: 'APPROVED', submittedAt: '2026-12-07T08:14:00.000Z' }] }, mergeLedger: null,
} as unknown as Work;

test('unit:lesson-4fcc4191-enforced — the stage strip and the Guide read the loop\'s one stage list, and the web build\'s type check passes on their words for it', () => {
  // The check `npm run build` runs first is tsc over this tsconfig, and it compiles web/stages.ts: that is what makes a stale word a failed web build.
  assert.ok(config.fileNames.includes(wordsFile), 'web/stages.ts is in the type check\'s program');
  assert.ok(deliveryStages.length >= 2, 'the loop lists its stages');
  assert.deepEqual(webBuild(), [], 'the dashboard\'s words name every stage of the loop\'s list and nothing else');
  for (const [name, record] of [['stripStages', stripStages], ['guideStages', guideStages]] as const) {
    assert.deepEqual(Object.keys(record), [...deliveryStages], `${name} is keyed by the loop's list, in its order`);
    for (const stage of deliveryStages) assert.ok(record[stage] !== undefined, `${name} has an entry for ${stage}`);
  }
  // As rendered: the strip shows each stage it times and the Guide one card per stage, in the loop's order.
  const strip = renderToStaticMarkup(createElement(PipelineRow, { item: queued, timings: null, median: null, now: Date.parse('2026-12-07T08:20:00.000Z') }));
  assert.deepEqual(stagesIn(strip, 'task-pipeline'), deliveryStages.filter(stage => stripStages[stage] !== null), 'the strip reads its stages from the list');
  const guide = renderToStaticMarkup(createElement(GuidePage, { setView: () => {} }));
  assert.deepEqual(stagesIn(guide, 'guide-flow'), [...deliveryStages], 'the Guide reads its cards from the list');
  assert.doesNotMatch(guide + strip, /Test merge/, 'the stage the loop removed is gone from both');
});

test('unit:lesson-4fcc4191-enforced — a stage the loop removes breaks the web build until the strip\'s timing and the Guide\'s card drop it', () => {
  for (const removed of deliveryStages) {
    const refused = webBuild(listOf(deliveryStages.filter(stage => stage !== removed)));
    assert.deepEqual(refused.map(entry => entry.line).sort(), [stripLine, guideLine].sort(), `removing ${removed}: both records are refused`);
    for (const entry of refused) assert.match(entry.message, new RegExp(`'${removed}' does not exist`), `removing ${removed}: the web build names the stale word`);
  }
});

test('unit:lesson-4fcc4191-enforced — a stage the loop renames or adds breaks the web build the same way', () => {
  const renamed = webBuild(listOf(deliveryStages.map(stage => stage === 'merge' ? 'land' : stage)));
  assert.deepEqual(renamed.map(entry => entry.line).sort(), [stripLine, guideLine].sort(), 'a renamed stage is refused in both records');
  for (const line of [stripLine, guideLine]) {
    const own = renamed.filter(entry => entry.line === line).map(entry => entry.message).join(' ');
    assert.match(own, /'merge' does not exist/, 'the old name is a stale word');
    assert.match(own, /Property 'land' is missing/, 'the new name has no word yet');
  }
  const added = webBuild(listOf([...deliveryStages, 'verify']));
  assert.deepEqual(added.map(entry => entry.line).sort(), [stripLine, guideLine].sort(), 'an added stage is owed a word in both records');
  for (const entry of added) assert.match(entry.message, /Property 'verify' is missing/);
});
