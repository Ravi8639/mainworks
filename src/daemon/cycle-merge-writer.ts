import { trialOverloadFault } from '../merge-writer/trial-cpu.js';
import { timedMergePorts, trialStepMedians } from './trial-timings.js';
import type { TrialStepReport } from '../merge-writer/trial.js';
import { mergeWriterKeptQueue, mergeWriterKeptRefusals, mergeWriterKeptReworks, mergeWriterKeptTimeouts, mergeWriterTrialTimeoutRefusals, mergeWriterKeptUnconfirmed, mergeWriterUnconfirmedReplays, type PendingRework, type UnconfirmedRecord, type MergeWriterState, type RevertFlight } from './merge-writer-state.js';
export { type MergeWriterState } from './merge-writer-state.js';
// Concern: the control-plane merge executor's cycle step (GY-1524) — reconcile open intents, pick the next head, run one merge beside the cycle and record what it did.
import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { readFile } from 'node:fs/promises';
import { batchGateBusySlots, busyTrialSlots } from './trial-slots.js';
import { githubApiUrl, githubCall, isGithubHttps, noteGithubCycle, readGithubRateLimit, type GithubRateLimit, type GithubCallSource } from './github-calls.js';
import { gateTrialKey, trialHeatFault, trialSlotCount } from '../merge-writer/trial-load.js';
import { trialAffordableFiles } from '../merge-writer/trial.js';
import type { ChildRun } from '../child-runner.js';
import type { MasterConfig } from '../master/profiles.js';
import { exactApproval, carriedApproval, type Work } from '../model.js';
import { parkedOnHuman } from '../model/human-request.js';
import { isReworkCause, type MergeLedgerState, type MergeRefusalCause } from '../model/merge-ledger.js';
import { mergeWriterTrialGround } from '../model/rework-ground.js';
import { installIdFor } from '../install/types.js';
import { defaultMergeWriterParallel, mergeWriterSettings, trialTimeoutMinutes } from '../master/merge-writer-settings.js';
import { mergeStallMs, mergeStepWaiting } from '../model/merge-ledger.js';
import { mergeSubject, trialMerge, TrialCancelledError, TrialTimeoutError, trialHiddenPaths, trialHostFaultHost, trialHostFaultPrefix, trialNetworkPoolFault, trialSandboxFault } from '../merge-writer/trial.js';
import { trialRepositoryImageFault } from '../merge-writer/repository-trial-image.js';
import { trialImageMissingFault } from '../install/trial-image.js';
import { awaitsMerge } from '../model/merge-queue.js';
import { itemPreviewStep, type ItemPreviewPorts, type LivePreview } from '../merge-writer/preview.js';
import type { PreviewCaseRun } from '../merge-writer/served-previews.js';
import { relandItemFor, relandTitle, runServeRevert, type RelandInput } from '../merge-writer/serve-revert.js';
import { activeBuilderTrialCount, gateSlot, heavyJobsDirectory, heldSlots, projectVariable, readHeavyDrain, readMachines, reclaimStaleSlot, remoteTrialSlots, slotsDirectoryVariable, testMergeLabel, waitStep, withHeavyJob, withTrialHeavyJob, writeMachines, type HeavyDrain } from '../master/verification-slots.js';
import { machineName } from '../model/machine-load.js';
import { benchHost, hostBenchMs } from '../hosts.js';
import { adoptTrialRun, finishedTrialRun, launchTrialRun, stopTrialRun, trialRunsDirectory, type TrialRunHandle, type TrialRunRequest } from '../merge-writer/trial-run.js';
import { processGroupId, processIdentity, readRunMeta, runAlive } from '../runner/pi.js';
import { loadProjectDelivery } from '../model-boundary/project-applications.js';
import { baseFailureStands, standingBaseFailure as standingFailureOn } from '../merge-writer/base-failure-hold.js';
import { baseFailureName, runBaseFailureRevert, type BaseFailure, type BaseRevertResult } from '../merge-writer/base-failure-revert.js';
import { baseRevertFilesMax, baseRevertTestsMax, isBaseRevert, type BaseRevertFlight } from './merge-writer-state.js';
import { gateFailedNamingNoTest, gateRecordPath, readGateRecord } from '../batch-gate.js';
import { afterGateRevert, gatePushHold, notePushHeld } from './gate-revert-hold.js';
import { baseFailureHoldMs, isBaseRepair, isGateRepair, isHotfix, checkProofsOf, criterionProofs, pushPassedTrial, mergeHeads, mergeBatches, type HeadResult, firstParentHolds, keyReusedRefusal, mergeRecordStatus, mergeQueue, parseBaseFailureReason, previewRecordEvent, proofTestFiles, pushArgs, pushEnvironment, mergeWriterRemote, pushFailureWithStderr, reconcileIntents, runMergeTrial, staleLeaseRejection, trialE2eProofsOf, trialRefusalHeld, type MergePorts, type MergeRecordEvent, type MergeTrialRun } from '../merge-writer/executor.js';
import { mainworksVerifiedRef, publishedVersion } from '../release.js';
import { message, storeAction, type DaemonActionKind, type DaemonState } from './state.js';
import { cpuPressureHeld, trialCapNow } from './cpu-pressure.js';
import { standingLimit } from '../master/profiles.js';
import { reportTrialHostFault, reportTrialImageFault, reportTrialNetworkFault, reportTrialSandboxFault } from './control-plane.js';
import { reworkReasonMax } from './rework.js';
import type { Cycle } from './cycle.js';
import { setting } from '../setting.js';
import { formatAge } from '../model/duration.js';

/** The merge writer's ports (merge-writer/executor.ts). */
export interface MergeWriterReads extends MergePorts {
  admit?(): boolean;
  ensureTrialImage?(): Promise<void>;
  drain?(): HeavyDrain | null;
  parallel?: number;
  cores?: number;
  revertStartMs?: number;
  memory?: Parameters<typeof trialAffordableFiles>[0];
  itemPreviews?: ItemPreviewPorts;
  git?: (args: string[], env?: Record<string, string>) => Promise<string>;
  serveRecord?(): Promise<{ commit: string; check: { verified: boolean; case: string | null; step: string | null; reason: string | null } | null } | null>;
  createWork?(input: RelandInput, idempotencyKey: string): Promise<{ key?: string } | null>;
  attest?(work: Work, proof: string, reason: string, idempotencyKey: string): Promise<unknown>;
  gate?: { root: string; repository: string; environments?: ReturnType<typeof import('../app-environments.js').environmentLifecycle>; previews?(commit: string): Promise<PreviewCaseRun[]>; onboarding?(commit: string): Promise<import('../onboarding-time.js').OnboardingRun>; slots?: string; warmImage?(commit: string): Promise<unknown>; deploy?(commit: string): Promise<import('../deploy-commands.js').DeployAttempt>; catalogHosts?(commit: string, deadline: number): Promise<{ hosts: import('../merge-writer/remote-shards.js').HostReading[]; run(host: string, index: number, cases: readonly string[]): Promise<import('../merge-writer/e2e-trial.js').TrialE2eCase[]>; close(): Promise<void> }> };
  pushVerified?(commit: string): Promise<void>;
  pushReleaseTag?(commit: string): Promise<string>;
  githubRateLimit?(): Promise<GithubRateLimit | null>;
  launchTrialRun?(request: TrialRunRequest): TrialRunHandle;
  adoptTrialRun?(ref: { key: string; head: string; mergeSha: string; directory: string }): Promise<TrialRunHandle | null>;
  stopTrialRun?(ref: { directory: string }): void;
}
export const trialImageKey = 'merge-writer:trial-image';
export { mergeRecordKey } from '../merge-writer/executor.js';

type ActionCycle = Pick<Cycle, 'state' | 'now' | 'performed'>;
const nowIso = (cycle: Pick<Cycle, 'now'>) => new Date(cycle.now()).toISOString();
const output = (error: unknown) => { const failed = error as { stdout?: unknown; stderr?: unknown; message?: string }; return `${typeof failed.stdout === 'string' ? failed.stdout : ''}${typeof failed.stderr === 'string' ? failed.stderr : ''}` || String(failed.message ?? error); };
/** One action the merge writer stores under `key`, its attempts the key's next unless given. */
const writerAction = (state: DaemonState, key: string, work: string | null, actionState: 'done' | 'failed', detail: string, at: string, attempts = (state.actions[key]?.attempts ?? 0) + 1, kind: DaemonActionKind = 'merge') =>
  storeAction(state, key, { kind, work, principal: null, state: actionState, detail: detail.slice(0, 1900), attempts, epoch: null, cycle: state.cycle, at });
/** Records and appends one merge-writer action to `cycle.performed`. */
const recordAction = (cycle: ActionCycle, key: string, work: string | null, actionState: 'done' | 'failed', detail: string, attempts?: number, kind?: DaemonActionKind) =>
  cycle.performed.push(writerAction(cycle.state, key, work, actionState, detail, nowIso(cycle), attempts, kind));
/** Owes the rework a refusal of `rework.key`'s head grounds (AC-3), once per head; it is asked for until the server confirms it. */
const oweRework = (writer: MergeWriterState, rework: Omit<PendingRework, 'attempts' | 'lastError'>) => {
  if (!writer.reworks.some(entry => entry.key === rework.key && entry.head === rework.head)) writer.reworks = [...writer.reworks, { ...rework, attempts: 0, lastError: null }].slice(-mergeWriterKeptReworks);
};
/** A refusal the writer settled for `key`'s head, newest in place of any earlier one of it, owing its rework (AC-3) when `owesRework`. */
const keepRefusal = (writer: MergeWriterState, { key, id, head, reason, cause }: Pick<PendingRework, 'key' | 'id' | 'head' | 'reason' | 'cause'>, at: string, owesRework: boolean) => {
  writer.refusals = [...writer.refusals.filter(entry => entry.key !== key || entry.head !== head), { key, head, reason: reason.slice(0, 2000), cause, at }].slice(-mergeWriterKeptRefusals);
  if (owesRework) oweRework(writer, { key, id, head, reason: reason.slice(0, 2000), cause, refusedAt: at });
};

/** What a trial reads of the item it carries, in this process or detached: its proofs, whether it reproduces, its approved selector, and the host it runs on. `files` is what the merge changes, which decides whether the trial runs the shared smoke case itself (GY-4900). */
const trialItemInputs = (item: Parameters<MergePorts['trial']>[2], trialHost: string | undefined, files: readonly string[]) => {
  const selectorApproved = 'observation' in item && (!!exactApproval(item as Work) || !!carriedApproval(item as Work));
  return { proofs: criterionProofs(item), e2eProofs: trialE2eProofsOf(item, files), checkProofs: checkProofsOf(item), reproduce: item.type !== 'chore', ...(selectorApproved ? { selectorApproved: true as const } : {}), ...(trialHost ? { trialHost } : {}) };
};

/** GY-3290: every trial (merge, batch gate, diagnostic, revert; in process or detached) is one heavy job: it waits for a slot of the host budget every project shares, naming the holders as its step. */
export const heavyTrial = <T>(key: string, onStep: ((step: string) => void) | undefined, signal: AbortSignal | undefined, trial: (host?: string) => Promise<T>, until?: AbortSignal, gate?: boolean) =>
  gate
    ? withHeavyJob(testMergeLabel(key), () => trial(undefined), { onWait: () => onStep?.(waitStep(setting(slotsDirectoryVariable)!)), signal, until, reserved: true, step: 'batch gate' })
    : withTrialHeavyJob(testMergeLabel(key), trial, { onWait: () => onStep?.(waitStep(setting(slotsDirectoryVariable)!)), signal, until, step: 'merge trial' });

/** GY-4070: the loop's cursor, on which these reads count the GitHub API calls they make; `sleep` is how a slowed observation poll waits. */
export interface GithubCallsOptions { state: Pick<DaemonState, 'github'>; sleep?: (ms: number) => Promise<void> }

/**
 * The reads over the coordinator checkout `root` (its object store holds every submitted head, GY-1523). Git writes are the
 * trial ref and the one leased push to `origin`, whose environment is `pushEnvironment` (the deploy key alone); a trial
 * checkout under `base` is the only worktree. Wired in effects.ts; with `github` they count GitHub API calls (GY-4070).
 */
