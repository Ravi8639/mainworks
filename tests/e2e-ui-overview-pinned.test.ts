import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// GY-5135: the scheduled full run of e2e:ui-overview failed "onboarding and configured accounts remain
// reachable as admin" at "Machine setup" after "Refresh status": not found within the 5 s an expect
// allows. That test pauses the page clock, so the click's recheck is the one read that brings the loop's
// hosts to the page: refresh() reads the snapshot, status and board together, and the page changes only
// once all three have answered, which on the loaded host outlasted the expect. Each recheck now waits for
// every read refresh() awaits (answered, whatever its status), and the expect after it covers only the
// render (GY-4922).

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');
const spec = read('browser-tests/ui-overview.spec.ts');
const start = spec.indexOf("test(`e2e:ui-overview — onboarding and configured accounts remain reachable as ${role}`");
const end = start < 0 ? -1 : spec.indexOf("\nimport { temporaryDirectory }", start);
const body = start < 0 || end < 0 ? '' : spec.slice(start, end);
// The paths refresh() reads together before it updates the page: the reads a recheck must wait for.
const gating = /async function refresh\(epoch: number\) \{[^\n]*Promise\.all\(\[([^\]]*)\]/.exec(read('web/main.tsx'))?.[1].match(/api\('[^']+'/g)?.map(call => call.slice(5, -1)) ?? [];

test("unit:e2e-ui-overview-pinned — each recheck of the onboarding test waits, from before its click, for every read refresh() awaits before the page changes, and every Check connection and Refresh status click goes through it", () => {
  assert.ok(body, 'the onboarding test is in browser-tests/ui-overview.spec.ts');
  assert.deepEqual(gating, ['work-snapshot', 'status', 'board'], 'refresh() in web/main.tsx reads the snapshot, status and board together before the page changes');
  const helper = /const recheck = async \(button: 'Check connection' \| 'Refresh status'\) => \{([\s\S]*?)\n\s*\};/.exec(body)?.[1] ?? '';
  assert.ok(helper, 'the test has one recheck helper for its two recheck buttons');
  const [before, after] = helper.split('.click();').map(part => part.trim());
  assert.ok(before && after, 'the helper clicks its button');
  for (const path of gating) assert.ok(before.includes(`answered(page, '${path}'`), `${path}: its read is awaited from before the click`);
  assert.equal(after, 'await reads;', 'the reads are waited for after the click');
  assert.equal(body.match(/await recheck\('Check connection'\);/g)?.length, 2, 'both Check connection clicks wait for their reads');
  assert.equal(body.match(/await recheck\('Refresh status'\);/g)?.length, 3, 'all three Refresh status clicks wait for their reads');
  assert.doesNotMatch(body, /name: '(?:Check connection|Refresh status)', exact: true \}\)\.click\(\)/, 'no recheck button is clicked without waiting for its reads');
});
