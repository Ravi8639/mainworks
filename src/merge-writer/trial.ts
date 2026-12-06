import { trialCpuLines, trialCpuMonitor, trialOverloadFault, type TrialCpuReading } from './trial-cpu.js';
// Concern: the merge writer's trial merge — the exact merge commit of a head onto main, and its build and affected tests in a credential-free checkout.
import {existsSync, readFileSync} from 'node:fs';
import {lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {hostname} from 'node:os';
import {join} from 'node:path';
import {defaultChildRun, type ChildRun} from '../child-runner.js';
import {allocateSessionCheckout, defaultWorktreeRootMinFreeGb, removeSessionCheckout, type FilesystemProbe} from '../install/worktree-root.js';
import {pnpm, testArgv, type PackageManager} from '../package-manager.js';
import {type SecretScanInput, type SecretScanResult} from './secret-scan.js';
import { machineName } from '../model/machine-load.js';
import {reproductionCommit, type TrialE2eCase} from './e2e-trial.js';
import type { HostMemoryReading } from '../master/host-memory.js';
import { mergeGateSchema } from '../model-boundary/delivery-policy.js';
import type { GateCheck } from '../model/delivery-policy.js';
import {containerTrialE2e, trialContainerBoundary, trialImage} from './trial-container.js';
import {cachedPasses, recordPasses, testResultKeys, testResultKeysFromGit} from './trial-caches.js';
import { shellQuote } from '../shell-quote.js';
import { smokeProof } from '../model/proof.js';

import {hostTrialSteps, slotsDirectoryVariable, projectVariable, testMergeLabel, type HeldSlot} from '../master/verification-slots.js';
import {HostBusyError, HostDroppedError, isBrowserTestFile, isLoadTestFile, isOverloadedHost, overloadedHostReason, readShardHosts, recordHeatFallback, rereadHotHosts, shardSshSession, type ShardSshSession, runShardsOnHosts, realFreeCores, recordRemoteShardRun, remoteSelectionTimeoutMs, remoteShardSession, shardHosts, hostableTrialCase, trialE2eOnHosts, splitLocalOnlyTests, trialImageHasBrowser, underHeatLimit, underLoadLimit, readyHost, hostNotReadyReason, type HostReading, type PlacedHost} from './remote-shards.js';
import {TrialRepositoryImageError} from './repository-trial-image.js';
import {startCheckServices} from '../compose-preview.js';
import {gateTrialKey, trialFileTimeoutMs, trialShardLanes} from './trial-load.js';
import { maskSecrets } from '../redaction.js';
import { setting } from '../setting.js';
import { loopAuthorEnvironment } from '../check-in-author.js';
import {bindAttemptEnvironment, keptBaseBuild, lookupPoisoned, trialCheckoutRoot, trialCheckoutRoots, trialTemporaryRoots} from './trial-environment.js';
import { attemptContext, bindAttemptLog, checkoutDurations, durationRecords, failingFilesInLog, refreshDurations, failureTail, networkPoolFault, repositoryCheckFailure, runnerRecords, runningFiles, setTrialAttempts, slowestFile, trialLogTailLength, trialNoVerdict, TrialCleanupError, TrialEnvironmentError, TrialHostFaultError, TrialNetworkPoolError, TrialReadOnlyError, TrialRunnerError, TrialSandboxFaultError, TrialTimeoutError, errorMessage, type TrialEnded } from './trial-log.js';

export type TrialGit = (args: string[], env?: Record<string, string>) => Promise<string>;
export type TrialMergeResult = { mergeSha: string; tree: string } | { conflict: string[] };

/** GY-3872: the merge writer commits as Mainworks; history and branches made before keep 'graphyard-merge-writer', which no gate reads. */
export const trialAuthor = 'mainworks-merge-writer';
export const trialRef = (head: string) => `refs/graphyard/trial/${head}`;
/** A trial's test outcome as the merge record accepts it (src/server/merge-record.ts): at most 100 failed files of at most 300 characters, so a mass failure is still recorded instead of refused. */
export const recordedTests = (tests: { passed: number; failed: string[]; files: number }) => ({ ...tests, failed: tests.failed.slice(0, 100).map((file: any) => file.slice(0, 300)) });
const fullSha = /^[0-9a-f]{40}$/;

const exitOf = (error: unknown) => error as { status?: number | null; stdout?: unknown };

/**
 * Whether `ref`'s first-parent history holds `sha`, exactly and unbounded: the first-parent walk
 * from `ref` down to the first ancestor of `sha` (`git rev-list --first-parent REF ^SHA`) ends
 * right above `sha` when, and only when, `sha` is on that chain — then the oldest commit listed
 * has `sha` as its first parent, or nothing is listed because the tip is `sha` itself. A commit
 * merged in as a second parent, or unknown to the checkout, is not held. The executor reconciles
 * open intents with it (AC-5), and `trialMerge` reads a head's own chain with it.
 */
export async function firstParentHolds(git: (args: string[]) => Promise<string>, ref: string, sha: string): Promise<boolean> {
  const wanted = sha.toLowerCase();
  let listed: string[];
  try { listed = (await git(['rev-list', '--first-parent', ref, `^${wanted}`])).split('\n').map((line: any) => line.trim().toLowerCase()).filter(Boolean); }
  catch { return false; }
  if (!listed.length) return (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim().toLowerCase() === wanted;
  try { return (await git(['rev-parse', '--verify', '--quiet', `${listed[listed.length - 1]}^1`])).trim().toLowerCase() === wanted; }
  catch { return false; }
}

/** The subject of a head's merge commit: `Merge GY-N: <title>`, or `Merge GY-N` for an item whose title is not at hand. */
export const mergeSubject = (item: { key: string; title?: string | null }) => `Merge ${item.key}${item.title ? `: ${item.title}` : ''}`;

/**
 * The exact commit the trial tests and the push lands for `head` on `baseTip`, made without a
 * worktree. A head whose own first-parent chain already holds the base tip (the worker merged
 * nothing in, or merged origin/BASE in by fast-forward) is that commit itself: main fast-forwards
 * to it, so every commit the base's first-parent history held stays on it, and no merge commit
 * wraps a tree with no new change. Any other head gets the merge commit of head onto baseTip:
 * `git merge-tree --write-tree` computes the merged tree, `git commit-tree` (committed by
 * mainworks-merge-writer and authored by the owner (GY-3850), subject `input.subject`, dated by its parents so a repeat is identical) makes the commit with parents baseTip and head.
 * Either way the only ref written is `refs/graphyard/trial/<head>`. Nothing under `refs/heads/*`,
 * no remote and no checkout is touched. A conflicting merge gives the conflicted paths and writes
 * no commit. Retention: one ref per tried head, overwritten by that head's next trial and never
 * pruned here, so a recorded verdict's mergeSha keeps resolving, and nothing deletes them.
 * `ref: null` writes no ref: product review (GY-5068) builds the same commit without touching the trial's.
 */
export async function trialMerge(git: TrialGit, input: { head: string; baseTip: string; subject?: string; ref?: null }): Promise<TrialMergeResult> {
  const head = input.head.toLowerCase(), baseTip = input.baseTip.toLowerCase();
  const record = (sha: string) => input.ref === null ? Promise.resolve('') : git(['update-ref', trialRef(head), sha]);
  if (!fullSha.test(head) || !fullSha.test(baseTip)) throw new Error('A trial merge names the head and the base tip by their full 40-hex shas');
  if (await firstParentHolds(args => git(args), head, baseTip)) {
    const tree = (await git(['rev-parse', `${head}^{tree}`])).trim().toLowerCase();
    await record(head);
    return { mergeSha: head, tree };
  }
  let out: string;
  try { out = String(await git(['merge-tree', '--write-tree', '--name-only', '-z', baseTip, head])); }
  catch (error) {
    // Exit 1 is a conflicted merge: the tree id, then the conflicted paths, then the informational messages.
    if (exitOf(error).status !== 1 || typeof exitOf(error).stdout !== 'string') throw error;
    const [, ...rest] = String(exitOf(error).stdout).split('\0');
    const end = rest.indexOf('');
    return { conflict: [...new Set(rest.slice(0, end < 0 ? rest.length : end))].filter(Boolean) };
  }
  const tree = out.split('\0')[0]!.trim();
  if (!fullSha.test(tree)) throw new Error(`git merge-tree answered no tree for ${head} onto ${baseTip}`);
  const email = `${trialAuthor}@users.noreply.invalid`;
  // GY-3159: the dates are the later committer date of its two parents, not the clock, so merging
  // the same head onto the same tip again (the loop adopting a trial after a restart) makes the same commit.
  const date = `${Math.max(...(await git(['show', '-s', '--format=%ct', baseTip, head])).split(/\s+/).filter(Boolean).map(Number))} +0000`;
  // The environment names the author, so a caller's own GIT_AUTHOR_* never decides it. GY-3850: the
  // author is the owner's 'NAME (Mainworks)'; the committer stays the merge writer, which gates read.
  const mergeSha = (await git(['commit-tree', tree, '-p', baseTip, '-p', head, '-m', input.subject ?? `Merge ${head.slice(0, 12)}`],
    { ...loopAuthorEnvironment(), GIT_COMMITTER_NAME: trialAuthor, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })).trim().toLowerCase();
  await record(mergeSha);
  return { mergeSha, tree };
}

export interface TrialRun {
  build: 'pass' | 'fail'; tests: { passed: number; failed: string[]; files: number }; durationMs: number; logTail: string; runnerExit?: number | null; groups?: TrialGroup[];
  slowest?: { file: string; durationMs: number };
  phases?: TrialPhaseDurations;
  retried?: TrialNoVerdict[];
  failingCase?: string;
  timedOut?: boolean;
  e2e?: TrialE2eCase[];
  checks?: Record<string, 'pass' | 'fail'>;
  testCache?: { cached: number; ran: number }; host?: string; cpu?: string[];
}
export const trialPhases = ['install', 'build', 'selection', 'tests'] as const;
export type TrialPhase = typeof trialPhases[number];
export type TrialPhaseDurations = Record<TrialPhase, number>;
export type TrialNoVerdictOutcome = 'timeout' | 'cancelled' | 'host-failure';
export interface TrialNoVerdict { outcome: TrialNoVerdictOutcome; phase: TrialPhase; reason: string; phases: TrialPhaseDurations }
const trialRetries = 1;
interface TrialGroup { files: string[]; status: number | null; signal: string | null; failed: string[] }
export const trialTestGroupSize = 40;
export function groupTestFiles(files: readonly string[], size = trialTestGroupSize): string[][] {
  const bound = Math.max(1, Math.floor(size)), groups: string[][] = [];
  for (let at = 0; at < files.length; at += bound) groups.push(files.slice(at, at + bound));
  return groups;
}
export { trialShardLanes };
export function trialShardBreadth(cores: number, shards: number, affordableFiles: number | null = null): { lanes: number; breadth: number } {
  let lanes = Math.max(1, Math.min(trialShardLanes(cores), shards));
  let breadth = Math.max(1, Math.floor(cores / lanes));
  if (affordableFiles !== null && Number.isFinite(affordableFiles)) {
    const files = Math.max(1, Math.floor(affordableFiles));
    lanes = Math.min(lanes, files);
    breadth = Math.max(1, Math.min(breadth, Math.floor(files / lanes)));
  }
  return { lanes, breadth };
}
export async function trialAffordableFiles(read?: () => Promise<HostMemoryReading | null>): Promise<number | null> {
  const resources = await import('../master/host-memory.js'), { bytesPerSuiteFile } = await import('../master/verification-slots.js');
  const reading = await (read ?? resources.readHostMemory)();
  if (!reading) return null;
  return Math.floor((reading.availableBytes - resources.hostMemoryFloor(reading.totalBytes) - resources.memoryRecoveryMarginBytes) / bytesPerSuiteFile);
}
export async function declareTrialFiles(directory: string | undefined, key: string, files: number): Promise<() => Promise<void>> {
  if (!(files >= 1) || !directory || !existsSync(directory)) return async () => {};
  try {
    const { acquireVerificationSlot, declarationSlot } = await import('../master/verification-slots.js');
    const held = await acquireVerificationSlot({ directory, slots: 1000, firstSlot: declarationSlot, label: `merge trial ${key}`, files: Math.floor(files) });
    return async () => held.release();
  } catch { /* budget sharing only */ }
  return async () => {};
}
export function shardTestFiles(files: readonly string[], lanes: number, durations: Readonly<Record<string, number>> = {}, size = trialTestGroupSize): string[][] {
  const unique = [...new Set(files)], bound = Math.max(1, Math.floor(size));
  if (!unique.length) return [];
  const count = Math.min(unique.length, Math.max(Math.max(1, Math.floor(lanes)), Math.ceil(unique.length / bound)));
  const known = Object.values(durations).filter(value => Number.isFinite(value)).sort((a: any, b: any) => a - b);
  const fallback = known.length ? known[Math.floor(known.length / 2)]! : 1000, weight = (file: string) => Number.isFinite(durations[file]) ? durations[file]! : fallback;
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], durationMs: 0 }));
  for (const file of unique.sort((a: any, b: any) => weight(b) - weight(a) || a.localeCompare(b))) {
    const lightest = shards.filter((shard: any) => shard.files.length < bound).reduce((best, shard) => shard.durationMs < best.durationMs ? shard : best);
    lightest.files.push(file); lightest.durationMs += weight(file);
  }
  return shards.map((shard: any) => shard.files).filter((shard: any) => shard.length);
}