export function mergeWriterReads(config: Pick<MasterConfig, 'baseBranch' | 'run' | 'repository'>, root: string, run: ChildRun,
  options: { base: string; record: MergePorts['record']; hold?: MergePorts['hold']; holdOpening?: MergePorts['holdOpening']; trial?: typeof runMergeTrial; environment?: NodeJS.ProcessEnv; now?: () => number;
    itemPreviews?: Partial<ItemPreviewPorts>; github?: GithubCallsOptions; githubApi?: string }): MergeWriterReads {
  const git = async (...args: string[]) => String(await run('git', ['-C', root, ...args]));
  const gitAs = async (args: string[], env?: Record<string, string>) => String(await run('git', ['-C', root, ...args], env ? { env: { ...(options.environment ?? process.env), ...env } } : undefined));
  const settings = mergeWriterSettings(config.run, installIdFor(config.repository));
  // GY-2997: the trial's children run the merge's code, so they never read the deploy key the push uses, nor any coordinator credential.
  const hidden = trialHiddenPaths(settings.tokenFile ?? settings.deployKeyFile, options.environment);
  // GY-3220, GY-3269: with a token or the gh login the merge writer alone fetches and pushes over the repository's https URL; origin stays SSH.
  const remote = mergeWriterRemote(config.repository, settings, options.environment);
  const base = config.baseBranch, ref = `refs/remotes/origin/${base}`;
  const tip = async () => {
    const sha = (await git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`)).trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`The coordinator checkout holds no ${ref} to merge onto`);
    return sha;
  };
  // GY-4070: a git call spends the GitHub API limit when it carries the token: with a token or the gh login every remote call
  // does; with the deploy key alone a push never does, and a fetch only when origin is GitHub over https (the credential helper's token).
  const tokenRemote = !!(settings.tokenFile || settings.pushAuth);
  let githubHttpsOrigin: Promise<boolean> | undefined;
  const counted = async (source: GithubCallSource, carriesToken: boolean | Promise<boolean>) => {
    if (options.github && await carriesToken) await githubCall(options.github.state.github, source, { sharePercent: config.run.githubCallSharePercent, now: options.now, sleep: options.github.sleep });
  };
  // A release publication (the verified ref, a release tag) pushed with the deploy key alone, like every other push.
  const publish = async (refspec: string) => {
    await counted('releasePublish', tokenRemote);
    await run('git', ['-C', root, 'push', remote, refspec], { env: pushEnvironment(settings, options.environment) });
  };
  // The token git sends GitHub: the merge writer's token file, else the gh login's.
  const githubToken = async () => settings.tokenFile
    ? readFile(settings.tokenFile, 'utf8').then(text => text.trim() || null, () => null)
    : Promise.resolve(run('gh', ['auth', 'token'], { timeoutMs: 15_000 })).then(text => text.trim() || null, () => null);
  return {
    baseBranch: base, parallel: settings.parallel, now: options.now ?? Date.now, record: options.record, drain: () => readHeavyDrain(heavyJobsDirectory()), ...(options.hold ? { hold: options.hold } : {}), ...(options.holdOpening ? { holdOpening: options.holdOpening } : {}),
    git: (args, env) => gitAs(args, env),
    fetch: async () => {
      // `git remote get-url` names the URL a fetch of origin uses (its insteadOf rewrites applied) and reaches no remote.
      await counted('observation', tokenRemote || (githubHttpsOrigin ??= git('remote', 'get-url', 'origin').then(url => isGithubHttps(url.trim()), () => false)));
      if (tokenRemote) await gitAs(['fetch', '--no-tags', remote, `+refs/heads/${base}:${ref}`], pushEnvironment(settings, options.environment));
      else await git('fetch', '--no-tags', 'origin', base);
      return tip();
    },
    // The head itself when its first-parent chain holds the tip (main fast-forwards), else the merge commit `Merge GY-N: <title>`.
    merge: async (head, baseTip, item) => {
      const merged = await trialMerge(gitAs, { head, baseTip, ...(item ? { subject: mergeSubject(item) } : {}) });
      if ('conflict' in merged) return merged;
      const changes = (await git('diff', '--name-status', '--no-renames', baseTip, merged.mergeSha)).split('\n').filter(line => line.trim()).map(line => line.trim().split('\t') as [string, string]);
      return { mergeSha: merged.mergeSha, files: changes.map(([, path]) => path), addedOrModified: changes.filter(([status]) => status === 'A' || status === 'M').map(([, path]) => path), added: changes.filter(([status]) => status === 'A').map(([, path]) => path) };
    },
    // Proof files are discovered inside each retried attempt (GY-1832), so a git grep that fails or times out is timed and retried like the trial's other reads.
    trial: async (mergeSha, files, item, baseTip, onStep, onTiming, heads, share, signal, timeoutMs) => heavyTrial(item.key, onStep, signal, trialHost => (options.trial ?? runMergeTrial)({ root, base: options.base, caches: true, mergeSha, changedFiles: files, ...trialItemInputs(item, trialHost, files), proofFiles: [],
      discoverProofFiles: runOptions => proofTestFiles(run, root, mergeSha, criterionProofs(item), runOptions), ...(item.environments ? { e2eOrigins: item.environments } : {}), key: item.key, run, environment: options.environment, hidden, ...(baseTip ? { baseTip } : {}), ...(onStep ? { onStep } : {}), ...(onTiming ? { onTiming } : {}), ...(signal ? { signal } : {}), ...trialShareAllowance(share, timeoutMs) })),
    // GY-1902: an item citing a case bound to a declared static application is previewed from the coordinator checkout, its record written through the merge-record route.
    itemPreviews: { root, base: options.base, timeoutMs: trialTimeoutMinutes * 60_000, run, hostEnvironment: options.environment, now: options.now,
      delivery: () => loadProjectDelivery(options.environment ?? process.env, root), baseTip: tip, record: (item, preview, site) => options.record(item, previewRecordEvent(preview, site)), ...options.itemPreviews },
    // GY-4170: acquire the host heavy slot before fetching main so each trial starts on main's tip observed at trial start.
    withTrialSlot: (key, job, onStep, _heads, signal) => heavyTrial(key, onStep, signal, job),
    // Only git's own stale-lease wording is a rejection the executor re-reads the tip for; a remote's refusal (a branch rule, a hook) or a transport failure is thrown as it came, with git's stderr in the message (GY-2940).
    push: async (mergeSha, baseTip) => {
      await counted('other', tokenRemote);
      try { await run('git', ['-C', root, ...pushArgs(base, baseTip, mergeSha, remote)], { env: pushEnvironment(settings, options.environment) }); return 'pushed'; }
      catch (error) { if (staleLeaseRejection(output(error))) return 'rejected'; throw pushFailureWithStderr(error); }
    },
    // GY-3199: the batch gate's own publication, the verified commit at refs/graphyard/verified.
    pushVerified: commit => publish(`${commit}:${mainworksVerifiedRef}`),
    pushReleaseTag: async commit => {
      const tag = `v${publishedVersion(commit, new Date(Number((await git('show', '-s', '--format=%ct', commit)).trim()) * 1000))}`;
      await publish(`${commit}:refs/tags/${tag}`);
      return tag;
    },
    // GY-4070: GitHub's remaining limit from its response headers, read with git's token by reads that count their calls; no answer is no reading, never a limit.
    ...(options.github ? { githubRateLimit: async () => { const token = await githubToken(); return token ? readGithubRateLimit(options.githubApi ?? githubApiUrl, token, options.now?.()) : null; } } : {}),
    // The whole first-parent history, not a window of it: an intent older than any bound is still a push (AC-5).
    holds: sha => firstParentHolds(args => git(...args), ref, sha),
    // GY-3159: merge flights' trials run detached (`mergeFlightTrials`), so a restart onto a new release leaves them for the next loop to adopt; a substituted trial runs in process.
    ...(options.trial ? {} : {
      launchTrialRun: (request: TrialRunRequest) => launchTrialRun({ runsRoot: trialRunsDirectory(root), spec: { version: 1, ...request, root, base: options.base, hidden, startedAt: new Date((options.now ?? Date.now)()).toISOString() } }),
      adoptTrialRun: (ref: { key: string; head: string; mergeSha: string; directory: string }) => adoptTrialRun(ref),
      stopTrialRun: (ref: { directory: string }) => { void stopTrialRun(ref); },
    }),
  };
}

/** The batch gate's record while its last run failed naming no failing test, else null. */
const gateRedRecord = (reads: MergeWriterReads) => {
  const record = reads.gate ? readGateRecord(gateRecordPath(reads.gate.root)) : null;
  return record?.lastOutcome?.outcome === 'error' && /naming no failing test/i.test(record.lastOutcome.reason ?? '') ? record : null;
};

type TipHold = { red: boolean; held: Set<string>; reason: string; tip?: string };
/** GY-3140, GY-3451, GY-3563, GY-4159: heads held out of trial while a standing base or batch-gate failure holds main's tip. */
async function tipFailureHolds(reads: MergeWriterReads, due: readonly Work[], exempt: (work: Work) => boolean, check: (tip: string) => Promise<string | null> | string | null): Promise<TipHold> {
  const none: TipHold = { red: false, held: new Set<string>(), reason: '' };
  if (!due.length) return none;
  try {
    const tip = (await reads.fetch()).toLowerCase();
    const reason = await check(tip);
    return reason === null ? { ...none, tip } : { red: true, held: new Set(due.filter(work => !exempt(work)).map(work => work.id)), reason, tip };
  } catch { return none; }
}
/** GY-4815: re-queues items whose current candidate was refused only for a base failure that main has since cleared. */
async function requeueClearedBaseFailures(
  cycle: RetryCycle,
  reads: MergeWriterReads,
  record: MergePorts['record'],
  items: readonly Work[],
  ledger: Record<string, MergeLedgerState>,
): Promise<boolean> {
  if (!reads.git) return false;
  const candidates = items.flatMap(work => {
    const head = work.candidate?.sha.toLowerCase(), state = ledger[work.key];
    if (!head || work.stage === 'done' || !work.submission || work.observation?.source !== 'control-plane' || work.reworkRequested || work.hold || parkedOnHuman(work) || work.observation?.merged) return [];
    if (!state || state.state !== 'refused' || state.head !== head || state.refusal?.kind !== 'merge' || state.refusal.cause !== 'host-fault') return [];
    const parsed = parseBaseFailureReason(state.refusal.reason);
    return parsed ? [{ work, head, state, parsed }] : [];
  });
  if (!candidates.length) return false;
  let tip: string;
  try { tip = (await reads.fetch()).toLowerCase(); } catch { return false; }
  const stands = new Map<string, boolean>();
  let changed = false;
  for (const { work, head, state, parsed } of candidates) {
    const key = `${parsed.tip}:${parsed.files.join(',')}`;
    if (!stands.has(key)) stands.set(key, !!(await baseFailureStands(args => reads.git!(args), parsed, tip)));
    if (stands.get(key)) continue;
    const reason = `${reads.baseBranch} moved to ${tip.slice(0, 12)} and cleared the base failure on ${parsed.tip.slice(0, 12)}, so head ${head.slice(0, 12)} is queued again for trial`;
    try { await record(work, { kind: 'refused', head, reason, cause: 'stale' }); } catch { continue; }
    ledger[work.key] = { ...state, state: 'refused', head, refusal: { kind: 'merge', reason, cause: 'stale' }, events: state.events + 1 };
    recordAction(cycle, `merge-writer-base-clear:${work.key}:${head}`, work.key, 'done', `Re-queued ${work.key} head ${head.slice(0, 12)} for trial: ${reads.baseBranch} ${tip.slice(0, 12)} cleared the base failure on ${parsed.tip.slice(0, 12)}`, 1);
    changed = true;
  }
  return changed;
}

/** GY-4779: `answered` names the tips whose base failure a landed revert (or one in flight) already answered; the hold lifts for them. */
const baseFailureHolds = (reads: MergeWriterReads, ledger: Readonly<Record<string, MergeLedgerState>>, due: readonly Work[], answered: readonly string[] = []): Promise<TipHold> =>
  reads.git && Object.values(ledger).some(entry => entry.state === 'refused' && entry.refusal?.cause === 'host-fault')
    ? tipFailureHolds(reads, due, work => isHotfix(work) || isBaseRepair(work), async tip => (await standingFailureOn(args => reads.git!(args), ledger, tip, answered))?.reason ?? null)
    : Promise.resolve({ red: false, held: new Set<string>(), reason: '' });
const gateFailureHolds = (reads: MergeWriterReads, due: readonly Work[]): Promise<TipHold> => {
  const record = due.length ? gateRedRecord(reads) : null;
  return record
    ? tipFailureHolds(reads, due, work => isHotfix(work) || isGateRepair(work) || isBaseRepair(work), tip => gateFailedNamingNoTest(record, tip) ? (record.lastOutcome?.reason ?? 'the batch gate failed naming no failing test') : null)
    : Promise.resolve({ red: false, held: new Set<string>(), reason: '' });
};

export type RevertSettled = { ok: true } | { ok: false; reason: string; retry?: boolean };
interface Flight { key: string; id: string; head: string; startedAt: string; settled: { results: HeadResult[] } | { error: unknown } | { revert: RevertSettled } | { baseRevert: BaseRevertResult } | null; done?: Promise<void>; revert?: RevertFlight | BaseRevertFlight; baseFailure?: BaseFailure; failureTip?: string; trials?: Set<RunningTrial>; keys?: string[]; attempt?: string; slots?: number; adopted?: Map<string, TrialRunHandle>; reworked?: Set<string> }
interface RunningTrial { heads: { key: string; head: string }[]; controller: AbortController }
const flights = new WeakMap<DaemonState, Set<Flight>>();
const flightsOf = (state: DaemonState) => { let live = flights.get(state); if (!live) flights.set(state, live = new Set()); return live; };
const flying = (state: DaemonState) => (flights.get(state)?.size ?? 0) > 0;
const flightSlots = (state: DaemonState) => [...flights.get(state) ?? []].reduce((sum, flight) => sum + (flight.slots ?? flight.keys?.length ?? 1), 0);
const revertWaiting = new WeakSet<DaemonState>();
const turns = new WeakMap<DaemonState, { turn: Promise<unknown> }>();

/** GY-3182: serializes fetch, merge and push across concurrent flights so refs are never written at once. */
export function sharedTurns(state: DaemonState, reads: MergeWriterReads, options: { holdForGate?: boolean } = {}): MergeWriterReads {
  let held = turns.get(state);
  if (!held) turns.set(state, held = { turn: Promise.resolve() });
  const serial = <A extends unknown[], T>(call: (...args: A) => Promise<T>) => (...args: A): Promise<T> => {
    const next = held.turn.then(() => call(...args));
    held.turn = next.catch(() => {});
    return next;
  };
  const push = serial(reads.push);
  const waiting: MergeWriterReads['push'] = options.holdForGate === false ? push : async (sha, baseTip) => {
    if (gatePushHold(state)) await afterGateRevert(state, (await reads.git?.(['log', '-1', '--format=%s', sha]).catch(() => ''))?.trim() || sha.slice(0, 12));
    return push(sha, baseTip);
  };
  return { ...reads, fetch: serial(reads.fetch), merge: serial(reads.merge), push: waiting, ...(reads.pushVerified ? { pushVerified: serial(reads.pushVerified) } : {}) };
}

function nameFlight(state: DaemonState) {
  const writer = state.mergeWriter, first = writer.inFlights?.[0];
  if (!first) { writer.inFlight = null; delete writer.inFlights; return; }
  const owner = [...flights.get(state) ?? []].find(flight => flight.keys?.includes(first.key));
  writer.inFlight = { key: first.key, id: first.id, head: first.head, startedAt: first.startedAt, ...(owner?.attempt ? { attempt: owner.attempt } : {}), step: first.step, stepStartedAt: first.stepStartedAt, ...(first.run ? { run: first.run } : {}) };
}

/** GY-3099: registers each trial with its carried heads so the cycle can abort stale trials immediately. */
function cancellableTrials(ports: MergeWriterReads, trials: Set<RunningTrial>): MergeWriterReads {
  const wrap = <T>(heads: { key: string; head: string }[] | undefined, call: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const running: RunningTrial = { heads: heads ?? [], controller: new AbortController() }, signal = running.controller.signal;
    trials.add(running);
    const cancelled = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    const run = Promise.resolve(call(signal));
    run.catch(() => {});
    return Promise.race([run, cancelled]).finally(() => trials.delete(running));
  };
  return {
    ...ports,
    ...(ports.withTrialSlot ? { withTrialSlot: (key, job, onStep, heads) => wrap(heads, signal => ports.withTrialSlot!(key, job, onStep, heads, signal)) } : {}),
    trial: (mergeSha, files, item, baseTip, onStep, onTiming, heads, share) => wrap(heads, signal => ports.trial(mergeSha, files, item, baseTip, onStep, onTiming, heads, share, signal)),
  };
}

function carriedHeadStale(work: readonly Work[], key: string, head: string): string | null {
  const item = work.find(entry => entry.key === key);
  if (!item) return `${key} is no longer available`;
  const current = item.candidate?.sha.toLowerCase() ?? null;
  if (current !== head) return `${key}'s head ${head.slice(0, 12)} was replaced by ${current ? current.slice(0, 12) : 'no candidate'}`;
  if (item.reworkRequested) return `${key}'s head ${head.slice(0, 12)} was returned for rework`;
  if (item.hold) return `${key} was held`;
  if (parkedOnHuman(item)) return `${key} was parked`;
  return null;
}

const cancelReason = (reason: unknown) => reason instanceof TrialCancelledError ? reason.reason : reason instanceof Error ? reason.message : String(reason);

/** How long an in-flight position's step has run on the cycle's clock; null when it names no moment. */
const stepAge = (position: { startedAt: string; stepStartedAt?: string; step?: string }, now: number): number | null => {
  if (mergeStepWaiting(position.step)) return null;
  const at = Date.parse(position.stepStartedAt ?? position.startedAt);
  return Number.isFinite(at) ? Math.max(0, now - at) : null;
};

/** Parts of a remote placement that run here or wait their turn: no evidence of a stall (GY-4744). */
const localPart = /local-only|this machine|^waiting for|trial image/i;
const trialStallKey = (key: string, head: string) => `trial-stall:${key}:${head}`;

/** Cancelled trials can settle immediately, but siblings outside trial() still need the loop. */
async function settleCancelledTrials(live: Iterable<Flight>): Promise<void> {
  const pending = [...live].filter(flight => {
    const trials = [...flight.trials ?? []];
    return trials.length > 0 && trials.every(running => running.controller.signal.aborted)
      && (flight.keys ?? [flight.key]).every(key => trials.some(running => running.heads.some(head => head.key === key)));
  }).flatMap(flight => flight.done ? [flight.done] : []);
  if (!pending.length) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.allSettled(pending), new Promise<void>(done => { timer = setTimeout(done, 10_000); timer.unref?.(); })]).finally(() => clearTimeout(timer));
}

