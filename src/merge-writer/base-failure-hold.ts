// Concern: GY-3140, GY-3451 — while a base failure stands on main, the merge writer trials only hotfixes and base repairs (GY-3563); one a landed revert answered stands no longer (GY-4779).
import type { MergeLedgerState } from '../model/merge-ledger.js';
import type { MergeTrialRun } from './executor.js';

/** Up to 20 of `entries` joined by `separator` within `budget` characters: whole entries only, the first cut to the budget when it alone exceeds it. */
export function boundedList(entries: readonly string[], separator: string, budget: number): string {
  const kept: string[] = [];
  let length = 0;
  for (const entry of entries.slice(0, 20)) {
    const next = length + (kept.length ? separator.length : 0) + entry.length;
    if (next > budget) break;
    kept.push(entry); length = next;
  }
  return kept.length || !entries.length ? kept.join(separator) : entries[0]!.slice(0, budget);
}
/** The reason's segment introducing the base run's own report (GY-2954), which `parseBaseFailureReason` cuts the tests at. */
const baseFailureDetailLead = ' — base run: ';
const crashDetailLead = 'crashed process: ';
const assertionDetailLead = 'first failing case: ';
/** The reason stays within 2,000 characters by bounding its file and test lists, never by cutting the whole string: the base tip and the `too` that `parseBaseFailureReason` reads always survive. The
 * base run's own report rides after the tests, each part labeled for what it is — the crashed process line only when the run's output names a crash, the first failing case's assertion only when the
 * TAP names one (GY-2954) — and the lists make room for them. */
export const baseFailureReason = (base: { tip: string; files: readonly string[]; tests: readonly string[]; crash?: string | null; assertion?: string | null; e2e?: readonly { case: string }[] }) => {
  const detail = [base.crash ? `${crashDetailLead}${base.crash}` : null, base.assertion ? `${assertionDetailLead}${base.assertion}` : null].filter(Boolean).join('; ');
  const budget = detail ? 550 : 900;
  // GY-4779: an e2e case that failed a step on the base tip is named as the case it is.
  const cases = base.e2e?.map(entry => entry.case) ?? [];
  const subject = cases.length ? `e2e case${cases.length > 1 ? 's' : ''} ${boundedList(cases, ', ', budget)}` : `tests ${boundedList(base.files, ', ', budget)}`;
  const tests = boundedList(base.tests, '; ', budget);
  return `base failure: ${subject} ${cases.length === 1 ? 'fails' : 'fail'} on the base tip ${base.tip} too${tests ? `: ${tests}` : ''}${detail ? `${baseFailureDetailLead}${detail}` : ''}`;
};
/** The base tip, failing files and test names a `baseFailureReason` names, with the labeled crash and assertion detail when it rides, or null for any other reason. An e2e case (GY-4779) is `e2e`, with its case file as its file. */
export function parseBaseFailureReason(reason: string): { tip: string; files: string[]; tests: string[]; crash?: string; assertion?: string; e2e?: string[] } | null {
  const e2eCases = /^base failure: e2e cases? (.+?) fails? on the base tip ([0-9a-f]{40}) too(?:: (.*))?$/s.exec(reason);
  const match = e2eCases ?? /^base failure: tests (.+?) fail on the base tip ([0-9a-f]{40}) too(?:: (.*))?$/s.exec(reason);
  if (!match) return null;
  const all = match[3] ?? '', at = all.indexOf(baseFailureDetailLead);
  const tests = at < 0 ? all : all.slice(0, at);
  const detail = at < 0 ? '' : all.slice(at + baseFailureDetailLead.length);
  const atAssertion = detail.indexOf(`; ${assertionDetailLead}`);
  const crash = detail.startsWith(crashDetailLead)
    ? atAssertion < 0 ? detail.slice(crashDetailLead.length) : detail.slice(crashDetailLead.length, atAssertion)
    : undefined;
  const assertion = atAssertion < 0
    ? detail.startsWith(assertionDetailLead) ? detail.slice(assertionDetailLead.length) : undefined
    : detail.slice(atAssertion + `; ${assertionDetailLead}`.length);
  const cases = e2eCases ? e2eCases[1]!.split(', ') : [];
  return { tip: match[2]!, files: cases.length ? cases.map(name => `e2e/cases/${name}.json`) : match[1]!.split(', '), tests: tests ? tests.split('; ') : [],
    ...(crash ? { crash } : {}), ...(assertion ? { assertion } : {}), ...(cases.length ? { e2e: cases.map(name => `e2e:${name}`) } : {}) };
}
/** GY-1834: whether a trial's failure is the base's: build and merge passed, every failing test file failed again on its rerun and on the base tip, and every case that failed the rerun failed on the
 * base tip too: a file whose rerun fails case A while the base fails only case B of it is the head's. A failing proof file never is: it is always the head's. GY-4779: the same for a bound e2e case
 * that failed a step and fails it on the base tip too; a case the head lacks is the head's. */