interface TrialCounts { passed: number; failed: number; files: number; slowest?: { file: string; durationMs: number } }
export interface TrialStepReport { output?: string; tests?: TrialCounts }
export const noTestCheckConfigured = 'no test check configured';
export type TrialCheckDeclaration = Pick<GateCheck, 'check' | 'command' | 'paths' | 'selection' | 'services'>;
export type RepositoryTrialCheck = { check: string; argv: string[]; paths?: string[]; selection?: GateCheck['selection']; services?: GateCheck['services'] };
const touchesPaths = (files: readonly string[], paths: readonly string[]) =>
  files.some((file: any) => paths.some(path => file === path || (path.endsWith('/') && file.startsWith(path))));
const checkCommandArgv = (command: string): string[] | null => {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  return parts.length ? parts : null;
};
export function declaredPreMerge(text: string): { preMerge: TrialCheckDeclaration[] | null } | { refusal: string } {
  let config: { delivery?: { mergeGate?: { preMerge?: unknown } } };
  try { config = JSON.parse(text); } catch (error) { return { refusal: `graphyard.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }; }
  const declared = config?.delivery?.mergeGate?.preMerge;
  if (declared === undefined || declared === null) return { preMerge: null };
  const parsed = mergeGateSchema.shape.preMerge.safeParse(declared);
  if (!parsed.success) return { refusal: `graphyard.json delivery.mergeGate.preMerge is invalid: ${parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}` };
  for (const entry of parsed.data) {
    if (!entry.selection) continue;
    if (!checkCommandArgv(entry.selection.command)) return { refusal: `graphyard.json check ${entry.check} declares an empty selection command` };
    try { new RegExp(entry.selection.pattern); } catch { return { refusal: `graphyard.json check ${entry.check} declares selection pattern ${JSON.stringify(entry.selection.pattern)}, which is no regular expression` }; }
  }
  return { preMerge: parsed.data };
}
export function repositoryTrialChecks(input: { preMerge?: readonly TrialCheckDeclaration[] | null; scripts?: Record<string, unknown> | null; manager?: { test: string[]; run: string[] } }): RepositoryTrialCheck[] {
  const fromPolicy = (input.preMerge ?? [])
    .filter((entry: any) => entry.command && !/^(?:build|compile)$/i.test(entry.check))
    .flatMap((entry: any) => {
      const argv = checkCommandArgv(entry.command!);
      return argv ? [{ check: entry.check, argv, ...(entry.paths ? { paths: entry.paths } : {}), ...(entry.selection ? { selection: entry.selection } : {}), ...(entry.services ? { services: entry.services } : {}) }] : [];
    });
  if (fromPolicy.length) return fromPolicy;
  const scripts = input.scripts ?? {}, fallback: RepositoryTrialCheck[] = [];
  const { test, run } = input.manager ?? { test: ['npm', 'test'], run: ['npm', 'run'] };
  if (typeof scripts.test === 'string') fallback.push({ check: 'test', argv: test });
  if (typeof scripts.typecheck === 'string') fallback.push({ check: 'typecheck', argv: [...run, 'typecheck'] });
  if (typeof scripts['test:browser'] === 'string') fallback.push({ check: 'test:browser', argv: [...run, 'test:browser'] });
  return fallback;
}
export function trialTestGateStatus(root: string): { configured: true; via: 'checks'; checks: string[] } | { configured: false; detail: typeof noTestCheckConfigured } {
  let preMerge: TrialCheckDeclaration[] | null = null, scripts: Record<string, unknown> | null = null;
  try { preMerge = (JSON.parse(readFileSync(join(root, 'graphyard.json'), 'utf8')) as { delivery?: { mergeGate?: { preMerge?: TrialCheckDeclaration[] } } }).delivery?.mergeGate?.preMerge ?? null; } catch { /* absent */ }
  try { scripts = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts ?? null; } catch { /* absent */ }
  const checks = repositoryTrialChecks({ preMerge, scripts });
  return checks.length ? { configured: true, via: 'checks', checks: checks.map((entry: any) => entry.check) } : { configured: false, detail: noTestCheckConfigured };
}
export interface TrialRunMetrics {
  shardsPerHost: Record<string, number>;
  hostTemperatures: Record<string, number | null>;
  fileDurations: { file: string; durationMs: number }[];
}
export interface RunTrialInput {
  ensureTrialImage?: () => Promise<void>;
  root: string;
  base: string;
  mergeSha: string;
  baseTip?: string;
  changedFiles: readonly string[];
  timeoutMs: number;
  selectorApproved?: boolean;
  caches?: boolean;
  key?: string;
  rerun?: boolean;
  boundOnly?: boolean | 'tests';
  run?: ChildRun;
  files?: readonly string[];
  selections?: Map<string, { selected: string[]; cached: Set<string> }>;
  selectFiles?: (files: string[], timeoutMs: number) => Promise<string[]>;
  environment?: NodeJS.ProcessEnv;
  now?: () => number;
  runDirectory?: string;
  remove?: typeof removeSessionCheckout;
  groupSize?: number;
  cores?: number;
  cpu?: () => TrialCpuReading | null;
  memory?: () => Promise<HostMemoryReading | null>;
  retries?: number;
  onAttempt?: (attempt: number) => void;
  onStep?: (step: string, report?: TrialStepReport) => void;
  onTiming?: (step: string, durationMs: number) => void;
  onLog?: (line: string) => void;
  signal?: AbortSignal;
  temporaryRoots?: readonly string[];
  checkoutRoots?: readonly string[];
  minFreeBytes?: number;
  probe?: FilesystemProbe;
  secretScan?: ((input: SecretScanInput) => Promise<SecretScanResult>) | false;
  e2eProofs?: readonly string[];
  checkProofs?: readonly string[];
  e2eFrom?: string;
  candidateProofFiles?: readonly string[];
  e2eOrigins?: Record<string, string>; e2eSilenceMs?: number;
  countProofs?: (checkout: { root: string; rev?: string; scratch: string; runner: (command: string, args: string[]) => Promise<unknown>; readReport?: (report: string) => Promise<string | null>; git: ChildRun }) => Promise<void>;
  hidden?: readonly string[];
  services?: typeof startCheckServices;
  reporter?: { args: readonly string[]; output: (out: string) => void };
  only?: string;
  remote?: { hosts?: readonly string[]; read?: (hosts: readonly string[], transport: ShardSshSession) => Promise<HostReading[]>; transport?: ShardSshSession; heatRereadMs?: number; heatSleep?: (ms: number) => Promise<void>; silenceMs?: number; silencePollMs?: number; selectionTimeoutMs?: number; hostsFile?: string };
  trialHost?: string;
  slotsDirectory?: string;
  onHostCheck?: (entry: { check: string; host: string; fallback?: string }) => void;
  localSlot?: string;
  onMetrics?: (metrics: TrialRunMetrics) => void;
  keepGoing?: boolean; // GY-4908 check trial: every check and e2e step runs and reports; a local part takes only an idle slot.
  /** GY-4969: a check trial's build-machine slot, given up while a local part waits for this machine and taken back before the run goes on. */
  yieldHost?: { release: (line: string) => void; retake: () => Promise<void> };
}
/** Runs `runTrialAttempt`, retrying once (`trialRetries`) on host/timeout/cancel no-verdict errors (GY-1832). */
export async function runTrial(given: RunTrialInput): Promise<TrialRun> {
  const input = given.trialHost && given.e2eFrom ? { ...given, mergeSha: await reproductionCommit(given) } : given, attempts: TrialNoVerdict[] = [], retries = Math.max(0, Math.floor(input.retries ?? trialRetries)), selections = input.selections ?? new Map();
  for (let attempt = 0; ; attempt++) {
    try {
      input.onAttempt?.(attempt);
      const verdict = await runTrialAttempt({ ...input, selections });
      return attempts.length ? { ...verdict, retried: attempts } : verdict;
    } catch (error) {
      if (error instanceof TrialCleanupError && error.verdict) { if (attempts.length) error.verdict.retried = attempts; throw error; }
      attempts.push(trialNoVerdict(error));
      if (attempt >= retries || input.signal?.aborted || error instanceof TrialReadOnlyError || error instanceof TrialHostFaultError || error instanceof TrialNetworkPoolError || trialOverloadFault(error) || error instanceof TrialSandboxFaultError || error instanceof TrialRepositoryImageError) {
        setTrialAttempts(error, attempts);
        throw error;
      }
    }
  }
}

/** Prepare a detached checkout, scan it, build it, and run its declared checks under one deadline.
 * Selected files run in bounded shards; cleanup runs for both verdicts and host failures.
 */
export async function runTrialAttempt(input: RunTrialInput): Promise<TrialRun> {
  const run = input.run ?? defaultChildRun, now = input.now ?? Date.now, startedAt = now(), deadline = startedAt + input.timeoutMs;
  const s: any = {
    input, run, now, startedAt, deadline,
    signal: input.signal, joined: undefined as Promise<void> | undefined,
    log: [] as string[], e2e: [] as TrialE2eCase[],
    e2eDone: false, e2eShare: undefined as { cases: number; remote: number } | undefined,
    testCache: { cached: 0, ran: 0 },
    phases: { install: 0, build: 0, selection: 0, tests: 0 } as TrialPhaseDurations,
    phase: 'install' as TrialPhase, phaseAt: startedAt,
    stepLabel: 'checkout', stepAt: startedAt, stepClosed: false, e2eStep: { label: '', at: startedAt },
    checkout: null as Awaited<ReturnType<typeof allocateSessionCheckout>> | null,
    roots: input.temporaryRoots ?? trialTemporaryRoots(),
    home: null as string | null, temporary: null as string | null, place: null as string | null, worktree: '', guarded: null as string | null,
    env: undefined as unknown as Record<string, string>, wrapper: undefined as unknown as string[], unqueued: undefined as string[] | undefined,
    boundary: undefined as unknown as ReturnType<typeof trialContainerBoundary>, runImage: undefined as string | undefined,
    dependencies: null as string | null, warm: null as string | null, caches: '',
    localPrepared: false, localDepsReady: false, localBuilt: false,
    localFallbackSlot: null as HeldSlot | null, localFallbackSlotDepth: 0, localFallbackPreviousStep: 'checkout', hostYielded: false,
    firstRemoteStepIndex: 9001, firstStepLaneIndex: 7001,
    remoteTrial: null as { host: string; shortHost: string; reading: HostReading; transport: ShardSshSession; session: ReturnType<typeof remoteShardSession>; stepIndex: number } | null,
    trialRunHost: machineName(hostname()), shardTransport: undefined as ShardSshSession | undefined,
    kept: null as string | null, reused: false, releaseKeptLock: async () => {}, releaseKeptUse: async () => {},
    e2eOverlay: [] as string[], proofOverlay: [] as string[], needsExclusive: false,
    packageScripts: undefined as Record<string, unknown> | undefined, nodePackage: false,
    manager: { name: 'npm' } as PackageManager, affected: null as string[] | null,
  };
  s.remaining = () => Math.max(1000, s.deadline - s.now());
  s.tail = () => s.log.join('\n').slice(-trialLogTailLength);
  s.isTimedOut = (error: unknown) => !!(error as { timedOut?: boolean }).timedOut;
  s.enter = (next: TrialPhase = s.phase) => { const at = s.now(); s.phases[s.phase] += Math.max(0, at - s.phaseAt); s.phase = next; s.phaseAt = at; return { ...s.phases }; };
  s.timeoutError = (targetPhase: TrialPhase = s.phase, detail = s.tail(), running: readonly string[] = []) => new TrialTimeoutError(targetPhase, Math.max(0, s.now() - s.startedAt), detail, running);
  s.hostSteps = hostTrialSteps(input.slotsDirectory ?? setting(slotsDirectoryVariable), input.localSlot ?? testMergeLabel(input.key ?? input.mergeSha.slice(0, 12)), input.trialHost, setting(projectVariable), AbortSignal.any([...(input.signal ? [input.signal] : []), AbortSignal.timeout(input.timeoutMs)]), input.onStep, input.yieldHost?.retake);
  s.closeStep = () => { if (!s.stepClosed && !s.stepLabel.startsWith('waiting for ')) input.onTiming?.(s.stepLabel, Math.max(0, s.now() - s.stepAt)); s.stepClosed = true; };
  s.stepSeconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;
  input.onStep?.(s.stepLabel);
  s.imageWait = (reason: string | null) => { if (reason) s.log.push(`[remote] ${reason}`); s.hostSteps.setStep(reason ?? s.stepLabel); input.onStep?.(reason ?? s.stepLabel); };
  s.enterStep = (label: string) => { const at = s.now(); if (s.stepLabel) s.log.push(`[step] ${s.stepLabel} took ${s.stepSeconds(at - s.stepAt)}`); s.closeStep(); s.stepClosed = false; s.stepLabel = label; s.stepAt = at; s.hostSteps.setStep(label); input.onStep?.(label); };
  s.cpu = trialCpuMonitor(input.cpu, input.cores);
  s.stepLabelFor = (label: string, localOnly = false) => s.remoteTrial && !localOnly ? `${label} on ${s.remoteTrial.shortHost}` : label;
  s.onRemoteLog = (line: string) => { s.log.push(line); input.onLog?.(line); };
  s.readHostsFor = (transport: ShardSshSession, cores = s.cpu.cores(), hostsFile?: string) =>
    (named: readonly string[]) => (input.remote?.read ?? ((targets, shared) => readShardHosts(targets, run, cores, shared, hostsFile)))(named, transport);
  s.rereadHot = (readHosts: (named: readonly string[]) => Promise<HostReading[]>, initial: readonly HostReading[], eligible?: (reading: HostReading) => boolean) =>
    rereadHotHosts(initial, async named => (await readHosts(named)).slice(1), { delayMs: input.remote?.heatRereadMs, sleep: input.remote?.heatSleep, ...(eligible ? { eligible } : {}), signal: s.signal });
  s.readRemoteHost = async (transport: ShardSshSession, target: string, shortHost: string, extra?: (reading: HostReading) => string | null): Promise<{ reading: HostReading } | { why: string }> => {
    const reading = (await s.readHostsFor(transport)([target]))[1];
    const why = !reading ? 'away' : !readyHost(reading) ? hostNotReadyReason(reading) : extra?.(reading) ?? null;
    if (!why) return { reading: reading! };
    if (reading && isOverloadedHost(reading)) input.onTiming?.(`placement: skipped ${shortHost} (${overloadedHostReason(reading)})`, 0);
    return { why };
  };
  s.openRemoteSession = (transport: ShardSshSession | undefined, hosts: HostReading[], extra: Partial<Parameters<typeof remoteShardSession>[0]> = {}) =>
    remoteShardSession({ root: input.root, sha: input.mergeSha, baseTip: input.baseTip, image: s.runImage ?? trialImage(), run, deadline, signal: s.signal, transport, hosts, onWait: s.imageWait, silenceMs: input.remote?.silenceMs, silencePollMs: input.remote?.silencePollMs, hostsFile: input.remote?.hostsFile,
      withHostStep: (target, body) => s.hostSteps.run(target, s.stepLabel, body), ...extra });
  s.recordHeat = (kind: 'check' | 'shard', count: number, hosts: string[]) =>
    recordHeatFallback(input.root, { kind, count, at: new Date().toISOString(), hosts }).catch(() => {});
  s.gitAt = (cwd: string, args: string[], gitSignal?: AbortSignal) =>
    Promise.resolve(run('git', ['-C', cwd, ...args], { timeoutMs: s.remaining(), ...(gitSignal ? { signal: gitSignal } : {}) })).then(String);
  s.gitRoot = (args: string[], gitSignal?: AbortSignal) => s.gitAt(input.root, args, gitSignal);
  s.gitShowAt = (rev: string, path: string) => s.gitRoot(['show', `${rev}:${path}`]);
  s.gitShow = (path: string) => s.gitShowAt(input.mergeSha, path);
  s.readCheckoutFile = (path: string, fromGit = !s.localPrepared) => fromGit ? s.gitShow(path) : readFile(join(s.worktree, path), 'utf8');
  s.resultKeys = (targetFiles: readonly string[]) =>
    s.localPrepared ? testResultKeys(s.worktree, targetFiles, s.dependencies!) : testResultKeysFromGit(input.root, input.mergeSha, targetFiles, s.dependencies!);
  s.keptSha = input.caches ? input.mergeSha.toLowerCase() : null;
  s.keptEntry = s.keptSha ? keptBaseBuild(input.base, s.keptSha) : null;
  s.diffFromE2e = async (cwd: string, paths: readonly string[], filter?: string) => input.e2eFrom && paths.length
    ? (await s.gitAt(cwd, ['diff', '--name-only', '-z', ...(filter ? [`--diff-filter=${filter}`] : []), input.mergeSha, input.e2eFrom, '--', ...paths])).split('\0').filter(Boolean)
    : [];
  s.editedProofFiles = (cwd: string) => s.diffFromE2e(cwd, input.candidateProofFiles ?? [], 'M');
  s.nearCheckoutRoot = () => trialCheckoutRoot(input.checkoutRoots ?? trialCheckoutRoots(), input.minFreeBytes ?? defaultWorktreeRootMinFreeGb * 1e9, input.probe, input.checkoutRoots ? [] : undefined);
  bindAttemptLog(s);
  bindAttemptEnvironment(s);
  s.slotGate = s.makeGate();
  s.readyGate = s.makeGate();
  s.onThisMachine = s.input.localSlot ? (await import('../master/verification-slots.js')).sharedHeavyJob(s.input.localSlot, { strictOnly: true, step: 'local-only tests' }) : <T>(part: () => Promise<T>) => part();

  s.runChecks = async (checks: RepositoryTrialCheck[]): Promise<TrialRun> => {
    const cases = async () => { if (s.input.e2eProofs?.length && !s.e2eDone) { s.enter('tests'); s.enterStep(s.stepLabelFor('tests: e2e')); s.e2eStep = { label: s.stepLabel, at: s.stepAt };
      const overlay = s.kept ? s.e2eOverlay : await s.diffFromE2e(s.localPrepared ? s.worktree : s.input.root, ['e2e/', 'tests/']), cpuBefore = s.cpu.sample();
      const here = (proofs: readonly string[], stepHosts?: Parameters<typeof containerTrialE2e>[0]['stepHosts']) => !proofs.length ? Promise.resolve([]) : s.runLocalFallback(true, s.input.e2eFrom ? 'reproduce on base' : 'local-only e2e', () => containerTrialE2e({
        worktree: s.worktree, mergeSha: s.input.mergeSha, proofs, env: s.input.keepGoing ? { ...s.env, GRAPHYARD_E2E_KEEP_GOING: '1' } : s.env, wrapper: s.boundary.e2e(), origins: s.input.e2eOrigins,
        networkWrapper: s.boundary.e2e, runDirectory: s.input.runDirectory, scratch: s.temporary ?? s.checkout!.directory, budgetMs: s.remaining(), run: s.run, log: (line: any) => s.log.push(line), silenceMs: s.input.e2eSilenceMs, signal: s.signal, stepHosts,
      }).catch(async (error: any) => { throw await networkPoolFault(error, s.env) ?? error; }));
      // GY-4951: smoke runs here and hands its independent command steps to the ready build machines' lanes, a step slot per four free cores there; a machine with fewer than four free cores gets no lane.
      const hereOnLanes = async (proofs: readonly string[], hosts: readonly string[]) => {
        const ownTransport = !s.input.remote?.transport, transport = s.input.remote?.transport ?? shardSshSession(s.run);
        let session: ReturnType<typeof remoteShardSession> | null = null, index = s.firstStepLaneIndex;
        try {
          // A machine that cannot be read or prepared gets no lane; smoke runs here all the same.
          const readings = (await s.readHostsFor(transport)(hosts).catch((error: any) => { s.log.push(`[remote] smoke steps stay on this machine: ${errorMessage(error)}`); return []; }))
            .slice(1).filter((reading: any) => readyHost(reading) && realFreeCores(reading) >= 4);
          session = s.openRemoteSession(transport, readings, { onLog: s.onRemoteLog });
          const opened = session;
          const prepared = (await Promise.all(readings.map((reading: any) => opened!.ready(reading.name).then(() => reading, (error: any) => { s.log.push(`[remote] ${reading.name} takes no smoke steps: ${errorMessage(error)}`); return null; })))).filter((reading: any) => reading !== null);
          return await here(proofs, prepared.map((reading: any) => ({ name: reading.name, slots: Math.floor(realFreeCores(reading) / 4), step: async (command: string, timeoutMs: number) => {
            const ended = await opened!.step(reading.name, index++, ['sh', '-c', `VITEST_MAX_WORKERS=4 timeout -s KILL ${Math.max(1, Math.ceil(timeoutMs / 1000))} sh -c ${shellQuote(command)}`], 4);
            return { code: ended.status, output: ended.out, timedOut: ended.status === 124 || ended.status === 137 };
          } })));
        } finally { await (session ? session.close() : ownTransport ? transport.close() : Promise.resolve()).catch(() => {}); }
      };
      const runE2e = () => s.withRestoredOverlay(overlay, s.needsExclusive && !s.proofOverlay.length, async () => {
        const hosts = overlay.length ? [] : s.remoteTrial ? [s.remoteTrial.host] : (s.input.remote?.hosts ?? await shardHosts());
        const hostable: string[] = [], stay: string[] = [];
        for (const proof of hosts.length ? s.input.e2eProofs! : []) (await hostableTrialCase(s.worktree, proof.slice(4), s.localPrepared ? undefined : s.gitShow) ? hostable : stay).push(proof);
        const laned = !s.remoteTrial && hostable.includes(smokeProof) ? hostable.splice(hostable.indexOf(smokeProof), 1) : [];
        if (!hostable.length && !laned.length) return await here(s.input.e2eProofs!);
        const [remote, local] = await Promise.all([
          !hostable.length ? Promise.resolve({ cases: [], here: [], faults: [] }) : trialE2eOnHosts({ root: s.input.root, commit: s.input.mergeSha, baseTip: s.input.baseTip, proofs: hostable, withHostStep: (target, body) => s.hostSteps.run(target, `tests: e2e on ${machineName(target)}`, body), run: s.run, deadline: s.deadline, image: s.runImage, hosts, keepGoing: s.input.keepGoing, read: s.input.remote?.read, heatRereadMs: s.input.remote?.heatRereadMs, heatSleep: s.input.remote?.heatSleep, signal: s.signal, onLog: s.onRemoteLog })
            .catch((error: any) => { s.log.push(`[remote] e2e cases run on this machine: ${errorMessage(error)}`); return { cases: [], here: hostable, faults: [] }; }),
          here(stay),
        ]);
        // Local-only cases stay off the lanes; smoke runs after them, so one served head at a time.
        if (laned.length) local.push(...await hereOnLanes(laned, hosts));
        s.e2eShare = { cases: s.input.e2eProofs!.length, remote: remote.cases.length };
        for (const entry of remote.cases) s.log.push(`[remote] ${entry.proof} ran on ${entry.host}`);
        for (const fault of remote.faults) s.log.push(`[remote] host fault: ${fault}; it runs on this machine`);
        if (s.signal?.aborted) throw s.signal.reason; else local.push(...await here(remote.here));
        const order = new Map(s.input.e2eProofs!.map((proof: any, index: any) => [proof, index]));
        return [...remote.cases, ...local].sort((a: any, b: any) => Number(order.get(a.proof) ?? 0) - Number(order.get(b.proof) ?? 0));
      });
      const ran = overlay.length ? await s.withLocalFallbackSlot('reproduce on base', runE2e) : await runE2e();
      const failures = ran.filter((entry: any) => entry.failed);
      if (!ran.length || ran.some((entry: any) => !entry.host)) s.cpu.finish(s.e2eStep.label, cpuBefore, failures.length > 0 && failures.every((entry: any) => /timed?\s*out|did not answer .* within \d+s|timeout/i.test(entry.failingStep ?? '')), (line: any) => s.log.push(line));
      const host = ran.find((entry: any) => entry.hostFailure);
      if (host && !ran.some((entry: any) => entry.executed && entry.failed)) throw s.runnerFailure('tests', { ok: false, out: '', status: null, signal: null, cause: `e2e case ${host.case}: ${host.failingStep}` });
      s.e2e.push(...ran.filter((entry: any) => !entry.hostFailure).map((entry: any) => entry.failingStep ? { ...entry, failingStep: entry.failingStep.slice(0, s.input.keepGoing ? 8000 : 2000) } : entry));
      s.e2eDone = true;
    } };
    const sweep = async () => { const edited = s.kept ? s.proofOverlay : await s.editedProofFiles(s.localPrepared ? s.worktree : s.input.root); return !edited.length ? s.testChecks(checks) : s.withLocalFallbackSlot('reproduce on base', () => s.withRestoredOverlay(edited, s.needsExclusive, () => s.testChecks(checks, true))); };
    // GY-4881: the batch gate's trial runs its e2e cases lane beside its test checks — the browser suite, the selection and the sweep, in their order — so the gate takes about the longer lane, not their sum. The first lane to fail ends the other and is the attempt's own failure; a reproduce run, a trial host or a Compose check keeps the lanes one after the other, as every merge trial does.
    if (s.input.key !== gateTrialKey || !s.input.e2eProofs?.length || s.e2eDone || s.input.e2eFrom || s.input.trialHost || checks.some(check => check.services?.length)) return cases().then(sweep);
    const stop = new AbortController(); s.signal = s.signal ? AbortSignal.any([s.signal, stop.signal]) : stop.signal;
    const running = cases(); s.stepLabel = ''; s.stepClosed = true; let first: { error: unknown } | undefined;
    const watched = <T>(lane: Promise<T>): Promise<{ run: T } | { error: unknown }> => lane.then(run => ({ run }), (error: unknown) => { if (!first) { first = { error }; stop.abort(error); } return { error }; });
    const e2eLane = watched(running.finally(() => { s.log.push(`[step] ${s.e2eStep.label} took ${s.stepSeconds(s.now() - s.e2eStep.at)}`); s.input.onTiming?.(s.e2eStep.label, Math.max(0, s.now() - s.e2eStep.at)); })); s.joined = e2eLane.then(() => undefined);
    const [, swept] = await Promise.all([e2eLane, watched(sweep())]); if (first) throw first.error; if ('error' in swept) throw swept.error; return swept.run;
  };
  s.testChecks = async (checks: RepositoryTrialCheck[], localOnly = false): Promise<TrialRun> => {
    if (!checks.length) {
      if (!s.nodePackage) return s.finishTests('pass', { passed: 0, failed: [], files: 0 });
      s.enter('tests');
      s.log.push(noTestCheckConfigured);
      return s.finishTests('pass', { passed: 0, failed: [noTestCheckConfigured], files: 0 });
    }
    s.enter('tests');
    const failed: string[] = [], groups: TrialGroup[] = [], checkResults: Record<string, 'pass' | 'fail'> = {};
    let passed = 0, files = 0, runnerExit: number | null = 0, detail: { failingCase?: string | null; timedOut?: boolean } | undefined, slowest: { file: string; durationMs: number } | undefined, failingOutputs: string[] = [];
    const requestedChecks = new Set((s.input.checkProofs ?? []).map((proof: any) => proof.slice('check:'.length))), boundFiles = s.input.files ?? s.input.changedFiles;
    const withMeta = (verdict: TrialRun): TrialRun => ({ ...verdict, ...(slowest ? { slowest } : {}), ...(Object.keys(checkResults).length ? { checks: checkResults } : {}) });
    const covers = (check: RepositoryTrialCheck) => !!check.selection && boundFiles.some((file: any) => new RegExp(check.selection!.pattern).test(file));
    const viaRunner = (boundFiles.length > 0 || s.input.boundOnly === 'tests') && !checks.some(covers);
    const failServices = (name: string, why: string) => { checkResults[name] = 'fail'; failed.push(name); detail = { failingCase: why }; runnerExit = null; };
    for (const check of checks) {
      if (check.paths && !touchesPaths(s.input.changedFiles, check.paths) && !requestedChecks.has(check.check)) continue;
      if (s.input.boundOnly && !requestedChecks.has(check.check) && !covers(check) && !(viaRunner && !check.selection && (check.check === 'test' || check.argv.includes('test')))) continue;
      if (check.selection) {
        const selected = await s.withServices(check, () => s.runSelected(check, localOnly));
        if ('services' in selected) { failServices(check.check, selected.services); break; }
        passed += selected.tests.passed; files += selected.tests.files;
        failed.push(...selected.tests.failed); groups.push(...(selected.groups ?? []));
        runnerExit = selected.runnerExit ?? null;
        if (selected.slowest && selected.slowest.durationMs > (slowest?.durationMs ?? -1)) slowest = selected.slowest;
        checkResults[check.check] = selected.tests.failed.length ? 'fail' : 'pass';
        if (selected.tests.failed.length) { if (!s.input.keepGoing) return withMeta(await s.finishTests('pass', { passed, failed, files }, runnerExit, groups, selected.logTail)); failingOutputs.push(selected.logTail); }
        continue;
      }
      files++;
      const useRemoteCheck = !localOnly && !!s.remoteTrial && !check.services?.length && await s.remoteTrialReady(check.check);
      s.enterStep(s.stepLabelFor(`tests: ${check.check}`, localOnly || !useRemoteCheck));
      const ran = useRemoteCheck
        ? await s.remoteStep('tests', check.argv, undefined, { network: true })
        : (!localOnly && check.services?.length ? await s.onHost(check) : null) ?? await s.runLocalFallback(true, s.input.e2eFrom ? 'reproduce on base' : `local-only check ${check.check}`, () => s.withServices(check, () => s.onThisMachine(() => s.child('tests', check.argv[0]!, check.argv.slice(1)))));
      if ('services' in ran) { failServices(check.check, ran.services); break; }
      if (s.hostEnded(ran)) throw s.runnerFailure('tests', ran);
      if (!ran.ok) {
        checkResults[check.check] = 'fail';
        const parsed = repositoryCheckFailure(ran.out);
        failed.push(...(parsed.files.length ? parsed.files : [check.check]));
        detail ??= { failingCase: parsed.firstCase, timedOut: parsed.timedOut };
        failingOutputs.push(s.log.at(-1)!); runnerExit = s.exitCode(ran);
        if (!s.input.keepGoing) break; else continue;
      }
      checkResults[check.check] = 'pass'; passed++;
    }
    const logTail = failingOutputs.length && s.log.join('\n').length > trialLogTailLength ? failureTail(failingOutputs, trialLogTailLength * (s.input.keepGoing ? failingOutputs.length : 1)) : s.tail();
    return withMeta(await s.finishTests('pass', { passed, failed, files }, runnerExit, groups.length ? groups : undefined, logTail, detail));
  };
  s.runSelected = async (check: RepositoryTrialCheck, localOnly = false): Promise<Pick<TrialRun, 'tests' | 'runnerExit' | 'groups' | 'logTail' | 'slowest'>> => {
    const result = (tests: TrialRun['tests'], runnerExit: number | null = null, groups?: TrialGroup[], logTail = s.tail()) => ({ tests, runnerExit, groups, logTail });
    const strategy = check.selection!, selector = checkCommandArgv(strategy.command)!, pattern = new RegExp(strategy.pattern);
    const select = async () => {
      const selectorArgs = selector.slice(1);
      const selectorIndex = s.input.baseTip && !s.input.selectorApproved ? selectorArgs.findIndex((arg: any) => !arg.startsWith('-') && /\.(?:[cm]?js|ts)$/.test(arg)) : -1;
      const selectorScript = selectorIndex >= 0 ? selectorArgs[selectorIndex] : undefined;
      const narrow = s.input.key !== gateTrialKey && !s.input.rerun;
      const selectionEnv = s.input.baseTip ? { GRAPHYARD_SELECTION_BASE: s.input.baseTip, ...(narrow ? { GRAPHYARD_SELECTION_IMPORTERS: '1' } : {}) } : undefined;
      let baseSelectorCache: string | null | undefined;
      const readBaseSelector = async () => baseSelectorCache !== undefined ? baseSelectorCache : (baseSelectorCache = await s.gitShowAt(s.input.baseTip!, selectorScript!).catch(() => null));
      const runSelectorRemotely = !!s.remoteTrial && !localOnly && !(selectorScript && await (async () => {
        const baseSelector = await readBaseSelector();
        return baseSelector !== null && await s.gitShow(selectorScript).catch(() => null) !== baseSelector;
      })());
      const runSelectionLocally = (reason: string) => s.runLocalFallback(false, reason, async () => {
        let selectorDirectory: string | null = null;
        const baseSelector = selectorScript ? await readBaseSelector() : null;
        if (selectorScript && baseSelector !== null) {
          const segments = selectorScript.split('/').filter(part => part && part !== '.');
          let safeInTree = segments.length > 0;
          for (let depth = 1; safeInTree && depth <= segments.length; depth++) {
            const info = await lstat(join(s.worktree, ...segments.slice(0, depth))).catch(() => null);
            safeInTree = !!info && !info.isSymbolicLink() && (depth < segments.length ? info.isDirectory() : info.isFile());
          }
          if (!(safeInTree && await readFile(join(s.worktree, ...segments), 'utf8').catch(() => null) === baseSelector)) {
            selectorDirectory = await mkdtemp(join(s.temporary!, 'selector-'));
            for (let depth = 0; depth < segments.length; depth++) {
              const sourceDirectory = join(s.worktree, ...segments.slice(0, depth)), targetDirectory = join(selectorDirectory, ...segments.slice(0, depth));
              await mkdir(targetDirectory, { recursive: true });
              if ((await lstat(sourceDirectory).catch(() => null))?.isDirectory()) for (const entry of await readdir(sourceDirectory).catch(() => [] as string[])) if (entry !== segments[depth]) await symlink(join(sourceDirectory, entry), join(targetDirectory, entry));
            }
            await writeFile(selectorArgs[selectorIndex] = join(selectorDirectory, ...segments), baseSelector, 'utf8');
          }
        }
        try { return await s.child('selection', selector[0]!, [...selectorArgs, ...s.input.changedFiles], selectionEnv ? { wrapper: s.unqueued, env: { ...s.env, ...selectionEnv } } : { wrapper: s.unqueued }); }
        finally { if (selectorDirectory) await rm(selectorDirectory, { recursive: true, force: true }).catch(() => {}); }
      });
      const selectionTimeoutMs = s.input.remote?.selectionTimeoutMs ?? remoteSelectionTimeoutMs;
      const selection = runSelectorRemotely
        ? await s.remoteStep('selection', [selector[0]!, ...selectorArgs, ...input.changedFiles], selectionEnv, { network: true, timeoutMs: selectionTimeoutMs }).catch((error: any) => {
            if (!s.isTimedOut(error) || s.now() >= s.deadline) throw error;
            const { stdout, stderr } = error as { stdout?: unknown; stderr?: unknown }, hostOut = `${typeof stdout === 'string' ? stdout : ''}${typeof stderr === 'string' ? stderr : ''}`.trim().slice(-1000);
            s.onRemoteLog(`[remote] selection on ${s.remoteTrial!.shortHost} did not finish within ${Math.max(1, Math.round(selectionTimeoutMs / 1000))}s; falling back to local selection${hostOut ? ` — last s.output:\n${hostOut}` : ' (no s.output)'}`);
            return runSelectionLocally('selection fallback');
          })
        : await runSelectionLocally(s.input.e2eFrom ? 'reproduce on base' : 'local-only selection');
      if (s.hostEnded(selection)) throw s.runnerFailure('selection', selection);
      if (!selection.ok) return null;
      let selected = selection.out.split('\n').map((line: any) => line.trim()).filter((line: any) => pattern.test(line));
      const cached = s.dependencies ? cachedPasses(s.caches, s.resultKeys(selected)) : new Set<string>();
      if (cached.size) { s.log.push(`test-result cache: ${cached.size} file(s) passed in an earlier s.trial with the same content, imports and dependencies, so they are not run again: ${[...cached].join(', ')}`); selected = selected.filter((file: any) => !cached.has(file)); }
      return { selected, cached };
    };
    const given = s.input.files?.filter((file: any) => pattern.test(file));
    const reruns = given && (given.length || !s.input.files!.length);
    let chosen = reruns ? { selected: given, cached: new Set<string>() } : s.input.selections?.get(check.check);
    if (!chosen) {
      s.enter('selection'); s.enterStep(s.stepLabelFor('selection'));
      chosen = await select() ?? undefined;
      if (!chosen) return result({ passed: 0, failed: [strategy.command], files: 0 });
      s.input.selections?.set(check.check, chosen);
    }
    const { selected, cached } = chosen;
    let files = selected;
    try { if (s.input.selectFiles && !reruns) files = await s.input.selectFiles(selected, s.remaining()); }
    catch (error) { if (s.isTimedOut(error)) throw s.timeoutError('selection'); throw s.runnerFailure('selection', s.endedOf(error, s.output(error))); }
    const counted = new Set([...files, ...cached]).size;
    if (s.dependencies) s.testCache = { cached: s.testCache.cached + counted - files.length, ran: s.testCache.ran + files.length };
    if (!files.length) return result({ passed: counted, failed: [], files: counted });
    s.enter('tests'); s.enterStep(s.stepLabelFor('tests'));
    const cores = s.cpu.cores(), wholeRemote = s.remoteTrial && !localOnly ? s.remoteTrial : null;
    const localReading = (name = hostname()): HostReading => ({ name, cores, busy: 0, steal: 0, celsius: null, limit: Infinity, away: false });
    const hosts = localOnly ? [] : wholeRemote ? [wholeRemote.host] : (s.input.remote?.hosts ?? await shardHosts());
    const transport = s.shardTransport = wholeRemote ? wholeRemote.transport : hosts.length ? shardSshSession(s.run) : undefined;
    const readHosts = transport ? s.readHostsFor(transport, cores, s.input.remote?.hostsFile) : null;
    if (wholeRemote) wholeRemote.reading = (await readHosts!([wholeRemote.host]))[1] ?? wholeRemote.reading;
    const initialReadings = wholeRemote ? [localReading(), wholeRemote.reading] : hosts.length ? await readHosts!(hosts) : [];
    const readings = wholeRemote || !hosts.length ? initialReadings : [initialReadings[0]!, ...(await s.rereadHot(readHosts!, initialReadings.slice(1)))];
    const overloaded = readings.slice(1).filter(isOverloadedHost);
    for (const reading of overloaded) { const reason = overloadedHostReason(reading); reading.reason ??= reason; s.log.push(`[remote] skipped ${reading.name}: ${reason}`); }
    const remoteLanes = readings.slice(1).filter(readyHost).reduce((sum: any, reading: any) => sum + Math.floor(realFreeCores(reading)), 0);
    const fileTexts = new Map<string, Promise<string>>();
    const readTestFile = (file: string) => { let text = fileTexts.get(file); if (!text) fileTexts.set(file, text = s.readCheckoutFile(file)); return text!; };
    const split = await splitLocalOnlyTests(files, readTestFile, hosts.length ? { remoteBrowser: () => trialImageHasBrowser(s.runImage ?? trialImage(), s.run) } : {});
    if (split.browserLocalOnly) s.log.push('browser tests stay on this machine: the trial image lacks a browser');
    const durations = await checkoutDurations(s.localPrepared ? s.worktree : null, s.input.root, strategy.durations, { baseTip: s.input.baseTip, mergeSha: s.input.mergeSha, selectorApproved: s.input.selectorApproved, run: s.run });
    const browserSet = new Set((await Promise.all(files.map(async (file: any) => isBrowserTestFile(file, await readTestFile(file).catch(() => '')) ? file : null))).filter((file): file is string => file !== null));
    const shards: string[][] = [], pinned: boolean[] = [], load: boolean[] = [], browser: boolean[] = [];
    for (const pool of [{ files: split.remoteable, lanes: wholeRemote ? Math.max(1, remoteLanes || trialShardLanes(cores)) : trialShardLanes(cores) + remoteLanes, local: false }, { files: split.localOnly, lanes: trialShardLanes(cores), local: true }]) {
      const loadFiles = pool.files.filter(isLoadTestFile).sort((a: any, b: any) => (durations[b] ?? 0) - (durations[a] ?? 0) || a.localeCompare(b));
      const browserFiles = pool.files.filter((file: any) => !isLoadTestFile(file) && browserSet.has(file)).sort((a: any, b: any) => (durations[b] ?? 0) - (durations[a] ?? 0) || a.localeCompare(b));
      const regularFiles = pool.files.filter((file: any) => !isLoadTestFile(file) && !browserSet.has(file));
      for (const file of loadFiles) { shards.push([file]); pinned.push(pool.local); load.push(true); browser.push(false); }
      for (const file of browserFiles) { shards.push([file]); pinned.push(pool.local); load.push(false); browser.push(true); }
      for (const group of s.input.groupSize === undefined ? shardTestFiles(regularFiles, pool.lanes, durations) : groupTestFiles(regularFiles, s.input.groupSize)) { shards.push(group); pinned.push(pool.local); load.push(false); browser.push(false); }
    }
    const slots = await import('../master/verification-slots.js'), slotsDirectory = s.input.slotsDirectory ?? setting(slots.slotsDirectoryVariable);
    const { lanes, breadth } = trialShardBreadth(wholeRemote ? wholeRemote.reading.cores : cores, shards.length, wholeRemote ? null : await trialAffordableFiles(s.input.memory));
    const skippedOverloaded = overloaded.map((reading: any) => `${machineName(reading.name)} (load ${reading.busy} on ${reading.cores} cores)`);
    s.input.onTiming?.(`tests: ${lanes} lanes, breadth ${breadth}${skippedOverloaded.length ? `; skipped overloaded ${skippedOverloaded.join(', ')}` : ''}`, 0);
    const settledShards: ({ group: TrialGroup; entries: string[]; unattributed: TrialRunnerError | null; passed: string[]; records: string; machine: string; durationMs: number; finishedAt: number } | undefined)[] = [];
    const localMachine = machineName(readings[0]?.name ?? hostname()), dropped = new Map<string, HostDroppedError>();
    let stopped: unknown = null, outputShown = false;
    const running: string[] = [];
    const session = wholeRemote ? wholeRemote.session : hosts.length
      ? s.openRemoteSession(transport, readings, { readHost: async (target: any) => (await readHosts!([target]))[1] ?? null, onLog: s.onRemoteLog })
      : null;
    const shard = async (index: number, remote?: string) => {
      const group = shards[index]!, entries: string[] = [];
      try {
        const argv = (list: string, records: string) => [...check.argv.slice(1), ...input.reporter?.args ?? [], '--files-from', list, '--durations', records, `--test-concurrency=${breadth}`, `--file-timeout=${trialFileTimeoutMs}`];
        const shardAt = s.now();
        let tests: TrialEnded, recordText: string, verdictError: string | undefined, shardDurationMs = 0, shardFinishedAt = shardAt;
        try {
          if (remote) {
            const held = !wholeRemote && slotsDirectory ? await slots.takeHostSlot(slotsDirectory, remote, `${slots.testMergeLabel(s.input.key ?? s.input.mergeSha.slice(0, 12))} shard ${index + 1}`, setting(slots.projectVariable)) : null;
            if (!wholeRemote && slotsDirectory && !held) throw new HostBusyError(remote);
            const cpus = Math.max(breadth, Math.floor(readings[hosts.indexOf(remote) + 1]?.cores ?? 0));
            const ended = await session!.run(remote, index, group, (list: any, records: any) => [check.argv[0]!, ...argv(list, records)], cpus).finally(() => held?.release());
            entries.push(`$ [${remote}] ${check.argv.join(' ')} (shard ${index + 1})\n${ended.out}`);
            tests = s.remoteEnded(ended); recordText = ended.records; verdictError = ended.verdictError;
          } else {
            await s.ensureLocalReady({ build: !wholeRemote });
            const list = join(s.checkout!.directory, `tests-${index + 1}.txt`), records = join(s.checkout!.directory, `tests-${index + 1}.jsonl`);
            await writeFile(list, `${group.join('\n')}\n`);
            tests = await s.onThisMachine(() => s.child('tests', check.argv[0]!, argv(list, records), { entries }));
            recordText = await readFile(records, 'utf8').catch(() => '');
          }
        } finally {
          shardFinishedAt = s.now(); shardDurationMs = Math.max(0, shardFinishedAt - shardAt);
          s.input.onTiming?.(`tests: shard ${index + 1}${remote ? ` on ${remote}` : ''}`, shardDurationMs);
        }
        s.input.reporter?.output(tests.out);
        const recorded = runnerRecords(recordText), inGroup = recorded.filter(record => group.includes(record.file));
        const namedByRecords = inGroup.filter(record => !record.passed).map(record => record.file);
        const failing = verdictError ? [verdictError] : [...new Set(namedByRecords.length ? namedByRecords : tests.ok ? [] : failingFilesInLog(tests.out, group))];
        const passed = verdictError || (!tests.ok && !failing.length) ? [] : tests.ok && !failing.length ? group : inGroup.filter(record => record.passed && !failing.includes(record.file)).map(record => record.file);
        settledShards[index] = { group: { files: group, status: tests.status, signal: tests.signal, failed: failing }, entries, passed, records: recordText,
          machine: remote ? machineName(remote) : localMachine, durationMs: shardDurationMs, finishedAt: shardFinishedAt,
          unattributed: !tests.ok && !failing.length ? s.runnerFailure('tests', tests, group, inGroup.length) : null };
        const ended = settledShards.filter((shard: any) => shard !== undefined), slowest = slowestFile(ended.map((shard: any) => shard.records).join('\n'));
        const shown = !outputShown || !tests.ok; outputShown = true;
        s.input.onStep?.(s.stepLabel, { tests: { passed: cached.size + ended.reduce((sum: any, shard: any) => sum + shard.passed.length, 0), failed: new Set(ended.flatMap((shard: any) => shard.group.failed)).size, files: counted, ...(slowest ? { slowest } : {}) },
          ...(shown ? { output: maskSecrets(entries.join('\n')).slice(-4000) } : {}) });
      } catch (error) {
        if (error instanceof HostBusyError) throw error;
        if (error instanceof HostDroppedError) { if (!dropped.has(error.host)) dropped.set(error.host, error); throw error; }
        s.log.push(...entries);
        if (s.isTimedOut(error) || error instanceof TrialTimeoutError) running.push(...runningFiles(`${entries.join('\n')}\n${s.output(error)}`).map((file: any) => `${file} (shard ${index + 1} on ${remote ? machineName(remote) : localMachine})`));
        stopped ??= s.isTimedOut(error) ? s.timeoutError('tests') : error;
      }
    };
    const release = wholeRemote ? async () => {} : await declareTrialFiles(slotsDirectory, s.input.key ?? s.input.mergeSha.slice(0, 12), lanes * breadth);
    try {
      const hostShare = (host: string) => wholeRemote ? Infinity : slotsDirectory ? slots.hostShardRoom(slotsDirectory, host) : Infinity;
      const local: PlacedHost<string> = { name: readings[0]?.name ?? 'local', room: lanes, reading: readings[0] ?? localReading('local') };
      const placed = [local, ...hosts.map((host: any, index: any) => {
        const reading = readings[index + 1]!;
        if (!underLoadLimit(reading)) return { name: host, remote: host, reading, room: 0 };
        const byCores = Math.max(wholeRemote ? 1 : 0, Math.floor(realFreeCores(reading) / breadth));
        const byShare = reading.share ? Math.min(reading.share.shardsTotal, Math.max(reading.share.shards, Math.min(Math.max(0, reading.share.shardsTotal - reading.share.shardsOthers), byCores))) : byCores;
        return { name: host, remote: host, reading, room: Math.min(byShare, hostShare(host)) };
      })];
      const placement = await (async () => {
        const weights = shards.map((group: any) => group.reduce((sum: number, file: string) => sum + (durations[file] ?? 0), 0));
        if (!wholeRemote) return runShardsOnHosts({ count: shards.length, hosts: placed, breadth, pinned, load, browser, weights, stopped: () => stopped !== null, run: (host: any, index: any) => shard(index, host.remote) });
        const remoteIndices = shards.map((_, index) => index).filter(index => !pinned[index]);
        const localIndices = shards.map((_, index) => index).filter(index => pinned[index]);
        const ran: string[] = [], droppedHosts = new Set<string>();
        let queuedWhileIdle = 0;
        const runSubset = (indices: number[], subsetHosts: PlacedHost<string>[], useRemote: boolean) =>
          runShardsOnHosts({ count: indices.length, hosts: subsetHosts, breadth, load: indices.map(index => load[index]!), browser: indices.map(index => browser[index]!), weights: indices.map(index => weights[index]!), stopped: () => stopped !== null, run: (host: any, pos: any) => shard(indices[pos]!, useRemote ? host.remote : undefined) });
        const runLocalSubset = async (indices: number[], build: boolean, step: string) => {
          if (!indices.length) return;
          await s.runLocalFallback(build, step, async () => {
            const res = await runSubset(indices, [local], false);
            indices.forEach((shardIndex: any, pos: any) => { if (res.ran[pos]) ran[shardIndex] = res.ran[pos]!; });
          });
        };
        const runRemotePool = async () => {
          if (!remoteIndices.length) return;
          const res = await runSubset(remoteIndices, [{ ...local, room: 0 }, ...placed.slice(1)], true);
          queuedWhileIdle += res.queuedWhileIdle;
          for (const host of res.dropped) droppedHosts.add(host);
          const unfinished: number[] = [];
          remoteIndices.forEach((shardIndex: any, pos: any) => { if (settledShards[shardIndex]) ran[shardIndex] = res.ran[pos] ?? wholeRemote.host; else if (stopped === null) unfinished.push(shardIndex); });
          await runLocalSubset(unfinished, true, 'host-drop fallback');
        };
        await Promise.all([runRemotePool(), runLocalSubset(localIndices, false, s.input.e2eFrom ? 'reproduce on base' : 'local-only tests')]);
        return { ran: ran.filter(Boolean), queuedWhileIdle, dropped: [...droppedHosts] };
      })();
      const fileDurations = settledShards.flatMap((settled: any) => settled ? durationRecords(settled.records) : []);
      if (s.input.onMetrics) {
        const shardsPerHost: Record<string, number> = {};
        for (const host of placement.ran) { const name = host === 'local' ? hostname() : host; shardsPerHost[name] = (shardsPerHost[name] ?? 0) + 1; }
        s.input.onMetrics({ shardsPerHost, hostTemperatures: readings.length ? Object.fromEntries(readings.map((reading: any) => [reading.name, reading.celsius])) : {}, fileDurations });
      }
      if (hosts.length) { await s.joined; // GY-4881: the run's record is written once the lane beside it ended, so its wall time and e2e share are the s.trial's
        const hotHosts = [...readings.slice(1).filter((reading: any) => !reading.away && !underHeatLimit(reading)).map((reading: any) => reading.name),
          ...[...dropped.entries()].filter(([, error]) => /CPU sensor|too hot/i.test(error.reason)).map(([name]) => name)];
        const fallbackShards = placement.ran.filter((name: any, index: any) => name === local.name && !pinned[index]).length;
        if (hotHosts.length && fallbackShards > 0) await s.recordHeat('shard', fallbackShards, [...new Set(hotHosts)]);
        await recordRemoteShardRun(s.input.root, { ...(s.input.localSlot ? { label: s.input.localSlot } : {}), at: new Date().toISOString(), wallMs: Math.max(0, s.now() - s.startedAt), shards: placement.ran.length, remote: placement.ran.filter(name => name !== local.name).length, ...(fallbackShards ? { lead: fallbackShards } : {}), ...(s.e2eShare ? { e2e: s.e2eShare } : {}),
          queuedWhileIdle: placement.queuedWhileIdle, host: local.name, celsius: local.reading.celsius,
          hosts: readings.map((reading: any) => ({ name: reading.name, away: reading.away || placement.dropped.includes(reading.name), reason: dropped.get(reading.name)?.reason ?? reading.reason, celsius: reading.celsius, freeCores: Math.round(realFreeCores(reading) * 10) / 10 })) }).catch(() => {});
      }
    } finally { await release(); if (!wholeRemote) await session?.close(); }
    const ran = settledShards.filter((shard: any): shard is NonNullable<typeof shard> => shard !== undefined);
    for (const shard of ran) s.log.push(...shard.entries);
    s.log.push(...[...dropped.values()].map((error: any) => `[remote] ${error.message}; its shard runs on another host`));
    if (stopped instanceof TrialTimeoutError) throw s.timeoutError('tests', s.tail(), running);
    if (stopped !== null) throw stopped;
    const groups = ran.map((shard: any) => shard.group), passedFiles = ran.flatMap((shard: any) => shard.passed);
    if (s.dependencies && passedFiles.length) await recordPasses(s.caches, [...s.resultKeys(passedFiles).values()]).catch(() => {});
    const failingOutput = ran.filter((shard: any) => shard.group.failed.length).map((shard: any) => shard.entries.at(-1)!);
    const unattributed = ran.find((shard: any) => shard.unattributed)?.unattributed ?? null;
    const failed = [...new Set(groups.flatMap((group: any) => group.failed))];
    if (!failed.length && unattributed) throw unattributed;
    const allRecords = ran.map((shard: any) => shard.records).join('\n');
    if (!failed.length && strategy.durations) await refreshDurations(s.input.root, strategy.durations, allRecords, files).catch(() => {});
    const worst = groups.find((group: any) => group.status !== 0), slowest = slowestFile(allRecords);
    return { ...result({ passed: Math.max(0, counted - failed.length), failed, files: counted }, worst ? s.exitCode({ status: worst.status, signal: worst.signal, cause: undefined }) : 0, groups,
      failingOutput.length && s.log.join('\n').length > trialLogTailLength ? failureTail(failingOutput) : s.tail()), ...(slowest ? { slowest } : {}) };
  };
  s.runBody = async (): Promise<TrialRun> => {
    const early = await s.scan() ?? await s.installAndBuild({ remote: s.remoteTrial !== null });
    if (early) return early;
    let preMerge: TrialCheckDeclaration[] | null = null;
    if (await s.holds('graphyard.json')) {
      const declared = declaredPreMerge(await s.readCheckoutFile('graphyard.json', s.remoteTrial !== null));
      if ('refusal' in declared) {
        s.log.push(declared.refusal);
        return s.finish('pass', { passed: 0, failed: ['graphyard.json'], files: 0 }, null, undefined, undefined, { failingCase: declared.refusal });
      }
      preMerge = declared.preMerge;
    }
    const checks = repositoryTrialChecks({ preMerge, scripts: s.packageScripts, manager: { test: testArgv(s.manager, s.affected), run: s.manager.name === 'pnpm' ? pnpm(s.manager.version, 'run') : ['npm', 'run'] } });
    if (s.input.only === undefined) return await s.runChecks(checks);
    const named = checks.find((entry: any) => entry.check === s.input.only);
    if (!named) throw new Error(`No pre-merge check named ${s.input.only}; this head declares: ${checks.map((entry: any) => entry.check).join(', ') || 'none'}`);
    const { paths: _paths, ...only } = named;
    return await s.runChecks([only]);
  };
  s.closeRemoteTrial = async () => {
    const activeRemote = s.remoteTrial as { session: ReturnType<typeof remoteShardSession> } | null;
    if (activeRemote) { await activeRemote.session.close().catch(() => {}); s.remoteTrial = null; }
    s.hostSteps.close();
  };
  s.trial = async (): Promise<TrialRun> => {
    try {
      if (s.input.trialHost) {
        const prepared = await s.prepareRemote();
        if (typeof prepared === 'object') return prepared;
        if (prepared) {
          try { return await s.runBody(); }
          catch (error) {
            if (!(error instanceof HostDroppedError)) throw error;
            s.log.push(`[remote] trial host ${s.remoteTrial!.host} dropped (${error.reason}); falling back to this machine`);
            await s.closeRemoteTrial(); s.trialRunHost = machineName(hostname());
          }
        }
      }
      return await s.withLocalFallbackSlot('host-drop fallback', async () => { await s.prepare(); return await s.image() ?? await s.runBody(); });
    } catch (error) {
      if (error instanceof TrialTimeoutError || error instanceof TrialRunnerError || trialOverloadFault(error)) throw error;
      s.log.push(`s.trial checkout failed: ${errorMessage(error)}`);
      if (s.isTimedOut(error) || s.now() >= s.deadline) throw s.timeoutError();
      throw error;
    }
  };
  let settled: { verdict: TrialRun } | { error: unknown };
  try { settled = { verdict: await s.trial() }; } catch (error) { settled = { error }; } finally {
    s.cpu.close(); s.closeStep(); await s.closeRemoteTrial(); await s.shardTransport?.close().catch(() => {});
    const activeFallback = s.localFallbackSlot as HeldSlot | null;
    if (activeFallback) { activeFallback.release(); s.localFallbackSlot = null; }
  }
  const setAttemptContext = (error: unknown) => { if (typeof error === 'object' && error) { const cpuLines = trialCpuLines(s.log); attemptContext.set(error, { phase: s.phase, phases: s.enter(), host: s.trialRunHost, ...(cpuLines.length ? { cpu: cpuLines } : {}) }); } };
  if ('error' in settled) setAttemptContext(settled.error);
  if (s.guarded && lookupPoisoned(s.guarded)) { settled = { error: new TrialEnvironmentError(s.guarded) }; setAttemptContext(settled.error); }
  const failures: { directory: string; cause: unknown }[] = [];
  for (const directory of [s.temporary, s.home, s.place]) if (directory) await s.clear(directory).catch((cause: any) => { failures.push({ directory, cause }); });
  const activeCheckout = s.checkout as Awaited<ReturnType<typeof allocateSessionCheckout>> | null;
  if (activeCheckout) await (s.input.remove ?? removeSessionCheckout)(s.input.root, s.input.base, activeCheckout.directory, s.input.run).catch((cause: any) => { failures.push({ directory: activeCheckout.directory, cause }); });
  await s.releaseKeptLock(); await s.releaseKeptUse();
  const failure = failures[0];
  if (failure) {
    const outcome = 'verdict' in settled ? `the trial itself answered build ${settled.verdict.build}, ${settled.verdict.tests.failed.length} failing test file(s)` : `the trial itself failed: ${errorMessage(settled.error)}`;
    const cleanup = new TrialCleanupError(failure.directory, 'verdict' in settled ? settled.verdict : null, failure.cause, outcome);
    setAttemptContext(cleanup);
    throw cleanup;
  }
  if ('error' in settled) throw settled.error;
  return settled.verdict;
}