/** Replace the first stalled remote step per head; its replacement keeps the normal timeout bound.
 * run-e2e has no shard silence watch. Only a step explicitly running on the assigned host can
 * bench it: local fallbacks, image builds and slot waits are not evidence against that host.
 */
async function replaceStalledHostTrials(cycle: Cycle, live: Set<Flight>): Promise<Set<string>> {
  const { state, now } = cycle, writer = state.mergeWriter, replaced = new Set<string>(), stalled: { flight: Flight; heads: string[] }[] = [];
  // A trial and its outer slot wrapper share heads; cancel both before the next cycle uses the replacement marker.
  const previousReplacements = [...writer.stallReplacements ?? []];
  const slots = heavyJobsDirectory();
  let machines = readMachines(slots) ?? [];
  for (const flight of live) {
    if (flight.settled) continue;
    for (const running of flight.trials ?? []) {
      const position = running.heads.map(({ key }) => writer.inFlights?.find(entry => entry.key === key)).find(entry => entry?.host && entry.host !== 'this machine');
      const age = position ? stepAge(position, now()) : null;
      if (!position?.host || age === null || age < mergeStallMs || running.controller.signal.aborted) continue;
      // GY-4780: a stalled step that is not running on the host (the tests step after every shard reported, a stuck image send) is re-trialled without benching it.
      const onHost = !!position.step?.endsWith(` on ${position.host}`);
      if (!onHost && localPart.test(position.step ?? '')) continue;
      const host = position.host, minutes = Math.floor(age / 60_000), keys = running.heads.map(({ key }) => key).join(', ');
      if (running.heads.some(({ key, head }) => previousReplacements.some(entry => entry.key === key && entry.head === head))) {
        // GY-4780: a second stall is left to its deadline and told to the Lead once.
        const first = running.heads[0]!, stallKey = trialStallKey(first.key, first.head);
        if (!state.actions[stallKey]) recordAction(cycle, stallKey, first.key, 'failed', `${keys}: the merge trial stalled again, ${minutes} min at '${position.step}' on ${host}, after one automatic re-trial; find what the step waits on, then hold and release ${first.key}.`, 1, 'attention');
        continue;
      }
      if (onHost) {
        const target = machines.find(machine => machineName(machine.name) === host)?.name ?? host;
        await benchHost(target, `its merge trial of ${keys} went ${minutes} min in '${position.step}' without advancing`).catch(() => {});
        if (machines.length) { machines = machines.map(machine => machineName(machine.name) === host ? { ...machine, away: true } : machine); writeMachines(slots, machines); }
      }
      for (const { key, head } of running.heads) {
        const replacements = writer.stallReplacements ??= [];
        if (!replacements.some(entry => entry.key === key && entry.head === head)) writer.stallReplacements = [...replacements, { key, head }].slice(-mergeWriterKeptQueue);
      }
      running.controller.abort(new TrialCancelledError(onHost
        ? `its trial went ${minutes} min in '${position.step}' without advancing, so ${host} is treated as a host fault: the trial was cancelled, ${host} benched for ${Math.round(hostBenchMs / 60_000)} minutes and the head is tried on another machine`
        : `its trial went ${minutes} min in '${position.step}' on ${host} without advancing, so it is treated as a host fault: the trial was cancelled and the head is trialled again at once`));
      stalled.push({ flight, heads: running.heads.map(({ key }) => key) });
    }
  }
  if (!stalled.length) return replaced;
  await settleCancelledTrials(new Set(stalled.map(({ flight }) => flight)));
  for (const { flight, heads } of stalled) if (flight.settled) for (const key of heads) replaced.add(key);
  return replaced;
}

const itemPreviews = new WeakMap<DaemonState, Map<string, LivePreview>>();
export const mergeWriterInFlight = (state: DaemonState) => [...flights.get(state) ?? []].some(flight => !flight.settled);
export const mergeWriterIdle = async (state: DaemonState) => {
  const deadline = Date.now() + 600_000;
  while (mergeWriterInFlight(state)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    const pending = [...flights.get(state) ?? []].filter(flight => !flight.settled && flight.done).map(flight => flight.done!);
    if (pending.length) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(pending), new Promise<void>(resolve => { timer = setTimeout(resolve, remaining); })]).finally(() => clearTimeout(timer));
    } else {
      await new Promise(resolve => setTimeout(resolve, Math.min(5, remaining)));
    }
  }
};
const mergeWriterActionKey = (key: string, head: string) => `merge-writer:${key}:${head}`;
export const snapshotLedger = (work: readonly Work[]): Record<string, MergeLedgerState> => Object.fromEntries(work.flatMap(item => item.mergeLedger ? [[item.key, item.mergeLedger] as const] : []));

/** The rework a failed trial grounds (AC-3, GY-3150, GY-3488). */
export const trialFailureRework = (work: Work, head: string, reason: string, cause: MergeRefusalCause = 'trial-failed') => {
  const lead = `${work.key}: the merge writer's trial of candidate ${head.slice(0, 12)} failed: `, tail = cause === 'conflict'
    ? `. The base moved: run sync ${work.key}, resolve the files above keeping both sides' intent, rerun your bound tests, then complete ${work.key} EPOCH --head NEWSHA.`
    : `. Reproduce with node --import tsx tests/helpers/run-tests.ts FILES (the files named above), fix the cause rather than the test, then complete ${work.key} EPOCH --head NEWSHA.`;
  const room = reworkReasonMax - lead.length - tail.length, marker = '\nlog tail:\n', at = reason.indexOf(marker) + marker.length;
  const fitted = reason.length <= room ? reason : at >= marker.length && at < room ? `${reason.slice(0, at)}${reason.slice(at - room)}` : reason.slice(0, room);
  return { reason: `${lead}${fitted}${tail}`, input: { previousWorkerStopped: true as const, binding: `${head}:${mergeWriterTrialGround}` } };
};

// ---- Repeated trial timeouts refuse the head (GY-2079) ------------------------------------------------

const timeoutFiles = (error: TrialTimeoutError) => [...new Set(error.logTail.match(/tests\/[\w./-]+\.test\.ts/g) ?? [])];
export const trialTimeoutReason = (count: number, files: readonly string[]) =>
  `trial failed: the trial timed out ${count} times while other heads passed or waited${files.length ? `: ${files.slice(0, 10).join(', ')}` : ''}`.slice(0, 2000);
type TrialTimeout = NonNullable<MergeWriterState['timeouts']>[number];

function countTrialTimeout(writer: MergeWriterState, flight: { key: string; id: string; head: string }, at: string, files: readonly string[], othersWaiting: boolean): TrialTimeout {
  const timeouts = writer.timeouts ??= [], counted = timeouts.find(entry => entry.key === flight.key && entry.head === flight.head);
  if (!counted) {
    const record: TrialTimeout = { key: flight.key, id: flight.id, head: flight.head, at, count: 1, othersPassed: false, reason: null };
    writer.timeouts = [...timeouts, record].slice(-mergeWriterKeptTimeouts);
    return record;
  }
  if (counted.othersPassed || othersWaiting) { counted.count = Math.min(counted.count + 1, 100_000); counted.othersPassed = false; if (counted.count >= mergeWriterTrialTimeoutRefusals) counted.reason = trialTimeoutReason(counted.count, files); }
  counted.at = at;
  return counted;
}

// ---- Record writes that converge (GY-1852) ------------------------------------------------------------

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const replyUnknown = (error: unknown) => { const status = mergeRecordStatus(error); return status === null || status >= 500 || status === 408 || status === 429; };

/** GY-3183, GY-3509: scales default deadline and cores by concurrent trial `share`, preserving explicit deadlines. */
export function trialShareAllowance(share: number | undefined, timeoutMs?: number, cores = availableParallelism()): { timeoutMs: number; cores?: number } {
  const deadline = timeoutMs ?? trialTimeoutMinutes * 60_000;
  return !share || share <= 1 ? { timeoutMs: deadline } : { timeoutMs: timeoutMs ?? deadline * share, cores: Math.max(2, Math.floor(cores / share)) };
}

const mergeWriterFlightBoundMs = (run: { intervalSeconds?: number; mergeWriter?: { parallel?: number } }) =>
  ((run.mergeWriter?.parallel ?? defaultMergeWriterParallel) + 1) * (trialTimeoutMinutes * 60_000 + (run.intervalSeconds ?? 20) * 1000);

const attemptProgressLine = (item: { key: string }, event: MergeRecordEvent): string => {
  const sha = (value: unknown) => typeof value === 'string' && value ? value.slice(0, 12) : null;
  switch (event.kind) {
    case 'intent': return `${item.key}'s head ${sha(event.head)} recorded its merge intent on base tip ${sha(event.baseTip)} as merge ${sha(event.mergeSha)}`;
    case 'trial': return `${item.key}'s merge ${sha(event.mergeSha)} recorded its trial (${event.outcome})`;
    case 'pushed': return `${item.key}'s merge ${sha(event.mergeSha)} was recorded pushed`;
    case 'reconciled': return `${item.key}'s merge ${sha(event.mergeSha)} was reconciled: the base holds it`;
    case 'refused': return `${item.key}'s head ${sha(event.head)} recorded its refusal: ${event.reason.slice(0, 300)}`;
    case 'trial-step': return `${item.key}'s merge trial is now at ${event.step}`;
    default: return `${item.key} recorded a ${(event as { kind: string }).kind} step`;
  }
};

const unconfirmedWaiters = new WeakMap<MergeWriterState, Map<string, Set<() => void>>>();
const hasUnconfirmed = (writer: MergeWriterState, id: string) => (writer.unconfirmed ?? []).some(entry => entry.id === id);
const waitForConfirmed = (writer: MergeWriterState, id: string) => new Promise<void>(resolve => {
  const byItem = unconfirmedWaiters.get(writer) ?? new Map<string, Set<() => void>>();
  unconfirmedWaiters.set(writer, byItem.set(id, (byItem.get(id) ?? new Set()).add(resolve)));
});
const notifyConfirmed = (writer: MergeWriterState) => {
  const byItem = unconfirmedWaiters.get(writer);
  if (!byItem) return;
  for (const [id, set] of byItem) if (!hasUnconfirmed(writer, id)) { byItem.delete(id); for (const resolve of set) resolve(); }
};

/** GY-1852, GY-3981: per-attempt ordered recorder that queues unknown-reply writes for `replayUnconfirmed`. */
function attemptRecorder(writer: MergeWriterState, record: MergePorts['record'], attempt: string, at: () => string): MergePorts['record'] {
  const nextByItem = new Map<string, number>(), inFlightByItem = new Map<string, Set<Promise<unknown>>>();
  return async (item, event) => {
    let active = inFlightByItem.get(item.id);
    if (event.kind !== 'trial-step' && active?.size) await Promise.allSettled([...active]);
    while (hasUnconfirmed(writer, item.id)) await waitForConfirmed(writer, item.id);
    const write = nextByItem.get(item.id) ?? 0;
    nextByItem.set(item.id, write + 1);
    const mergeAttempt = { id: attempt, write };
    writer.progress = { at: at(), what: attemptProgressLine(item, event) };
    if (!active) inFlightByItem.set(item.id, active = new Set());
    const pending = Promise.resolve().then(() => record({ ...item, mergeAttempt }, event)).catch(error => {
      if (!keyReusedRefusal(error) && replyUnknown(error)) {
        writer.unconfirmed = [...writer.unconfirmed ?? [], { key: item.key, id: item.id, attempt, write: mergeAttempt.write, event: { ...event }, sentAt: at(), replays: 0, lastError: errorText(error).slice(0, 2000) }].slice(-mergeWriterKeptUnconfirmed);
      }
      throw error;
    });
    active.add(pending);
    try { return await pending; }
    finally { active.delete(pending); }
  };
}

type RetryCycle = Pick<Cycle, 'state' | 'now' | 'snapshot' | 'performed'>;
type ServeRevertCycle = Pick<Cycle, 'state' | 'effects' | 'now' | 'snapshot' | 'performed'>;

/** Drains a persisted retry queue: runs `step` per entry, records its action, and returns entries kept for the next cycle. */
async function drainRetryQueue<T>(
  cycle: RetryCycle,
  entries: readonly T[],
  actionFor: (entry: T) => { key: string; work: string; attempts: number; kind?: DaemonActionKind },
  step: (entry: T, kept: readonly T[], action: (actionState: 'done' | 'failed', detail: string) => void) => Promise<T | void>,
): Promise<T[]> {
  const kept: T[] = [];
  for (const entry of entries) {
    const meta = actionFor(entry);
    const keep = await step(entry, kept, (actionState, detail) => recordAction(cycle, meta.key, meta.work, actionState, detail, meta.attempts, meta.kind));
    if (keep !== undefined) kept.push(keep);
  }
  return kept;
}