export const failureIsBase = (run: Pick<MergeTrialRun, 'build' | 'tests' | 'base' | 'e2e'>) => {
  if (run.build !== 'pass' || !run.base) return false;
  // GY-4779: the base run was the e2e cases': every case that failed a step fails on the base tip too, with no test failing and no case the head lacks.
  if (run.base.e2e) {
    const failingCases = run.e2e?.filter(entry => entry.failingStep) ?? [];
    return !run.tests.failed.length && !run.e2e?.some(entry => entry.missing) && failingCases.length > 0 && run.base.e2e.length === failingCases.length
      && failingCases.every(entry => run.base!.e2e!.some(onBase => onBase.proof === entry.proof));
  }
  return run.tests.failed.length > 0 && run.tests.failed.every(file => run.base!.files.includes(file))
    && run.base.cases.length > 0 && run.base.cases.every(test => run.base!.tests.includes(test));
};

type Git = (args: string[]) => Promise<string>;
const codeExtension = /\.(?:[cm]?[jt]sx?)$/;

/**
 * GY-3451: the base failure that still stands on main's `tip`, with its failing test files and their scope: one the
 * ledger records on `tip` itself, or on an earlier tip when nothing main changed since touches the failing tests or
 * the files they select — a change that misses them cannot have turned main green. Null once one does, and for a
 * failure a landed revert already answered (`answered`, GY-4779).
 */
export async function standingBaseFailure(git: Git, ledger: Readonly<Record<string, MergeLedgerState>>, tip: string, answered: readonly string[] = []): Promise<{ reason: string; files: string[]; scope: Set<string> } | null> {
  const seen = new Set<string>();
  for (const state of Object.values(ledger)) {
    const reason = state.state === 'refused' ? state.refusal?.reason ?? '' : '';
    const parsed = parseBaseFailureReason(reason);
    if (!parsed || answered.includes(parsed.tip) || seen.has(`${parsed.tip}:${parsed.files.join(',')}`)) continue;
    seen.add(`${parsed.tip}:${parsed.files.join(',')}`);
    try {
      const scope = await scopeOf(git, parsed.tip, parsed.files);
      if (parsed.tip === tip.toLowerCase()) return { reason, files: parsed.files, scope };
      const since = (await git(['diff', '--name-only', parsed.tip, tip])).split('\n').map(line => line.trim()).filter(Boolean);
      if (!since.some(file => scope.has(file))) return { reason, files: parsed.files, scope };
    } catch { continue; } // a tip the checkout no longer holds stands for nothing
  }
  return null;
}

/**
 * The failing tests at `tip` and every file they select, as the trial's selection maps it
 * (scripts/ci-tests.mjs `fileEdges`, imports and data reads followed transitively): a change to none of them cannot
 * repair the failure. Without that script only the test files themselves count.
 */
async function baseFailureScope(git: Git, tip: string, tests: readonly string[]): Promise<Set<string>> {
  const tracked = (await git(['ls-tree', '-r', '--name-only', tip])).split('\n').map(line => line.trim()).filter(Boolean);
  const files = new Set(tracked), directories = new Map<string, string[]>();
  for (const file of tracked) {
    const parts = file.split('/');
    for (let at = 1; at < parts.length; at++) { const directory = parts.slice(0, at).join('/'); directories.set(directory, [...(directories.get(directory) ?? []), file]); }
  }
  const seen = new Set(tests.filter(test => files.has(test))), queue = [...seen];
  // The selection script lives outside src (as units.ts names scripts/graphyard-executor.mjs), so it is loaded by its URL.
  const edges = await import(new URL('../../scripts/ci-tests.mjs', import.meta.url).href).then((module: typeof import('../../scripts/ci-tests.mjs')) => module.fileEdges, () => null);
  if (!edges) return seen;
  while (queue.length) {
    const file = queue.pop()!;
    if (!codeExtension.test(file)) continue;
    const { imports, data } = edges(file, await git(['show', `${tip}:${file}`]), files, directories);
    for (const next of [...imports, ...data]) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  }
  return seen;
}

const scopes = new Map<string, Set<string>>();
async function scopeOf(git: Git, tip: string, files: string[]) {
  const key = `${tip}:${files.join(',')}`;
  if (!scopes.has(key)) { if (scopes.size >= 8) scopes.clear(); scopes.set(key, await baseFailureScope(git, tip, files)); }
  return scopes.get(key)!;
}