/** GY-1852, GY-3981: replays every unconfirmed write with identical input/key; adopts the ledger on refusal or replay exhaustion. */
export async function replayUnconfirmed(cycle: RetryCycle, record: MergePorts['record']): Promise<boolean> {
  const writer = cycle.state.mergeWriter;
  if (!writer.unconfirmed?.length) return false;
  const pendingList = writer.unconfirmed, handled = new Set(pendingList);
  const kept = await drainRetryQueue(
    cycle,
    pendingList,
    pending => ({ key: `merge-writer-replay:${pending.key}:${pending.attempt}:${pending.write}`, work: pending.key, attempts: pending.replays + 1 }),
    async (pending, alreadyKept, action) => {
      if (alreadyKept.some(entry => entry.id === pending.id)) return pending;
      const kind = String(pending.event.kind), item = cycle.snapshot.work.find(entry => entry.id === pending.id);
      const ledger = item?.mergeLedger ? `${item.mergeLedger.state}${item.mergeLedger.mergeSha ? ` ${item.mergeLedger.mergeSha.slice(0, 12)}` : ''}` : 'empty';
      const adopt = (why: string) => action('done', `The ${kind} record of ${pending.key} (attempt ${pending.attempt}, write ${pending.write}) ${why}; it is never sent again: the item's merge ledger (${ledger}) is adopted and the next merge runs under a new attempt id`);
      if (!item) { adopt('names an item the snapshot no longer holds'); return; }
      const head = String(pending.event.head ?? '').toLowerCase(), reason = String(pending.event.reason ?? '');
      const cause = typeof pending.event.cause === 'string' ? pending.event.cause as MergeRefusalCause : undefined;
      const owe = () => { if (kind === 'refused' && isReworkCause(cause)) oweRework(writer, { key: pending.key, id: pending.id, head, reason: reason.slice(0, 2000), ...(cause ? { cause } : {}), refusedAt: nowIso(cycle) }); };
      try {
        await record({ ...item, mergeAttempt: { id: pending.attempt, write: pending.write } }, pending.event as unknown as MergeRecordEvent);
        owe();
        action('done', `Replayed the ${kind} record of ${pending.key} (attempt ${pending.attempt}, write ${pending.write}) with its exact input; the server answered its receipt and the merge proceeds from the ledger`);
      } catch (error) {
        if (item.mergeLedger?.state === 'refused' && item.mergeLedger.head?.toLowerCase() === head && item.mergeLedger.refusal?.reason === reason) owe();
        if (keyReusedRefusal(error)) adopt('was refused as a key reused with different input');
        else if (!replyUnknown(error)) adopt(`was refused: ${errorText(error).slice(0, 500)}`);
        else if (pending.replays + 1 >= mergeWriterUnconfirmedReplays) adopt(`was still unanswered after ${pending.replays + 1} replays: ${errorText(error).slice(0, 500)}`);
        else {
          action('failed', `The ${kind} record of ${pending.key} (attempt ${pending.attempt}, write ${pending.write}) is still unanswered (replay ${pending.replays + 1}); it is replayed with its exact input next cycle and ${pending.key}'s next write waits: ${errorText(error)}`);
          return { ...pending, replays: pending.replays + 1, lastError: errorText(error).slice(0, 2000) };
        }
      }
    },
  );
  const remaining = [...kept, ...(writer.unconfirmed ?? []).filter(entry => !handled.has(entry))].slice(-mergeWriterKeptUnconfirmed);
  if (remaining.length) writer.unconfirmed = remaining; else delete writer.unconfirmed;
  notifyConfirmed(writer);
  return true;
}

/** The action key a pending rework of `key`'s `head` is recorded under. */
export const mergeWriterReworkKey = (key: string, head: string) => `${mergeWriterActionKey(key, head)}:rework`;

/** Re-checks a conflict refusal against main (GY-4016) and applies its rework immediately (GY-4819); returns true once settled, false to fall back to `writer.reworks`. */
async function reworkConflictRefusal(cycle: Pick<Cycle, 'state' | 'effects' | 'now' | 'performed'>, reads: MergeWriterReads, item: Work, head: string, reason: string): Promise<boolean> {
  const writer = cycle.state.mergeWriter;
  if (!cycle.effects.rework || hasUnconfirmed(writer, item.id)) return false;
  const key = mergeWriterReworkKey(item.key, head), attempts = (cycle.state.actions[key]?.attempts ?? 0) + 1;
  try {
    const tip = await reads.fetch(), merged = await reads.merge(head, tip, item);
    if (!('conflict' in merged)) {
      await attemptRecorder(writer, reads.record, randomUUID(), () => nowIso(cycle))(item, { kind: 'refused', head, reason: `${reads.baseBranch} moved to ${tip.slice(0, 12)}, onto which head ${head.slice(0, 12)} merges without conflict, so the head is queued again for its trial there`, cause: 'stale' });
      recordAction(cycle, key, item.key, 'done', `${item.key} head ${head.slice(0, 12)} now merges cleanly onto ${reads.baseBranch} ${tip.slice(0, 12)}: it is trialled there instead of returned to a worker`, attempts, 'judgement');
      return true;
    }
  } catch { return false; }
  const rework = trialFailureRework(item, head, reason, 'conflict');
  try {
    await cycle.effects.rework(item, rework.reason, rework.input.binding);
    recordAction(cycle, key, item.key, 'done', `Returned ${item.key} to a worker on the merge writer's refusal of head ${head}`, attempts, 'judgement');
    return true;
  } catch { return false; }
}

/** Requests every owed rework (AC-3) unless already applied; re-checks conflicts against main (GY-4016). */
async function requestPendingReworks(cycle: ServeRevertCycle, reads: MergeWriterReads): Promise<boolean> {
  const { state, effects, snapshot } = cycle, writer = state.mergeWriter;
  for (const item of snapshot.work) {
    const refused = trialRefusalHeld(item.candidate, item.mergeLedger);
    if (!refused || item.reworkRequested) continue;
    oweRework(writer, { key: item.key, id: item.id, head: item.candidate!.sha.toLowerCase(), reason: refused.reason.slice(0, 2000), cause: refused.cause, refusedAt: nowIso(cycle) });
  }
  if (!writer.reworks.length) return false;
  writer.reworks = await drainRetryQueue(
    cycle,
    writer.reworks,
    pending => ({ key: mergeWriterReworkKey(pending.key, pending.head), work: pending.key, attempts: pending.attempts + 1, kind: 'judgement' }),
    async (pending, _kept, action) => {
      const item = snapshot.work.find(entry => entry.key === pending.key);
      if (!item || item.stage === 'done' || item.reworkRequested || item.candidate?.sha.toLowerCase() !== pending.head) {
        action('done', `The rework the merge writer's refusal of ${pending.key} head ${pending.head} grounds is applied: the snapshot shows the item ${!item || item.stage === 'done' ? 'done' : item.reworkRequested ? 'returned to a worker' : 'on a new head'}`);
        return;
      }
      const retry = (lastError: string): PendingRework => ({ ...pending, attempts: pending.attempts + 1, lastError: lastError.slice(0, 2000) });
      if (!effects.rework) {
        action('failed', `The rework the merge writer's refusal of ${pending.key} head ${pending.head} grounds waits: this loop runs without the master identity, so apply it with mainworks master rework ${pending.key} REASON`);
        return retry('this loop runs without the master identity');
      }
      if (pending.cause === 'conflict') {
        if (hasUnconfirmed(writer, item.id)) return pending;
        try {
          const tip = await reads.fetch(), merged = await reads.merge(pending.head, tip, item);
          if (!('conflict' in merged)) {
            await attemptRecorder(writer, reads.record, randomUUID(), () => nowIso(cycle))(item, { kind: 'refused', head: pending.head, reason: `${reads.baseBranch} moved to ${tip.slice(0, 12)}, onto which head ${pending.head.slice(0, 12)} merges without conflict, so the head is queued again for its trial there`, cause: 'stale' });
            action('done', `${pending.key} head ${pending.head.slice(0, 12)} now merges cleanly onto ${reads.baseBranch} ${tip.slice(0, 12)}: it is trialled there instead of returned to a worker`);
            return;
          }
        } catch (error) { return retry(errorText(error)); }
      }
      const rework = trialFailureRework(item, pending.head, pending.reason, pending.cause);
      try {
        await effects.rework(item, rework.reason, rework.input.binding);
        action('done', `Returned ${pending.key} to a worker on the merge writer's refusal of head ${pending.head}`);
      } catch (error) {
        action('failed', `The rework the merge writer's refusal of ${pending.key} head ${pending.head} grounds was not applied (attempt ${pending.attempts + 1}); it is applied again next cycle: ${errorText(error)}`);
        return retry(errorText(error));
      }
    },
  );
  return true;
}

// ---- The base-failure revert: the merge that turned main red comes back out (GY-4779) ------------------

/** How many answered base failures `state.mergeWriter` keeps. */
export const mergeWriterKeptBaseReverts = 20;
const baseRevertState = (state: DaemonState) => state.mergeWriter.baseRevert ??= { searching: null, answered: [], retry: null };

/** GY-4779: the base failures a landed revert answers, by the tip its trial failed on: the hold lifts for them. */
export const answeredBaseFailures = (writer: Partial<MergeWriterState> | null | undefined): string[] =>
  (writer?.baseRevert?.answered ?? []).filter(entry => entry.revert).map(entry => entry.failureTip);
/** GY-4779: the base failures the writer answered or is answering itself (a landed revert, a bisect or revert in flight): the Lead is not woken for them. */
export const quietedBaseFailures = (writer: Partial<MergeWriterState> | null | undefined): string[] => {
  const cursor = writer?.baseRevert, revert = writer?.inFlight?.revert;
  return [...answeredBaseFailures(writer), ...(cursor?.searching ? [cursor.searching.tip] : []), ...(revert && isBaseRevert(revert) ? [revert.failureTip] : [])];
};

/** GY-4779: the base failure standing on main's tip now, with that tip and the tip the ledger named, as the hold reads it; null when none stands. */
async function standingBaseFailure(cycle: ServeRevertCycle, reads: MergeWriterReads, fetchedTip?: string): Promise<{ tip: string; failureTip: string; failure: BaseFailure } | null> {
  const ledger = snapshotLedger(cycle.snapshot.work);
  if (!reads.git || !Object.values(ledger).some(entry => entry.state === 'refused' && entry.refusal?.cause === 'host-fault')) return null;
  try {
    const tip = fetchedTip ?? (await reads.fetch()).toLowerCase();
    const standing = await standingFailureOn(args => reads.git!(args), ledger, tip, answeredBaseFailures(cycle.state.mergeWriter));
    const parsed = standing ? parseBaseFailureReason(standing.reason) : null;
    if (!parsed) return null;
    // The revert targets main's current `tip` (a hotfix may have moved main since `parsed.tip`), while `failureTip` keys the ledger's hold.
    // The lists are kept to the state's caps, so the bisect, the revert in flight and the answer all persist.
    return { tip, failureTip: parsed.tip, failure: { tip, files: parsed.files.slice(0, baseRevertFilesMax), tests: parsed.tests.slice(0, baseRevertTestsMax) } };
  } catch { return null; }
}

/** GY-4779: sends a reverted culprit back to rework, naming the failing tests; false when this loop cannot (no master identity, or the item left the snapshot). */
async function reworkBaseCulprit(cycle: ServeRevertCycle, culprit: string, revertSha: string, failure: Pick<BaseFailure, 'tip' | 'files' | 'tests'>): Promise<boolean> {
  const item = cycle.snapshot.work.find(entry => entry.key === culprit);
  if (!item || !cycle.effects.rework) return false;
  const tests = failure.tests.length ? ` (${failure.tests.slice(0, 10).join('; ')})` : '';
  await cycle.effects.rework(item, `Your merge was reverted from main as ${revertSha.slice(0, 12)}: ${baseFailureName(failure)} failed on main's tip ${failure.tip.slice(0, 12)} once it landed${tests}. Land it again with those tests passing, fixed at the cause.`.slice(0, 4000), undefined, revertSha);
  return true;
}

/** GY-4779: one base-failure revert attempt. The standing failure's landings are bisected and its culprit's revert tried and pushed beside the cycle, merges waiting meanwhile; true when this cycle started one. */
async function baseRevertAttempt(cycle: ServeRevertCycle, reads: MergeWriterReads, fetchedTip?: string): Promise<boolean> {
  const { state, snapshot } = cycle, writer = state.mergeWriter, cursor = baseRevertState(state);
  if (writer.inFlight?.revert || flying(state)) return false;
  cursor.searching = null;
  const standing = await standingBaseFailure(cycle, reads, fetchedTip);
  if (!standing) return false;
  const { tip, failureTip, failure } = standing, named = baseFailureName(failure);
  if (cursor.answered.some(entry => entry.failureTip === failureTip)) return false;
  if (state.diskHeadroom || cpuPressureHeld(state) || reads.drain?.()) return false;
  if (cursor.retry?.failureTip === failureTip && cursor.retry.baseTip === tip && cycle.now() - Date.parse(cursor.retry.at) < baseFailureHoldMs) return false;
  cursor.retry = null;
  const at = () => nowIso(cycle), share = Math.max(1, busyTrialSlots(state)), actionKey = `merge-writer-base-revert:${failureTip.slice(0, 12)}`;
  const timed = timedMergePorts(reads, writer, () => cycle.effects.persist(state));
  let onStep: ((step: string) => void) | undefined;
  const entry: Flight = { key: 'main', id: 'main', head: tip, startedAt: at(), settled: null, baseFailure: failure, failureTip };
  cursor.searching = { tip: failureTip, files: failure.files, tests: failure.tests };
  flightsOf(state).add(entry);
  recordAction(cycle, actionKey, null, 'done', `Main fails ${named} on ${tip.slice(0, 12)}: finding the merge that turned it red`, 1);
  const retry = (reason: string): BaseRevertResult => ({ outcome: 'retry', culprit: null, reason: reason.slice(0, 2000) });
  entry.done = runBaseFailureRevert({ git: reads.git!, push: timed.push,
    trial: (sha, files, item, options) => timed.trial(sha, files, item, undefined, options?.onStep, undefined, [{ key: item.key, head: sha }], share) },
  failure, snapshot.work,
  step => {
    if (entry.settled) return;
    if (!entry.revert) { writer.progress = { at: at(), what: step }; void cycle.effects.persist(state).catch(() => {}); return; }
    onStep?.(step);
  },
  async (prepared, run) => {
    const { culprit } = prepared, startedAt = at();
    const context: BaseRevertFlight = { failureTip, failingFiles: failure.files, failingTests: failure.tests,
      culprit: culprit.key, mergeSha: culprit.mergeSha, revertSha: prepared.revertSha, baseTip: tip };
    writer.inFlight = { key: culprit.key, id: culprit.item?.id ?? culprit.key, head: prepared.revertSha, startedAt, attempt: randomUUID(), step: 'revert trial', stepStartedAt: startedAt, revert: context };
    try { await cycle.effects.persist(state); } catch (error) { writer.inFlight = null; throw error; }
    Object.assign(entry, { key: culprit.key, id: culprit.item?.id ?? culprit.key, head: prepared.revertSha, revert: context });
    onStep = step => {
      if (writer.inFlight?.head !== prepared.revertSha) return;
      if (step !== writer.inFlight.step) writer.inFlight = { ...writer.inFlight, step, stepStartedAt: at() };
      void cycle.effects.persist(state).catch(() => {});
    };
    await run().then(decided => { entry.settled = { baseRevert: decided }; }, error => { entry.settled = { baseRevert: retry(errorText(error)) }; });
  }).then(decided => { if (decided.outcome !== 'scheduled') entry.settled = { baseRevert: decided }; }, error => { entry.settled ??= { baseRevert: retry(errorText(error)) }; });
  return true;
}

/** GY-4779: settles one base-failure revert flight: a landed revert is remembered (its hold lifts) and its culprit sent back to rework; a failure no revert answers is remembered too, so nothing tries it twice; a push to retry is waited for. */
async function settleBaseRevert(cycle: ServeRevertCycle, reads: MergeWriterReads, flight: { key: string; baseFailure?: BaseFailure; failureTip?: string; revert?: RevertFlight | BaseRevertFlight }, result: BaseRevertResult) {
  const cursor = baseRevertState(cycle.state), revert = flight.revert && isBaseRevert(flight.revert) ? flight.revert : null;
  const failure: BaseFailure | null = flight.baseFailure ?? (revert ? { tip: revert.baseTip, files: revert.failingFiles, tests: revert.failingTests } : null);
  if (!failure || result.outcome === 'scheduled') return;
  const failureTip = flight.failureTip ?? revert?.failureTip ?? failure.tip;
  if (cursor.searching?.tip === failureTip) cursor.searching = null;
  const named = baseFailureName(failure), actionKey = `merge-writer-base-revert:${failureTip.slice(0, 12)}`, attempts = (cycle.state.actions[actionKey]?.attempts ?? 0) + 1;
  const culprit = result.culprit;
  const remember = (answer: Omit<(typeof cursor.answered)[number], 'failureTip'>) => {
    cursor.answered = [...cursor.answered.filter(entry => entry.failureTip !== failureTip), { failureTip, ...answer }].slice(-mergeWriterKeptBaseReverts);
    if (cursor.retry?.failureTip === failureTip) cursor.retry = null;
  };
  if (result.outcome === 'retry') {
    cursor.retry = { failureTip, baseTip: revert?.baseTip ?? failure.tip, reason: result.reason.slice(0, 2000), at: nowIso(cycle) };
    recordAction(cycle, actionKey, culprit?.key ?? null, 'failed', `The revert of ${culprit ? `${culprit.key}'s merge ${culprit.mergeSha.slice(0, 12)}` : named} for main's ${named.slice(0, 200)} on ${failure.tip.slice(0, 12)} was not pushed: ${result.reason}; it is tried again once the base tip moves or the hold elapses`, attempts);
    return;
  }
  if (result.outcome === 'held') {
    remember({ failingFiles: failure.files, failingTests: failure.tests, at: nowIso(cycle), culprit: culprit?.key ?? null, revert: null, reason: result.reason.slice(0, 2000) });
    recordAction(cycle, actionKey, culprit?.key ?? null, 'failed', `Main fails ${named} on ${failure.tip.slice(0, 12)} and no revert answers it: ${result.reason}; the hold stays for its repair`, attempts);
    return;
  }
  if (!culprit) return;
  let reworked = false, failed: string | null = null;
  try { reworked = await reworkBaseCulprit(cycle, culprit.key, result.revertSha, failure); }
  catch (error) { failed = errorText(error); }
  remember({ failingFiles: failure.files, failingTests: failure.tests, at: nowIso(cycle), culprit: culprit.key, revert: { mergeSha: culprit.mergeSha, revertSha: result.revertSha, reworked }, reason: null });
  cycle.state.mergeWriter.lastMergeAt = nowIso(cycle);
  recordAction(cycle, actionKey, culprit.key, 'done', `Reverted ${culprit.key}'s merge ${culprit.mergeSha.slice(0, 12)} from ${reads.baseBranch} as ${result.revertSha.slice(0, 12)} after ${named} failed on ${failure.tip.slice(0, 12)}${reworked ? `; ${culprit.key} went back to rework with that passing` : `; ${culprit.key} goes back to rework next cycle${failed ? ` (${failed.slice(0, 300)})` : ''}`}`, attempts);
}

/** GY-4779: sends back to rework every culprit whose landed revert still owes it, once the control plane answers. */
async function reworkOwedCulprits(cycle: ServeRevertCycle): Promise<boolean> {
  const owed = (cycle.state.mergeWriter.baseRevert?.answered ?? []).filter(entry => entry.revert && !entry.revert.reworked && entry.culprit);
  if (!owed.length || !cycle.effects.rework) return false;
  let changed = false;
  await drainRetryQueue(cycle, owed,
    done => ({ key: `base-revert:${done.revert!.revertSha.slice(0, 12)}`, work: done.culprit!, attempts: (cycle.state.actions[`base-revert:${done.revert!.revertSha.slice(0, 12)}`]?.attempts ?? 0) + 1 }),
    async (done, _kept, action) => {
      try {
        if (!await reworkBaseCulprit(cycle, done.culprit!, done.revert!.revertSha, { tip: done.failureTip, files: done.failingFiles, tests: done.failingTests })) return;
        done.revert!.reworked = true;
        action('done', `Sent ${done.culprit} back to rework after the revert of its merge ${done.revert!.mergeSha.slice(0, 12)}`);
      } catch (error) { action('failed', `Sending ${done.culprit} back to rework after the revert of its merge ${done.revert!.mergeSha.slice(0, 12)} failed and is retried: ${message(error)}`); }
      changed = true;
    });
  return changed;
}

// ---- The serve revert: one failing item comes back out (GY-2990) ----------------------------------

const serveRevertState = (state: DaemonState) => state.mergeWriter.serveRevert ??= { lastVerified: null, reverts: [], held: null, retry: null, answered: null };
type RevertReceipt = NonNullable<MergeWriterState['serveRevert']>['reverts'][number];
type ServeRevertRecord = Extract<MergeRecordEvent, { kind: 'serve-revert' }>;

/** GY-4068: queues an unrecorded batch-gate revert for `syncServeRevertLedger` to persist on the culprit's ledger. */
export function oweServeRevertRecord(state: DaemonState | undefined, owed: Omit<RevertReceipt, 'recorded'>): void {
  if (state) serveRevertState(state).reverts.push({ recorded: false, ...owed });
}

/** Records a `serve-revert` ledger event (reverted or refused), picking only schema fields with defaults for omitted ones. */
const recordServeRevert = (reads: MergeWriterReads, culprit: Work, event: Pick<ServeRevertRecord, 'serve' | 'mergeSha' | 'outcome' | 'at'> & Partial<Omit<ServeRevertRecord, 'kind'>>) =>
  reads.record(culprit, {
    kind: 'serve-revert', serve: event.serve, mergeSha: event.mergeSha, outcome: event.outcome, at: event.at,
    revertSha: event.outcome === 'reverted' ? (event.revertSha ?? null) : null, reason: event.reason ?? null, reland: event.reland ?? null,
    failingCase: event.failingCase ?? '', failingStep: event.failingStep ?? null, failingReason: event.failingReason ?? null,
  });

/** Flushes cursor-only serve-revert receipts to the ledger and hydrates the cursor cache from snapshot ledgers. */
async function syncServeRevertLedger(state: DaemonState, snapshot: Cycle['snapshot'], reads: MergeWriterReads) {
  const revertCache = serveRevertState(state);
  for (const done of revertCache.reverts.filter(entry => !entry.recorded)) {
    const culprit = snapshot.work.find(item => item.key === done.culprit);
    if (!culprit) continue;
    const recorded = culprit.mergeLedger?.serveReverts?.find(entry => entry.serve === done.serve && entry.mergeSha === done.mergeSha && entry.outcome === 'reverted');
    if (!recorded || (done.reland && !recorded.reland)) await recordServeRevert(reads, culprit, { ...done, outcome: 'reverted' });
    done.recorded = true;
  }
  const held = revertCache.held;
  if (held && !held.recorded) {
    const culprit = snapshot.work.find(item => item.key === held.culprit);
    const mergeSha = culprit?.delivery?.mergeSha ?? culprit?.mergeLedger?.mergeSha;
    if (culprit && mergeSha) {
      if (!culprit.mergeLedger?.serveReverts?.some(entry => entry.serve === held.serve && entry.outcome === 'refused')) {
        await recordServeRevert(reads, culprit, { serve: held.serve, mergeSha, at: held.at, outcome: 'refused', reason: held.reason });
      }
      held.recorded = true;
    }
  }
  const cachedReverts = new Map(revertCache.reverts.map(entry => [entry.mergeSha, entry]));
  for (const item of snapshot.work) for (const entry of item.mergeLedger?.serveReverts ?? []) {
    if (entry.outcome === 'reverted' && entry.revertSha) {
      const existing = cachedReverts.get(entry.mergeSha);
      if (!existing) revertCache.reverts.push({ recorded: true, serve: entry.serve, mergeSha: entry.mergeSha, revertSha: entry.revertSha, culprit: item.key, reland: entry.reland, failingCase: entry.failingCase, failingStep: entry.failingStep, failingReason: entry.failingReason, at: entry.at });
      else if (entry.reland) existing.reland = entry.reland;
    } else if (entry.outcome === 'refused') {
      revertCache.held = { recorded: true, serve: entry.serve, culprit: item.key, reason: entry.reason ?? '', at: entry.at };
    }
  }
}

async function holdServeRevert(cycle: ServeRevertCycle, reads: MergeWriterReads, culprit: Work, revert: Pick<RevertFlight, 'serve' | 'mergeSha' | 'failingCase' | 'failingStep' | 'failingReason'>, reason: string, actionKey: string, attempts?: number) {
  const revertState = serveRevertState(cycle.state), at = nowIso(cycle), bounded = reason.slice(0, 2000);
  await recordServeRevert(reads, culprit, { ...revert, outcome: 'refused', reason: bounded, at });
  if (revertState.retry?.serve === revert.serve) revertState.retry = null;
  revertState.held = { recorded: true, serve: revert.serve, culprit: culprit.key, reason: bounded, at };
  cycle.performed.push(writerAction(cycle.state, actionKey, culprit.key, 'failed', `Held: ${reason}`, at, attempts));
}

async function settleServeRevertFlight(cycle: ServeRevertCycle, reads: MergeWriterReads, flight: { key: string; head: string; revert: RevertFlight | BaseRevertFlight }, settled: RevertSettled) {
  const revert = flight.revert, writer = cycle.state.mergeWriter, revertState = serveRevertState(cycle.state), short = (sha: string) => sha.slice(0, 12);
  // GY-4779: a base-failure revert answers its own cursor, not the serve's.
  if (isBaseRevert(revert)) return settleBaseRevert(cycle, reads, { key: flight.key, revert }, settled.ok ? { outcome: 'reverted', culprit: { key: revert.culprit, item: cycle.snapshot.work.find(item => item.key === revert.culprit) ?? null, mergeSha: revert.mergeSha, before: '', subject: '' }, revertSha: revert.revertSha }
    : settled.retry ? { outcome: 'retry', culprit: { key: revert.culprit, item: null, mergeSha: revert.mergeSha, before: '', subject: '' }, revertSha: revert.revertSha, reason: settled.reason }
    : { outcome: 'held', culprit: { key: revert.culprit, item: null, mergeSha: revert.mergeSha, before: '', subject: '' }, reason: settled.reason });
  const actionKey = mergeWriterActionKey(flight.key, flight.head);
  if (!settled.ok && settled.retry) {
    revertState.retry = { serve: revert.serve, culprit: flight.key, mergeSha: revert.mergeSha, baseTip: revert.baseTip, reason: settled.reason.slice(0, 2000), at: nowIso(cycle) };
    recordAction(cycle, actionKey, flight.key, 'failed', `The revert of ${flight.key}'s merge ${short(revert.mergeSha)} was not pushed: ${settled.reason}; it is tried again once the base tip moves or the hold elapses`);
    return;
  }
  const culprit = cycle.snapshot.work.find(item => item.key === flight.key);
  if (!culprit) throw new Error(`Missing revert culprit ${flight.key}`);
  if (!settled.ok) return holdServeRevert(cycle, reads, culprit, revert, settled.reason, actionKey);
  const receipt = { recorded: true, serve: revert.serve, culprit: flight.key, mergeSha: revert.mergeSha, revertSha: revert.revertSha, reland: null, failingCase: revert.failingCase, failingStep: revert.failingStep, failingReason: revert.failingReason, at: nowIso(cycle) };
  await recordServeRevert(reads, culprit, { ...receipt, outcome: 'reverted' });
  if (revertState.retry?.serve === revert.serve) revertState.retry = null;
  revertState.reverts = [...revertState.reverts.filter(entry => entry.mergeSha !== revert.mergeSha), receipt];
  if (revertState.held?.serve === revert.serve) revertState.held = null;
  writer.lastMergeAt = nowIso(cycle);
  recordAction(cycle, actionKey, flight.key, 'done', `Reverted ${flight.key}'s merge ${short(revert.mergeSha)} from ${reads.baseBranch} as ${short(revert.revertSha)} after served ${short(revert.serve)} failed the required case ${revert.failingCase}`);
}

async function reconcileServeRevert(cycle: ServeRevertCycle, reads: MergeWriterReads): Promise<boolean> {
  const writer = cycle.state.mergeWriter, inFlight = writer.inFlight;
  if (!inFlight?.revert || flying(cycle.state)) return false;
  let pushed: boolean;
  try { await reads.fetch(); pushed = await reads.holds(inFlight.revert.revertSha); } catch { return false; }
  if (pushed) await settleServeRevertFlight(cycle, reads, { key: inFlight.key, head: inFlight.head, revert: inFlight.revert }, { ok: true });
  writer.inFlight = null;
  return true;
}

/** Files every re-land a pushed revert still owes, adopting `Re-land GY-N` and keying by `mergeSha`. */
async function fileOwedRelands(cycle: ServeRevertCycle, reads: MergeWriterReads): Promise<boolean> {
  const owed = (cycle.state.mergeWriter.serveRevert?.reverts ?? []).filter(done => !done.reland);
  if (!owed.length) return false;
  let changed = false;
  await drainRetryQueue(
    cycle,
    owed,
    done => { const key = `serve-revert:${done.serve}`; return { key, work: done.culprit, attempts: (cycle.state.actions[key]?.attempts ?? 0) + 1 }; },
    async (done, _kept, action) => {
      const culprit = cycle.snapshot.work.find(entry => entry.key === done.culprit);
      if (!culprit) return;
      try {
        const expected = relandTitle(culprit);
        const adopted = cycle.snapshot.work.find(entry => entry.title === expected || entry.title.startsWith(`${expected}:`));
        const reland = adopted?.key ?? (await reads.createWork?.(relandItemFor(culprit, { ...done, baseBranch: reads.baseBranch }), `serve-reland:${done.mergeSha}`))?.key;
        if (!reland) return;
        await recordServeRevert(reads, culprit, { ...done, reland, outcome: 'reverted' });
        done.reland = reland;
        action('done', `Filed ${reland} for the revert of ${done.culprit}'s merge ${done.mergeSha.slice(0, 12)}`);
      } catch (error) {
        action('failed', `Filing the re-land for the revert of ${done.culprit}'s merge failed and is retried: ${message(error)}`);
      }
      changed = true;
    },
  );
  return changed;
}

/** One serve-revert attempt (GY-2990): a passing serve advances the baseline; a failing serve past it reverts its culprit beside the cycle. */
async function serveRevertAttempt(cycle: ServeRevertCycle, reads: MergeWriterReads): Promise<boolean> {
  const { state, snapshot } = cycle, writer = state.mergeWriter, revertState = serveRevertState(state);
  if (!reads.git || !reads.serveRecord || writer.inFlight?.revert) return false;
  let record: Awaited<ReturnType<NonNullable<MergeWriterReads['serveRecord']>>>;
  try { record = await reads.serveRecord(); } catch { return false; }
  if (!record?.commit || !fullServeSha(record.commit)) return false;
  const serve = record.commit.toLowerCase(), check = record.check;
  if (check?.verified) {
    if (revertState.lastVerified === serve && !revertState.held) return false;
    revertState.lastVerified = serve; revertState.held = null;
    return true;
  }
  if (!check || check.verified || !check.case || !revertState.lastVerified || serve === revertState.lastVerified) return false;
  const failing = { serve, failingCase: check.case.slice(0, 500), failingStep: check.step?.slice(0, 2000) ?? null, failingReason: check.reason?.slice(0, 2000) ?? null };
  if (revertState.reverts.some(entry => entry.serve === serve) || revertState.held?.serve === serve
    || snapshot.work.some(item => item.mergeLedger?.serveReverts?.some(entry => entry.serve === serve && entry.outcome === 'refused'))) return false;
  if (flying(state)) { revertWaiting.add(state); return false; }
  if (state.diskHeadroom || cpuPressureHeld(state) || reads.drain?.()) return false;
  if (revertState.answered?.serve === serve && revertState.answered.lastVerified === revertState.lastVerified) return false;
  let baseTip: string;
  try { baseTip = (await reads.fetch()).toLowerCase(); } catch { return false; }
  if (revertState.retry?.serve === serve) {
    if (baseTip === revertState.retry.baseTip && cycle.now() - Date.parse(revertState.retry.at) < baseFailureHoldMs) return false;
    revertState.retry = null;
  }
  let onStep: ((step: string) => void) | undefined;
  const timed = timedMergePorts(reads, writer, () => cycle.effects.persist(state));
  try {
    const result = await runServeRevert({
      git: reads.git,
      trial: (sha, files, item) => timed.trial(sha, files, item, baseTip, onStep, undefined, [{ key: item.key, head: sha }], Math.max(1, busyTrialSlots(state))),
      push: timed.push, file: async () => null,
    }, {
      ...failing, lastVerified: revertState.lastVerified, baseTip, baseBranch: reads.baseBranch,
      work: snapshot.work, alreadyReverted: revertState.reverts.map(entry => entry.mergeSha),
      schedule: async ({ culprit, mergeSha, revertSha }, run) => {
        const key = culprit.key, id = culprit.id, startedAt = nowIso(cycle), context: RevertFlight = { ...failing, mergeSha, revertSha, baseTip };
        const entry: Flight = { key, id, head: revertSha, startedAt, settled: null, revert: context };
        writer.inFlight = { key, id, head: revertSha, startedAt, attempt: randomUUID(), step: 'revert trial', stepStartedAt: startedAt, revert: context };
        try { await cycle.effects.persist(state); } catch (error) { writer.inFlight = null; throw error; }
        flightsOf(state).add(entry);
        onStep = step => {
          if (writer.inFlight?.head !== revertSha) return;
          if (step !== writer.inFlight.step) writer.inFlight = { ...writer.inFlight, step, stepStartedAt: nowIso(cycle) };
          void cycle.effects.persist(state).catch(() => {});
        };
        entry.done = run().then(decided => {
          if (decided.outcome === 'reverted') entry.settled = { revert: { ok: true } };
          else if (decided.outcome === 'held' || decided.outcome === 'retry')
            entry.settled = { revert: { ok: false, reason: decided.reason, retry: decided.outcome === 'retry' } };
        }).catch(error => { entry.settled = { error }; });
      },
    });
    if (result.outcome === 'already-reverted') { revertState.answered = { serve, lastVerified: revertState.lastVerified }; return true; }
    if (result.outcome === 'held') { await holdServeRevert(cycle, reads, result.culprit, { ...failing, mergeSha: result.mergeSha }, result.reason, mergeWriterActionKey(result.culprit.key, result.mergeSha), 1); return true; }
    return result.outcome === 'scheduled';
  } catch { return false; }
}

const fullServeSha = (sha: string) => /^[0-9a-f]{40}$/i.test(sha);

const awaitedRuns = new WeakMap<DaemonState, Map<string, (finished: { run: MergeTrialRun } | { error: Error }) => void>>();
function awaitRun(state: DaemonState, handle: TrialRunHandle, ...watch: Parameters<TrialRunHandle['trial']>): Promise<MergeTrialRun> {
  const runs = awaitedRuns.get(state) ?? new Map();
  awaitedRuns.set(state, runs);
  const signal = watch[2], onAbort = signal ? () => handle.cancel(cancelReason(signal.reason)) : undefined;
  if (signal && onAbort) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  let collect!: (finished: { run: MergeTrialRun } | { error: Error }) => void;
  const collected = new Promise<MergeTrialRun>((resolve, reject) => { collect = finished => { handle.detach(); if ('run' in finished) resolve(finished.run); else reject(finished.error); }; });
  runs.set(handle.directory, collect);
  return Promise.race([handle.trial(...watch), collected]).finally(() => {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    runs.delete(handle.directory);
  });
}

/** GY-3159: trial port for merge flights, adopting detached runs across restarts or launching new ones. */
function mergeFlightTrials(reads: MergeWriterReads, state: DaemonState, persist: () => Promise<void>, adopted?: Map<string, TrialRunHandle>, log?: (line: string) => void): MergePorts {
  const launch = reads.launchTrialRun, onLog = log ? (line: string) => log(`[mainworks-master] ${line}`) : undefined;
  return { ...reads, adoptedTrial: key => adopted?.has(key) ?? false, trial: (mergeSha, files, item, baseTip, onStep, onTiming, heads, share, signal, timeoutMs) => {
    const handle = adopted?.get(item.key);
    const onAbort = handle && signal ? () => handle.cancel(cancelReason(signal.reason)) : undefined;
    if (handle && signal && onAbort) {
      if (signal.aborted) { onAbort(); return Promise.reject(signal.reason); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    return heavyTrial(item.key, onStep, signal, async trialHost => {
      share = Math.max(1, flightSlots(state) + batchGateBusySlots(state));
      timeoutMs ??= trialShareAllowance(reads.parallel).timeoutMs;
      if (handle) {
        if (handle.mergeSha === mergeSha) return awaitRun(state, handle, onStep, onTiming, signal, onLog);
        handle.cancel(`the base tip moved under ${item.key}'s landing, so the adopted trial of ${handle.mergeSha.slice(0, 12)} no longer names its merge commit`);
      }
      const entry = state.mergeWriter.inFlights?.find(candidate => candidate.key === item.key), host = trialHost ? machineName(trialHost) : 'this machine';
      if (!launch) { if (entry) { entry.host = host; void persist().catch(() => {}); } return reads.trial(mergeSha, files, item, baseTip, onStep, onTiming, heads, share, signal, timeoutMs); }
      await reads.ensureTrialImage?.();
      signal?.throwIfAborted();
      const launched = launch({ key: item.key, head: heads?.[0]?.head ?? mergeSha, mergeSha, baseTip: baseTip?.toLowerCase() ?? null, changedFiles: [...files], cores: null,
        ...trialItemInputs(item, trialHost, files), ...trialShareAllowance(share, timeoutMs, reads.cores), ...(share === 1 && reads.cores ? { cores: reads.cores } : {}) });
      if (entry) { entry.host = host; entry.run = { directory: launched.directory, mergeSha }; await persist().catch(() => {}); }
      return awaitRun(state, launched, onStep, onTiming, signal, onLog);
    }).finally(() => { if (signal && onAbort) signal.removeEventListener('abort', onAbort); });
  } };
}

/** GY-3120, GY-3159: starts one merge flight beside the cycle for `heads`, persisting in-flight entries first. `replaced` names the heads whose stalled trials this cycle cancelled and settled; the snapshot still shows their closed intent open. */
async function startMergeFlight(cycle: ServeRevertCycle & Partial<Pick<Cycle, 'log'>>, reads: MergeWriterReads, heads: readonly Work[], options: { adopted?: Map<string, TrialRunHandle>; replaced?: ReadonlySet<string> } = {}) {
  const { state, effects } = cycle, writer = state.mergeWriter, live = flightsOf(state);
  const running = new Set([...live].flatMap(flight => flight.keys ?? [flight.key]));
  const runningHeads = new Set([...live].map(flight => flight.head).concat((writer.inFlights ?? []).filter(position => running.has(position.key)).map(position => position.head)));
  heads = heads.filter(work => !running.has(work.key) && !runningHeads.has(work.candidate!.sha.toLowerCase())
    && (options.adopted?.has(work.key) || options.replaced?.has(work.key) || (work.mergeLedger?.state !== 'intent' && !(writer.unconfirmed ?? []).some(entry => entry.key === work.key && entry.event.kind === 'intent'))));
  if (!heads.length) return;
  const at = () => nowIso(cycle), first = heads[0]!;
  const carried = new Map((writer.inFlights ?? []).filter(entry => options.adopted?.has(entry.key)).map(entry => [entry.key, entry]));
  const previous = carried.get(first.key);
  const attempt = previous?.attempt ?? (previous ? writer.inFlight?.attempt : undefined) ?? randomUUID();
  const entry: Flight = { key: first.key, id: first.id, head: first.candidate!.sha.toLowerCase(), startedAt: previous?.startedAt ?? at(), settled: null, trials: new Set(), keys: heads.map(work => work.key), attempt, slots: mergeBatches(heads).length, ...(options.adopted ? { adopted: options.adopted } : {}) };
  const before = { inFlight: writer.inFlight, inFlights: writer.inFlights };
  writer.inFlights = [...(writer.inFlights ?? []).filter(position => running.has(position.key) || (options.adopted && !heads.some(work => work.key === position.key))),
    ...heads.map(work => { const head = work.candidate!.sha.toLowerCase(); return carried.get(work.key) ?? { key: work.key, id: work.id, head, attempt, startedAt: entry.startedAt, step: 'queue wait', stepStartedAt: entry.startedAt }; })];
  live.add(entry);
  nameFlight(state);
  try { await effects.persist(state); } catch (error) {
    live.delete(entry); writer.inFlight = before.inFlight;
    if (before.inFlights) writer.inFlights = before.inFlights; else delete writer.inFlights;
    throw error;
  }
  const recorder = attemptRecorder(writer, reads.record, previous ? randomUUID() : attempt, at);
  const onStep = (index: number, step: string, report?: TrialStepReport) => {
    const reporting = heads[index]!, place = writer.inFlights?.findIndex(candidate => candidate.key === reporting.key) ?? -1, position = writer.inFlights?.[place];
    if (!live.has(entry) || !position) return;
    const startedAt = step === position.step && position.stepStartedAt ? position.stepStartedAt : at();
    if (step !== position.step || startedAt !== position.stepStartedAt) {
      writer.inFlights![place] = { ...position, step, stepStartedAt: startedAt };
      if (place === 0) nameFlight(state);
      void effects.persist(state).catch(() => {});
    }
    void recorder(reporting, { kind: 'trial-step', head: position.head, step, at: startedAt, ...(report?.output ? { output: report.output.slice(-4000) } : {}), ...(report?.tests ? { tests: report.tests } : {}) }).catch(() => {});
  };
  entry.done = mergeHeads(timedMergePorts({ ...cancellableTrials(mergeFlightTrials(reads, state, () => effects.persist(state), options.adopted, cycle.log), entry.trials!), machines: reads.machines ?? (() => state.hosts), record: recorder }, writer, () => effects.persist(state)), heads, onStep)
    .then(async results => {
      for (const result of results) {
        if ('outcome' in result && result.outcome.outcome === 'refused' && result.outcome.cause === 'conflict') {
          if (await reworkConflictRefusal(cycle, reads, result.work, result.work.candidate?.sha.toLowerCase() ?? entry.head, result.outcome.reason)) {
            (entry.reworked ??= new Set()).add(result.work.key);
          }
        }
      }
      entry.settled = { results };
    }, error => { entry.settled = { error }; });
}

/** GY-3159: adopts detached trial runs left by a restart before open intents can be settled as refused. */
async function adoptRestartedTrials(cycle: ServeRevertCycle, reads: MergeWriterReads, ledger: Readonly<Record<string, MergeLedgerState>>, held?: (key: string) => boolean): Promise<boolean> {
  const { state, snapshot } = cycle, writer = state.mergeWriter, adopt = reads.adoptTrialRun;
  if (!adopt || flying(state) || writer.inFlight?.revert) return false;
  const adopted: { work: Work; handle: TrialRunHandle }[] = [];
  for (const entry of writer.inFlights ?? (writer.inFlight ? [writer.inFlight] : [])) {
    if (held?.(entry.key)) continue;
    const ledgerState = ledger[entry.key];
    if (!entry.run || !ledgerState || ledgerState.state !== 'intent' || ledgerState.head?.toLowerCase() !== entry.head || ledgerState.mergeSha !== entry.run.mergeSha) continue;
    if (carriedHeadStale(snapshot.work, entry.key, entry.head)) continue;
    const handle = await adopt({ key: entry.key, head: entry.head, mergeSha: entry.run.mergeSha, directory: entry.run.directory });
    if (handle) adopted.push({ work: snapshot.work.find(work => work.key === entry.key)!, handle });
  }
  if (!adopted.length) return false;
  recordAction(cycle, 'merge-writer-trial-adoption', null, 'done', `Adopted the merge trial(s) of ${adopted.map(({ work }) => work.key).join(', ')} the last loop left running: each keeps its own verdict — merged, or refused for its own failure — and never settles as refused merely because the loop restarted`, 1);
  for (const { work, handle } of adopted) await startMergeFlight(cycle, reads, [work], { adopted: new Map([[work.key, handle]]) });
  return true;
}

/** GY-4070: GitHub's remaining limit, asked at most once a minute; no answer keeps the last reading. */
async function refreshGithubRateLimit(cycle: Pick<Cycle, 'state' | 'now'>, reads: Pick<MergeWriterReads, 'githubRateLimit'>) {
  const calls = cycle.state.github, now = cycle.now();
  if (!reads.githubRateLimit || (calls.limitAskedAt && Date.parse(calls.limitAskedAt) + 60_000 > now)) return;
  calls.limitAskedAt = new Date(now).toISOString();
  const reading = await reads.githubRateLimit().catch(() => null);
  if (reading) calls.rateLimit = reading;
}

/** Reports a trial-host fault where it is owned (GY-3249, GY-3275, GY-3316, GY-3328, GY-3339). */
async function reportHostFault(cycle: Cycle, error: unknown) {
  const missingImage = trialImageMissingFault(error), network = trialNetworkPoolFault(error), host = trialHostFaultHost(error);
  if (missingImage) writerAction(cycle.state, trialImageKey, null, 'failed', missingImage, nowIso(cycle), undefined, 'attention');
  else if (trialRepositoryImageFault(error)) await reportTrialImageFault(cycle);
  else if (network !== null) await reportTrialNetworkFault(cycle, network);
  else if (trialSandboxFault(error)) await reportTrialSandboxFault(cycle);
  else if (host) await reportTrialHostFault(cycle, host);
}

/** Settles every finished flight (serve-revert or merge heads) and removes them from `live` and `inFlights`. */
async function settleFlights(cycle: Cycle, reads: MergeWriterReads, live: Set<Flight>): Promise<{ changed: boolean; settledNow: Set<string> }> {
  const { state } = cycle, writer = state.mergeWriter, settled = [...live].filter(flight => flight.settled), settledNow = new Set<string>();
  if (!settled.length) return { changed: false, settledNow };
  for (const flight of settled) {
    const settledAs = flight.settled!;
    if ('baseRevert' in settledAs) { await settleBaseRevert(cycle, reads, flight, settledAs.baseRevert); continue; }
    if (flight.revert) {
      const revert: RevertSettled = 'revert' in settledAs ? settledAs.revert
        : { ok: false, reason: `the revert trial failed before it was recorded: ${message('error' in settledAs ? settledAs.error : 'no verdict')}`, retry: true };
      await settleServeRevertFlight(cycle, reads, { key: flight.key, head: flight.head, revert: flight.revert }, revert);
      continue;
    }
    const results: HeadResult[] = 'error' in settledAs ? [{ work: { key: flight.key, id: flight.id } as Work, error: settledAs.error }] : (settledAs as { results: HeadResult[] }).results;
    for (const result of results) {
      const { key: itemKey, id } = result.work, head = result.work.candidate?.sha.toLowerCase() ?? flight.head;
      const key = mergeWriterActionKey(itemKey, head), attempts = (state.actions[key]?.attempts ?? 0) + 1;
      const action = (actionState: 'done' | 'failed', detail: string) => recordAction(cycle, key, itemKey, actionState, detail, attempts);
      if ('error' in result) {
        const error = result.error;
        if (error instanceof TrialTimeoutError) {
          const counted = countTrialTimeout(writer, { key: itemKey, id, head }, nowIso(cycle), timeoutFiles(error), writer.queue.some(entry => entry.key !== itemKey));
          action('failed', counted.reason
            ? `Merge of ${itemKey} head ${head} timed out its trial ${counted.count} times while other heads passed or waited (${error.message}); the head is refused once this cycle has settled the intent its trial left open, and returns to a worker`
            : `Merge of ${itemKey} head ${head} timed out in its trial (${error.message}); a timeout measures the host, not the merge, so the head stays queued in its place and is tried again`);
        } else if (trialHeatFault(error)) {
          const heatKey = `trial-heat:${itemKey}:${head}`, heated = (state.actions[heatKey]?.attempts ?? 0) + 1;
          action('failed', `Merge of ${itemKey} head ${head}: trial slowed by heat, retried; no rework (${message(error)})`);
          recordAction(cycle, heatKey, itemKey, heated < 3 ? 'done' : 'failed',
            heated < 3 ? `${itemKey}: trial slowed by heat, retried` : `${itemKey}: three merge trials failed while the CPU was too hot; cool the host, then unblock ${itemKey}.`,
            heated, heated < 3 ? 'merge' : 'attention');
        } else if (trialOverloadFault(error)) {
          action('failed', `Merge of ${itemKey} head ${head} stopped on ${message(error)}; no rework; the same head retries until three overloaded trials raise a blocker to the master`);
          const attentionKey = `trial-overload:${itemKey}:${head}`;
          if (!state.actions[attentionKey]) recordAction(cycle, attentionKey, itemKey, 'failed', `${itemKey}: ${message(error)}; the same head is queued again. After three overloaded trials the master must resolve the host.`, 1, 'attention');
        } else if (message(error).startsWith(trialHostFaultPrefix)) {
          action('failed', `Merge of ${itemKey} head ${head} stopped on a trial-host fault (${message(error)}); the head is not refused to rework and stays queued`);
          await reportHostFault(cycle, error);
        } else if (error instanceof TrialCancelledError) {
          action('failed', `Merge of ${itemKey} head ${head} stopped: its trial was cancelled because ${error.reason}; the head is not refused to rework and, while it is still queued, is trialled again on the current base`);
        } else {
          if (mergeRecordStatus(error) === 409 && !keyReusedRefusal(error)) keepRefusal(writer, { key: itemKey, id, head, reason: errorText(error), cause: 'stale' }, nowIso(cycle), false);
          action('failed', keyReusedRefusal(error)
            ? `Merge of ${itemKey} head ${head} was refused a record key reused with different input; that key is never sent again: the item's merge ledger is adopted and the head is tried again under a new attempt id`
            : `Merge of ${itemKey} head ${head} failed before it was recorded, so the head stays queued and is tried again: ${errorText(error)}`);
        }
        continue;
      }
      const { outcome } = result;
      settledNow.add(itemKey);
      delete state.actions[trialStallKey(itemKey, head)];
      if (state.actions[trialImageKey]?.state === 'failed') delete state.actions[trialImageKey];
      if (outcome.outcome === 'merged' || outcome.outcome === 'reconciled') {
        writer.lastMergeAt = nowIso(cycle);
        if (outcome.outcome === 'merged' && outcome.untrialled) writer.untrialledLandings = (writer.untrialledLandings ?? 0) + 1;
        for (const counted of writer.timeouts ?? []) if (counted.key !== itemKey) counted.othersPassed = true;
        action('done', outcome.outcome === 'merged'
          ? `Merged ${itemKey} head ${head} as ${outcome.mergeSha} onto ${outcome.baseTip} with ${outcome.pushes} push(es); ${reads.baseBranch} observed at ${outcome.observedTip} and the item delivered`
          : `Reconciled ${itemKey} head ${head}: ${reads.baseBranch} already held ${outcome.mergeSha} (observed at ${outcome.observedTip}), so it was delivered without a second push`);
      } else {
        keepRefusal(writer, { key: itemKey, id, head, reason: outcome.reason, cause: outcome.cause }, nowIso(cycle), outcome.outcome === 'refused' && !flight.reworked?.has(itemKey));
        action('failed', outcome.outcome === 'requeued' && outcome.cause === 'ahead-of-review'
          ? `Merge of ${itemKey} head ${head} settled ahead of review: ${outcome.reason}; the trial's result is kept and the head lands once the same head is approved`
          : outcome.outcome === 'requeued' ? `Merge of ${itemKey} head ${head} refused: ${outcome.reason} (${outcome.pushes} leased pushes rejected); the head stays queued`
          : `Merge of ${itemKey} head ${head} refused: ${outcome.reason}; the refusal is recorded on the ledger and the rework it grounds is requested`);
      }
    }
  }
  for (const flight of settled) live.delete(flight);
  const done = new Set(settled.flatMap(flight => flight.revert ? [] : flight.keys ?? [flight.key]));
  if (writer.inFlights) writer.inFlights = writer.inFlights.filter(position => !done.has(position.key));
  nameFlight(state);
  return { changed: true, settledNow };
}

/** GY-3148, GY-3159: drops in-flight entries whose head was replaced or no longer awaits a merge, stopping their detached runs. */
function pruneStaleInFlights(cycle: RetryCycle, reads: MergeWriterReads): boolean {
  const { state, snapshot, now } = cycle, writer = state.mergeWriter;
  if (writer.inFlight?.revert || (!writer.inFlight && !writer.inFlights?.length)) return false;
  const ledger = snapshotLedger(snapshot.work);
  const staleWhy = (entry: { key: string; head: string }) => {
    const replaced = carriedHeadStale(snapshot.work, entry.key, entry.head);
    if (replaced) return replaced;
    const item = snapshot.work.find(work => work.key === entry.key);
    return item && awaitsMerge(item, ledger, now()) ? null : `${entry.key} no longer awaits a merge`;
  };
  const judged = (writer.inFlights ?? [writer.inFlight!]).map(entry => [entry, staleWhy(entry)] as const);
  const dropped = judged.filter(([, why]) => !!why), kept = judged.filter(([, why]) => !why);
  if (!dropped.length || (!kept.length && flying(state))) return false;
  for (const [entry] of dropped) if (entry.run) reads.stopTrialRun?.({ directory: entry.run.directory });
  recordAction(cycle, 'merge-writer-inflight-adopted', null, 'done', `Dropped the in-flight trial ${dropped.length > 1 ? 'entries' : 'entry'} of ${dropped.map(([entry, why]) => `${entry.key} head ${entry.head.slice(0, 12)}: ${why}`).join('; ')}`, 1);
  if (kept.length) writer.inFlights = writer.inFlights!.filter(entry => !dropped.some(([gone]) => gone === entry));
  else delete writer.inFlights;
  nameFlight(state);
  return true;
}

const orphanKillGraceMs = 10_000;
interface TrackedOrphan { pid: number; pgid: number | null; identity: string | null; label: string; termedAt: number; killed: boolean; timer?: NodeJS.Timeout }
const trackedOrphans = new WeakMap<DaemonState, Map<string, TrackedOrphan>>();

function signalProcessGroup(pid: number, pgid: number | null, identity: string | null, signal: NodeJS.Signals): void {
  if (!pid || pid === process.pid || !runAlive({ pid, identity })) return;
  const ownPgid = processGroupId(process.pid);
  if (pgid && pgid > 0 && pgid !== ownPgid) {
    try { process.kill(-pgid, signal); return; } catch { /* fall back to pid if group is gone */ }
  }
  try { process.kill(pid, signal); } catch { /* already gone */ }
}

async function reclaimAfterKill(directory: string, slot: number): Promise<boolean> {
  for (let attempt = 0; attempt < 10; attempt++) {
    if (await reclaimStaleSlot(directory, slot)) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return false;
}

/**
 * GY-4898: ends trial processes holding heavy-job slots that no in-flight trial of this running loop
 * owns — SIGTERM to the holder's process group, then SIGKILL 10 seconds later if still alive, freeing
 * the slot. Never signals holders owned by an in-flight trial, a deploy, the batch gate, or another project.
 */
async function reapOrphanTrialSlots(cycle: Cycle, live: ReadonlySet<Flight>): Promise<void> {
  const slotsDir = setting(slotsDirectoryVariable), project = cycle.config?.repository ?? setting(projectVariable);
  if (!slotsDir || !project) return;
  const ownedPids = new Set<number>([process.pid]), ownedPgids = new Set<number>(), inFlightKeysWithoutRun = new Set<string>();
  const ownPgid = processGroupId(process.pid);
  if (ownPgid) ownedPgids.add(ownPgid);
  const trackRunDirectory = (directory: string): boolean => {
    const meta = readRunMeta(directory);
    if (!meta?.pid || !runAlive(meta)) return false;
    ownedPids.add(meta.pid);
    ownedPgids.add(processGroupId(meta.pid) ?? meta.pid);
    return true;
  };
  for (const flight of live) {
    if (flight.settled) continue;
    for (const key of flight.keys ?? [flight.key]) {
      let hasRun = false;
      const inFlight = cycle.state.mergeWriter.inFlights?.find(entry => entry.key === key);
      if (inFlight?.run?.directory && trackRunDirectory(inFlight.run.directory)) hasRun = true;
      const adopted = flight.adopted?.get(key);
      if (adopted?.directory && trackRunDirectory(adopted.directory)) hasRun = true;
      if (!hasRun) inFlightKeysWithoutRun.add(key);
    }
  }
  let tracked = trackedOrphans.get(cycle.state);
  if (!tracked) trackedOrphans.set(cycle.state, tracked = new Map());
  const seen = new Set<string>(), now = cycle.now(), log = cycle.log ?? (() => {});
  for (const entry of heldSlots(slotsDir)) {
    const owner = entry.owner;
    if (!owner || entry.slot === gateSlot || owner.project !== project || owner.step === 'batch gate') continue;
    const match = /^test merge (\S+)(?: shard \d+)?$/.exec(owner.label);
    if (!match || match[1] === gateTrialKey) continue;
    const key = match[1]!;
    if (!Number.isInteger(owner.pid) || owner.pid <= 0 || ownedPids.has(owner.pid)) continue;
    const holderPgid = processGroupId(owner.pid);
    if ((holderPgid !== null && ownedPgids.has(holderPgid)) || inFlightKeysWithoutRun.has(key)) continue;
    if (await reclaimStaleSlot(slotsDir, entry.slot)) continue;
    const identity = processIdentity(owner.pid), trackKey = `${entry.slot}:${owner.pid}:${identity ?? ''}`;
    seen.add(trackKey);
    const existing = tracked.get(trackKey);
    if (!existing) {
      const record: TrackedOrphan = { pid: owner.pid, pgid: holderPgid, identity, label: owner.label, termedAt: now, killed: false };
      tracked.set(trackKey, record);
      log(`[mainworks-master] ending orphan trial slot-${entry.slot} (${owner.label}, pid ${owner.pid}): sending SIGTERM`);
      signalProcessGroup(owner.pid, holderPgid, identity, 'SIGTERM');
      record.timer = setTimeout(() => {
        if (record.killed || !runAlive({ pid: record.pid, identity: record.identity })) return;
        record.killed = true;
        log(`[mainworks-master] orphan trial slot-${entry.slot} (${record.label}, pid ${record.pid}) still alive after 10s: sending SIGKILL`);
        signalProcessGroup(record.pid, record.pgid, record.identity, 'SIGKILL');
        void reclaimAfterKill(slotsDir, entry.slot);
      }, orphanKillGraceMs);
      record.timer.unref();
    } else if (!existing.killed && now - existing.termedAt >= orphanKillGraceMs) {
      if (existing.timer) clearTimeout(existing.timer);
      existing.killed = true;
      log(`[mainworks-master] orphan trial slot-${entry.slot} (${owner.label}, pid ${owner.pid}) still alive after 10s: sending SIGKILL`);
      signalProcessGroup(owner.pid, existing.pgid, existing.identity, 'SIGKILL');
      await reclaimAfterKill(slotsDir, entry.slot);
    }
  }
  for (const [trackKey, record] of tracked) {
    if (!seen.has(trackKey)) {
      if (record.timer) clearTimeout(record.timer);
      tracked.delete(trackKey);
    }
  }
}

/** Cycle step 6b': settles finished flights, requests owed reworks, reconciles open intents, and launches due merge flights. */
export async function mergeWriterStep(cycle: Cycle) {
  const { state, effects, now, snapshot } = cycle;
  if (!effects.mergeWriter) return;
  const reads = sharedTurns(state, effects.mergeWriter), writer = state.mergeWriter, at = () => nowIso(cycle);
  noteGithubCycle(state.github);
  await refreshGithubRateLimit(cycle, reads);
  if (reads.itemPreviews) {
    const live = itemPreviews.get(state) ?? new Map<string, LivePreview>();
    itemPreviews.set(state, live);
    try { await itemPreviewStep(live, snapshot.work, reads.itemPreviews); } catch (error) { console.error(`The item preview step failed: ${errorText(error)}`); }
  }
  await syncServeRevertLedger(state, snapshot, reads);
  writer.refusals = snapshot.work.flatMap(item => item.mergeLedger?.state === 'refused' && item.mergeLedger.head && item.mergeLedger.refusal
    ? [{ key: item.key, head: item.mergeLedger.head, reason: item.mergeLedger.refusal.reason, ...(item.mergeLedger.refusal.cause ? { cause: item.mergeLedger.refusal.cause } : {}), at: item.updatedAt }] : []).slice(-mergeWriterKeptRefusals);
  writer.timeouts ??= [];
  let changed = false;
  const motionBoundMs = mergeWriterFlightBoundMs(cycle.config?.run ?? {});
  if (writer.motionBoundMs !== motionBoundMs) { writer.motionBoundMs = motionBoundMs; changed = true; }
  const live = flightsOf(state);
  const cancelled = new Set<string>();
  for (const flight of live) if (!flight.settled) {
    if (flight.adopted && !flight.trials?.size) {
      const staleFlight = (flight.keys ?? [flight.key]).map(key => carriedHeadStale(snapshot.work, key, flight.head)).find(Boolean);
      if (staleFlight) for (const handle of flight.adopted.values()) handle.cancel(staleFlight);
    }
    for (const running of flight.trials ?? []) {
      const stale = running.heads.map(({ key, head }) => carriedHeadStale(snapshot.work, key, head)).find(Boolean);
      if (stale && !running.controller.signal.aborted) {
        running.heads.forEach(({ key }) => cancelled.add(key));
        running.controller.abort(new TrialCancelledError(stale));
      }
    }
  }
  // Settle cancelled flights before counting occupied lanes for this cycle.
  await settleCancelledTrials(live);
  const replaced = await replaceStalledHostTrials(cycle, live);
  for (const key of cancelled) replaced.add(key);
  for (const [directory, collect] of awaitedRuns.get(state) ?? []) {
    const finished = await finishedTrialRun(directory);
    if (finished) collect(finished);
  }
  const { changed: settledAny, settledNow } = await settleFlights(cycle, reads, live);
  if (settledAny) changed = true;
  if (pruneStaleInFlights(cycle, reads)) changed = true;
  if (await requestPendingReworks(cycle, reads)) changed = true;
  if (await reconcileServeRevert(cycle, reads)) changed = true;
  if (await fileOwedRelands(cycle, reads)) changed = true;
  revertWaiting.delete(state);
  if (await serveRevertAttempt(cycle, reads)) changed = true;
  const unconfirmedBefore = new Set((writer.unconfirmed ?? []).map(entry => entry.key));
  if (await replayUnconfirmed(cycle, reads.record)) changed = true;
  const heldByUnconfirmed = (key: string) => unconfirmedBefore.has(key) || (writer.unconfirmed ?? []).some(entry => entry.key === key);
  if (!flying(state) && !writer.inFlight?.revert && reads.adoptTrialRun
    && await adoptRestartedTrials(cycle, reads, snapshotLedger(snapshot.work), heldByUnconfirmed)) changed = true;
  await reapOrphanTrialSlots(cycle, live);
  const localCap = trialSlotCount(reads.cores ?? availableParallelism(), reads.parallel ?? 1, await trialAffordableFiles(reads.memory));
  const remoteCap = remoteTrialSlots(heavyJobsDirectory());
  const fullCap = Math.min(localCap + remoteCap, standingLimit(cycle.config?.run.trialCap, now()) ?? Infinity);
  const hostNow = trialCapNow(state, localCap) + remoteCap, nowCap = Math.min(fullCap, hostNow);
  if (state.cpuPressure) state.cpuPressure.trialCap = { now: nowCap, full: fullCap };
  const parallel = Math.min(nowCap, Math.max(hostNow >= 2 ? Math.ceil(nowCap / 2) : 0, hostNow - batchGateBusySlots(state)));
  const gateRedBypass = !!gateRedRecord(reads) && trialCapNow(state, fullCap) >= 1 && snapshot.work.some(item => isHotfix(item) || isGateRepair(item));
  const admitSlots = gateRedBypass ? Math.max(parallel, 1) : parallel;
  const slotsDir = setting(slotsDirectoryVariable);
  const busy = new Set([...live].flatMap(flight => flight.keys ?? [flight.key])),
    busySlots = flightSlots(state) + (slotsDir ? activeBuilderTrialCount(slotsDir, setting(projectVariable)) : 0);
  const revertHolds = [...live].some(flight => flight.revert || flight.baseFailure) || revertWaiting.has(state) || !!writer.inFlight?.revert;
  const persistUnconfirmed = async (error: unknown) => { if (writer.unconfirmed?.length) await effects.persist(state); throw error; };
  if (!revertHolds) {
    const ledger = snapshotLedger(snapshot.work);
    for (const item of snapshot.work) {
      if (busy.has(item.key) || settledNow.has(item.key) || heldByUnconfirmed(item.key) || !awaitsMerge(item, ledger, now())) continue;
      if (gatePushHold(state)) { notePushHeld(state, item.key); continue; }
      const record = attemptRecorder(writer, reads.record, randomUUID(), at);
      try {
        const landed = await pushPassedTrial({ ...reads, record }, item);
        if (!landed) continue;
        if ('refused' in landed) {
          const { head, reason, cause } = landed.refused;
          const handled = cause === 'conflict' && await reworkConflictRefusal(cycle, reads, item, head, reason);
          keepRefusal(writer, { key: item.key, id: item.id, head, reason, cause }, at(), !handled);
          changed = true; settledNow.add(item.key);
          continue;
        }
        if (landed.untrialled) writer.untrialledLandings = (writer.untrialledLandings ?? 0) + 1;
      } catch (error) {
        if (mergeRecordStatus(error) !== 409) await persistUnconfirmed(error);
        const head = item.candidate!.sha.toLowerCase(), reason = errorText(error);
        keepRefusal(writer, { key: item.key, id: item.id, head, reason, cause: 'stale' }, at(), false);
        writer.queue = writer.queue.filter(entry => entry.key !== item.key);
        recordAction(cycle, mergeWriterActionKey(item.key, head), item.key, 'failed', `Merge of ${item.key} head ${head} was refused admission: ${reason}; dropped from this cycle so other items proceed`, 1);
        changed = true; settledNow.add(item.key);
        continue;
      }
      writer.lastMergeAt = at();
      writer.queue = writer.queue.filter(entry => entry.key !== item.key);
      recordAction(cycle, mergeWriterActionKey(item.key, item.candidate!.sha), item.key, 'done', `Merged ${item.key} on its completed trial`, 1);
      changed = true; settledNow.add(item.key);
    }
  }
  let fetchedTip: string | undefined;
  if (busySlots < admitSlots && !cpuPressureHeld(state) && !revertHolds) {
    const free = snapshot.work.filter(item => !busy.has(item.key) && !settledNow.has(item.key) && !heldByUnconfirmed(item.key));
    const ledger = snapshotLedger(free);
    const attempts = new Map<string, MergePorts['record']>();
    const record: MergePorts['record'] = (item, event) => { const recorder = attempts.get(item.id) ?? attemptRecorder(writer, reads.record, randomUUID(), at); attempts.set(item.id, recorder); return recorder(item, event); };
    const reconciled = await reconcileIntents({ ...reads, record }, free, ledger).catch(persistUnconfirmed);
    for (const entry of reconciled) {
      if (entry.outcome === 'reconciled') writer.lastMergeAt = at();
      if (entry.outcome === 'held') {
        const heldItem = free.find(item => item.key === entry.key);
        const heldHead = heldItem?.candidate?.sha.toLowerCase() ?? ledger[entry.key]?.head?.toLowerCase();
        if (heldItem && heldHead) keepRefusal(writer, { key: heldItem.key, id: heldItem.id, head: heldHead, reason: entry.reason, cause: 'stale' }, at(), false);
      }
      recordAction(cycle, `merge-writer-reconcile:${entry.key}:${entry.mergeSha}`, entry.key, entry.outcome === 'held' ? 'failed' : 'done', entry.outcome === 'held'
        ? `Recovery of ${entry.key} for ${entry.mergeSha} remains held: ${entry.reason}; original intent and trial retained, head excluded from fresh merges`
        : entry.outcome === 'reconciled' ? `Reconciled an open intent of ${entry.key}: ${reads.baseBranch} holds ${entry.mergeSha}, so it is recorded pushed and reconciled and the item delivered without a second push`
        : `Settled an open intent of ${entry.key} for ${entry.mergeSha}: it is refused and the current head queued again`, 1);
      changed = true;
    }
    for (const counted of writer.timeouts) {
      if (!counted.reason || heldByUnconfirmed(counted.key)) continue;
      const item = snapshot.work.find(entry => entry.id === counted.id);
      if (!item) { counted.reason = null; continue; }
      try { await record(item, { kind: 'refused', head: counted.head, reason: counted.reason, cause: 'trial-failed' }); }
      catch { continue; }
      keepRefusal(writer, { key: counted.key, id: counted.id, head: counted.head, reason: counted.reason, cause: 'trial-failed' }, at(), true);
      recordAction(cycle, mergeWriterActionKey(counted.key, counted.head), counted.key, 'failed', `Merge of ${counted.key} head ${counted.head} timed out its trial ${counted.count} times while other heads passed or waited: refused (${counted.reason}); the refusal is recorded on the ledger and the rework it grounds is requested`);
      counted.reason = null;
      changed = true;
    }
    // GY-4709: a head whose stalled trial this cycle cancelled starts its next trial in this same cycle; the snapshot still shows the intent just requeued.
    const requeued = new Set(reconciled.filter(entry => entry.outcome === 'requeued' && replaced.has(entry.key)).map(entry => entry.key));
    if (reconciled.every(entry => entry.outcome === 'held' || requeued.has(entry.key))) {
      // GY-4688: a held (admission-refused) item leaves the cycle, and its ledger entry with it, so the others proceed.
      const held = new Set(reconciled.filter(entry => entry.outcome === 'held').map(entry => entry.key));
      const closed = Object.fromEntries(Object.entries(ledger).filter(([key]) => !requeued.has(key) && !held.has(key)));
      const eligible = free.filter(item => !held.has(item.key));
      if (await requeueClearedBaseFailures(cycle, reads, record, eligible, closed)) changed = true;
      const queue = mergeQueue(eligible, closed, now()), ordered = queue.queue;
      const holding = await baseFailureHolds(reads, closed, queue.due, answeredBaseFailures(writer)), gateHolding = await gateFailureHolds(reads, queue.due);
      fetchedTip = holding.tip ?? gateHolding.tip;
      const summary = ordered.slice(0, mergeWriterKeptQueue).map(entry =>
        holding.held.has(entry.id) ? { ...entry, waiting: `a green ${reads.baseBranch}: ${holding.reason}`.slice(0, 500) }
          : gateHolding.held.has(entry.id) ? { ...entry, waiting: `the batch gate on ${reads.baseBranch}: ${gateHolding.reason}`.slice(0, 500) } : entry);
      if (JSON.stringify(summary) !== JSON.stringify(writer.queue)) { writer.queue = summary; changed = true; }
      const kept = writer.timeouts.filter(entry => busy.has(entry.key) || heldByUnconfirmed(entry.key) || ordered.some(queued => queued.key === entry.key && queued.head === entry.head));
      if (kept.length !== writer.timeouts.length) { writer.timeouts = kept; changed = true; }
      const replacements = writer.stallReplacements?.filter(entry => busy.has(entry.key) || heldByUnconfirmed(entry.key) || ordered.some(queued => queued.key === entry.key && queued.head === entry.head));
      if (replacements && replacements.length !== writer.stallReplacements!.length) { writer.stallReplacements = replacements; changed = true; }
      for (const work of queue.due.filter(entry => holding.held.has(entry.id))) {
        const head = work.candidate!.sha.toLowerCase(), prior = ledger[work.key];
        if (prior?.state === 'refused' && prior.head === head && prior.refusal?.reason === holding.reason) continue;
        try { await record(work, { kind: 'refused', head, reason: holding.reason, cause: 'host-fault' }); }
        catch (error) { if (mergeRecordStatus(error) !== 409) await persistUnconfirmed(error); continue; }
        recordAction(cycle, `merge-writer-base-hold:${work.key}:${head}`, work.key, 'done', `Held ${work.key} head ${head} without a trial: ${reads.baseBranch} fails and the trial slots go to its hotfixes and base repairs (${holding.reason.slice(0, 500)}); it waits for a green ${reads.baseBranch} and is trialled once ${reads.baseBranch} changes what fails`, 1);
        changed = true;
      }
      const runnable = ordered.filter(entry => !holding.held.has(entry.id) && !gateHolding.held.has(entry.id));
      const owed = queue.blockedBy ? null : snapshot.work.find(entry => entry.id === runnable[0]?.id) ?? null;
      const next = writer.reworks.length >= mergeWriterKeptReworks ? null : owed;
      const due = next?.candidate && !state.diskHeadroom && !reads.drain?.() && (reads.admit?.() ?? true) ? next : null;
      const freeSlots = Math.max(0, (gateHolding.red ? admitSlots : parallel) - busySlots);
      const heads = mergeBatches(runnable.map(entry => queue.due.find(work => work.id === entry.id)).filter((work): work is Work => !!work)).slice(0, freeSlots).flat();
      if (due?.candidate && heads.length) await startMergeFlight(cycle, reads, heads, { replaced: requeued });
    }
  }
  // GY-4779: after the queue, so a cycle first holds what the failure holds and trials what it exempts; the bisect then takes main as it stands.
  if (await baseRevertAttempt(cycle, reads, fetchedTip)) changed = true;
  if (await reworkOwedCulprits(cycle)) changed = true;
  const pushHold = gatePushHold(state) ?? undefined;
  if (JSON.stringify(pushHold) !== JSON.stringify(writer.pushHold)) { writer.pushHold = pushHold; changed = true; }
  if (changed) await effects.persist(state);
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const unconfirmedWriteLine = (entry: UnconfirmedRecord, now: number) =>
  `${entry.key}: unconfirmed merge write for ${formatAge(entry.sentAt, now)}: ${oneLine(entry.lastError)}`;
export const unconfirmedWriteAttention = (writer: MergeWriterState | null | undefined, now: number) =>
  (writer?.unconfirmed ?? []).map(entry => ({ subject: entry.key, text: unconfirmedWriteLine(entry, now), next: 'Wait for the next replay or check the control plane if it repeats' }));

export type MergeWriterSummary = {
  trials?: MergeWriterState['trials']; stepMedians?: Record<string, number>;
  queue: MergeWriterState['queue']; inFlight: (MergeWriterState['inFlight'] & { stepMs?: number; stalled?: boolean }) | null; lastMergeAt: string | null;
  untrialledLandings?: number;
  inFlights?: (NonNullable<MergeWriterState['inFlights']>[number] & { stepMs?: number; stalled?: boolean })[];
  refusals: MergeWriterState['refusals']; reworks: MergeWriterState['reworks'];
  progress?: MergeWriterState['progress']; motionBoundMs?: MergeWriterState['motionBoundMs'];
  serveRevert?: MergeWriterState['serveRevert']; unconfirmed?: string[]; pushHold?: MergeWriterState['pushHold'];
  /** GY-4779: the base failures this writer answered, and the failure it is bisecting now. */
  baseRevert?: MergeWriterState['baseRevert'];
};
export const mergeWriterSummary = (writer: MergeWriterState | null | undefined, now?: number): MergeWriterSummary => {
  if (!writer) return { queue: [], inFlight: null, lastMergeAt: null, refusals: [], reworks: [] };
  const timed = <T extends { startedAt: string; stepStartedAt?: string; step?: string }>(entry: T) => {
    const age = now === undefined ? null : stepAge(entry, now);
    return age === null ? entry : { ...entry, stepMs: age, stalled: age >= mergeStallMs };
  };
  const inFlight = writer.inFlight && timed(writer.inFlight);
  return { trials: writer.trials, stepMedians: trialStepMedians(writer.trials ?? []), queue: writer.queue, inFlight, ...(writer.inFlights ? { inFlights: writer.inFlights.map(timed) } : {}), lastMergeAt: writer.lastMergeAt, untrialledLandings: writer.untrialledLandings ?? 0, refusals: writer.refusals, reworks: writer.reworks, progress: writer.progress, motionBoundMs: writer.motionBoundMs, serveRevert: writer.serveRevert, ...(writer.baseRevert ? { baseRevert: writer.baseRevert } : {}), ...(writer.pushHold ? { pushHold: writer.pushHold } : {}), ...(writer.unconfirmed?.length ? { unconfirmed: writer.unconfirmed.map(entry => unconfirmedWriteLine(entry, now ?? Date.now())) } : {}) };
};
