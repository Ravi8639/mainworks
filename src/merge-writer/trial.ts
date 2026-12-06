import { trialCpuLines, trialCpuMonitor, trialOverloadFault, type TrialCpuReading } from './trial-cpu.js';
// Concern: the merge writer's trial merge — the exact merge commit of a head onto main, and its build and affected tests in a credential-free checkout.
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { availableParallelism, constants, hostname } from 'node:os';
import { benchHost, localBenchKey } from '../hosts.js';
import { delimiter, dirname, join, matchesGlob, resolve } from 'node:path';
import { defaultChildRun, inheritedVariables, type ChildRun } from '../child-runner.js';
import { allocateSessionCheckout, defaultWorktreeRootMinFreeGb, removeSessionCheckout, removeTree, type FilesystemProbe } from '../install/worktree-root.js';
import { npmCiEnvironment } from '../cli/test-isolation.js';
import { affectedPackages, affectedPackagesFrom, buildArgv, buildStepFailure, declaredBuildArgvFromText, installArgv, packageManager, packageManagerFrom, pnpm, testArgv, type PackageManager } from '../package-manager.js';
import { pinnedNodePath } from '../node-pin.js';
import { tempOwnerMarker, writeTempOwner } from '../tmp-reclaim.js';
import { clearTrialCheckout, trialCheckoutPrefix } from './trial-checkouts.js';
import { gitleaksIgnorePath, runSecretScan, secretScanArgv, secretScanCacheDirectory, type SecretScanInput, type SecretScanResult } from './secret-scan.js';
import { machineName } from '../model/machine-load.js';
import { reproductionCommit, type TrialE2eCase } from './e2e-trial.js';
import { underTestRunner } from '../runtime-environment.js';
import type { HostMemoryReading } from '../master/host-memory.js';
import { assertIsolatableHostControlEndpoints } from '../master/confinement.js';
import { mergeGateSchema } from '../model-boundary/delivery-policy.js';
import type { GateCheck } from '../model/delivery-policy.js';
import { containerTrialE2e, trialContainerBoundary, trialContainerDependencies, trialImage } from './trial-container.js';
import { cachedPasses, commitDependencies, dependencyKey, recordPasses, testResultKeys, testResultKeysFromGit, warmDependencies } from './trial-caches.js';
import { shellQuote } from '../shell-quote.js';
import { smokeProof } from '../model/proof.js';
import { supportsCheckImages, supportsNetworkedE2e } from '../host-shim.js';
import { hostTrialSteps, slotsDirectoryVariable, projectVariable, testMergeLabel, type HeldSlot } from '../master/verification-slots.js';
import { HostBusyError, HostDroppedError, isBrowserTestFile, isLoadTestFile, isOverloadedHost, overloadedHostReason, readShardHosts, recordHeatFallback, rereadHotHosts, shardSshSession, type ShardSshSession, runShardsOnHosts, realFreeCores, recordRemoteShardRun, remoteSelectionTimeoutMs, remoteShardSession, shardHosts, hostableTrialCase, trialE2eOnHosts, splitLocalOnlyTests, trialImageHasBrowser, underHeatLimit, underLoadLimit, readyHost, hostNotReadyReason, type HostReading, type PlacedHost } from './remote-shards.js';
import { repositoryTrialImage, trialDockerfile, TrialRepositoryImageError } from './repository-trial-image.js';
import { checkServiceVariables, startCheckServices, tcpAcceptProbe, type CheckServices } from '../compose-preview.js';
import { gateTrialKey, trialFileTimeoutMs, heatWaitSeconds, TrialHeatError, trialContainerFault, missingImageFault, trialLoad, trialShardLanes, trialStartOwner } from './trial-load.js';
import { nestedSandboxDenied } from './trial-apparmor.js';
import { maskSecrets } from '../redaction.js';
import { setting } from '../setting.js';
import { loopAuthorEnvironment } from '../check-in-author.js';
import { type TrialPhaseDurations, type TrialNoVerdict, type TrialStepReport, TrialCleanupError, trialNoVerdict, TrialReadOnlyError, TrialHostFaultError, TrialNetworkPoolError, TrialSandboxFaultError, setTrialAttempts, tailLength, type TrialPhase, TrialTimeoutError, repositoryCheckFailure, ansiEscape, readOnlyPath, networkFaultHost, TrialRunnerError, failureTail, runnerDiagnosticTailLength, errorMessage, networkPoolFault, checkoutDurations, runnerRecords, failingFilesInLog, slowestFile, runningFiles, durationRecords, refreshDurations, attemptContext, TrialEnvironmentError } from './trial-log.js';
import { trialTemporaryRoots, keptBaseBuild, trialCheckoutRoot, trialCheckoutRoots, acquireKeptBaseBuild, durableTemporaryRoot, trialTemporaryRoot, trialTemporaryPrefix, trialTemporaryMode, trialEnvironment, trialTemporaryVariables, trialHomeVariables, keptBaseBuildMarker, lookupPoisoned } from './trial-environment.js';

/** One git call in the coordinator's object store: the arguments after `git -C <root>`, the child's stdout. */
export type TrialGit = (args: string[], env?: Record<string, string>) => Promise<string>;
export type TrialMergeResult = { mergeSha: string; tree: string } | { conflict: string[] };

/** GY-3872: the merge writer commits as Mainworks; history and branches made before keep 'graphyard-merge-writer', which no gate reads. */
export const trialAuthor = 'mainworks-merge-writer';
export const trialRef = (head: string) => `refs/graphyard/trial/${head}`;
/** A trial's test outcome as the merge record accepts it (src/server/merge-record.ts): at most 100 failed files of at most 300 characters, so a mass failure is still recorded instead of refused. */
export const recordedTests = (tests: { passed: number; failed: string[]; files: number }) => ({ ...tests, failed: tests.failed.slice(0, 100).map(file => file.slice(0, 300)) });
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
  try { listed = (await git(['rev-list', '--first-parent', ref, `^${wanted}`])).split('\n').map(line => line.trim().toLowerCase()).filter(Boolean); }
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
const trialRetries = 1;
interface TrialGroup { files: string[]; status: number | null; signal: string | null; failed: string[] }
export const trialTestGroupSize = 40;
export function groupTestFiles(files: readonly string[], size = trialTestGroupSize): string[][] {
  const bound = Math.max(1, Math.floor(size)), groups: string[][] = [];
  for (let at = 0; at < files.length; at += bound) groups.push(files.slice(at, at + bound));
  return groups;
}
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
  const known = Object.values(durations).filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  const fallback = known.length ? known[Math.floor(known.length / 2)]! : 1000, weight = (file: string) => Number.isFinite(durations[file]) ? durations[file]! : fallback;
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], durationMs: 0 }));
  for (const file of unique.sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
    const lightest = shards.filter(shard => shard.files.length < bound).reduce((best, shard) => shard.durationMs < best.durationMs ? shard : best);
    lightest.files.push(file); lightest.durationMs += weight(file);
  }
  return shards.map(shard => shard.files).filter(shard => shard.length);
}
export const noTestCheckConfigured = 'no test check configured';
export type TrialCheckDeclaration = Pick<GateCheck, 'check' | 'command' | 'paths' | 'selection' | 'services'>;
export type RepositoryTrialCheck = { check: string; argv: string[]; paths?: string[]; selection?: GateCheck['selection']; services?: GateCheck['services'] };
const touchesPaths = (files: readonly string[], paths: readonly string[]) =>
  files.some(file => paths.some(path => file === path || (path.endsWith('/') && file.startsWith(path))));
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
    .filter(entry => entry.command && !/^(?:build|compile)$/i.test(entry.check))
    .flatMap(entry => {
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
  return checks.length ? { configured: true, via: 'checks', checks: checks.map(entry => entry.check) } : { configured: false, detail: noTestCheckConfigured };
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
  let signal = input.signal, joined: Promise<void> | undefined; const log: string[] = [], e2e: TrialE2eCase[] = []; // GY-4881: the gate's lanes share one signal, and its verdict awaits `joined`, the e2e lane's end
  let e2eDone = false, e2eShare: { cases: number; remote: number } | undefined, testCache = { cached: 0, ran: 0 };
  const remaining = () => Math.max(1000, deadline - now()), tail = () => log.join('\n').slice(-tailLength);
  const isTimedOut = (error: unknown) => !!(error as { timedOut?: boolean }).timedOut;
  const phases: TrialPhaseDurations = { install: 0, build: 0, selection: 0, tests: 0 };
  let phase: TrialPhase = 'install', phaseAt = startedAt;
  const enter = (next: TrialPhase = phase) => { const at = now(); phases[phase] += Math.max(0, at - phaseAt); phase = next; phaseAt = at; return { ...phases }; };
  const timeoutError = (targetPhase: TrialPhase = phase, detail = tail(), running: readonly string[] = []) => new TrialTimeoutError(targetPhase, Math.max(0, now() - startedAt), detail, running);
  // GY-2963: report step starts and log each step's duration. GY-4881: run beside the test checks, the e2e lane's step is kept in e2eStep and written when that lane ends.
  const hostSteps = hostTrialSteps(input.slotsDirectory ?? setting(slotsDirectoryVariable), input.localSlot ?? testMergeLabel(input.key ?? input.mergeSha.slice(0, 12)), input.trialHost, setting(projectVariable), AbortSignal.any([...(input.signal ? [input.signal] : []), AbortSignal.timeout(input.timeoutMs)]), input.onStep, input.yieldHost?.retake);
  let stepLabel = 'checkout', stepAt = startedAt, stepClosed = false, e2eStep = { label: '', at: startedAt };
  const closeStep = () => { if (!stepClosed && !stepLabel.startsWith('waiting for ')) input.onTiming?.(stepLabel, Math.max(0, now() - stepAt)); stepClosed = true; };
  const stepSeconds = (ms: number) => `${Math.round(ms / 100) / 10}s`;
  input.onStep?.(stepLabel);
  const imageWait = (reason: string | null) => { if (reason) log.push(`[remote] ${reason}`); hostSteps.setStep(reason ?? stepLabel); input.onStep?.(reason ?? stepLabel); };
  const enterStep = (label: string) => { const at = now(); if (stepLabel) log.push(`[step] ${stepLabel} took ${stepSeconds(at - stepAt)}`); closeStep(); stepClosed = false; stepLabel = label; stepAt = at; hostSteps.setStep(label); input.onStep?.(label); };
  let checkout: Awaited<ReturnType<typeof allocateSessionCheckout>> | null = null;
  const roots = input.temporaryRoots ?? trialTemporaryRoots();
  let home: string | null = null, temporary: string | null = null, place: string | null = null, worktree = '', guarded: string | null = null;
  let env: Record<string, string>, wrapper: string[], unqueued: string[] | undefined, boundary: ReturnType<typeof trialContainerBoundary>, runImage: string | undefined;
  let dependencies: string | null = null, warm: string | null = null, caches = '';
  let localPrepared = false, localDepsReady = false, localBuilt = false;
  const makeGate = () => { let wait: Promise<void> | null = null; return async (fn: () => Promise<void>) => { while (wait) await wait; let done!: () => void; wait = new Promise<void>(resolve => { done = resolve; }); try { await fn(); } finally { wait = null; done(); } }; };
  const slotGate = makeGate(), readyGate = makeGate();
  let localFallbackSlot: HeldSlot | null = null, localFallbackSlotDepth = 0, localFallbackPreviousStep = stepLabel, hostYielded = false;
  // GY-4176: step indices start at 9001 (within 1..9999) so step record files never collide with shard files.
  const firstRemoteStepIndex = 9001, firstStepLaneIndex = 7001;
  let remoteTrial: { host: string; shortHost: string; reading: HostReading; transport: ShardSshSession; session: ReturnType<typeof remoteShardSession>; stepIndex: number } | null = null, trialRunHost = machineName(hostname()), shardTransport: ShardSshSession | undefined; // GY-4839: the tests step's shard transport, closed by the trial too when the step throws before its own end
  const stepLabelFor = (label: string, localOnly = false) => remoteTrial && !localOnly ? `${label} on ${remoteTrial.shortHost}` : label;
  const onRemoteLog = (line: string) => { log.push(line); input.onLog?.(line); };
  const readHostsFor = (transport: ShardSshSession, cores = cpu.cores(), hostsFile?: string) =>
    (named: readonly string[]) => (input.remote?.read ?? ((targets, shared) => readShardHosts(targets, run, cores, shared, hostsFile)))(named, transport);
  const rereadHot = (readHosts: (named: readonly string[]) => Promise<HostReading[]>, initial: readonly HostReading[], eligible?: (reading: HostReading) => boolean) =>
    rereadHotHosts(initial, async named => (await readHosts(named)).slice(1), { delayMs: input.remote?.heatRereadMs, sleep: input.remote?.heatSleep, ...(eligible ? { eligible } : {}), signal });
  const readRemoteHost = async (transport: ShardSshSession, target: string, shortHost: string, extra?: (reading: HostReading) => string | null): Promise<{ reading: HostReading } | { why: string }> => {
    const reading = (await readHostsFor(transport)([target]))[1];
    const why = !reading ? 'away' : !readyHost(reading) ? hostNotReadyReason(reading) : extra?.(reading) ?? null;
    if (!why) return { reading: reading! };
    if (reading && isOverloadedHost(reading)) input.onTiming?.(`placement: skipped ${shortHost} (${overloadedHostReason(reading)})`, 0);
    return { why };
  };
  const openRemoteSession = (transport: ShardSshSession | undefined, hosts: HostReading[], extra: Partial<Parameters<typeof remoteShardSession>[0]> = {}) =>
    remoteShardSession({ root: input.root, sha: input.mergeSha, baseTip: input.baseTip, image: runImage ?? trialImage(), run, deadline, signal, transport, hosts, onWait: imageWait, silenceMs: input.remote?.silenceMs, silencePollMs: input.remote?.silencePollMs, hostsFile: input.remote?.hostsFile,
      withHostStep: (target, body) => hostSteps.run(target, stepLabel, body), ...extra });
  const recordHeat = (kind: 'check' | 'shard', count: number, hosts: string[]) =>
    recordHeatFallback(input.root, { kind, count, at: new Date().toISOString(), hosts }).catch(() => {});
  const gitAt = (cwd: string, args: string[], signal?: AbortSignal) =>
    Promise.resolve(run('git', ['-C', cwd, ...args], { timeoutMs: remaining(), ...(signal ? { signal } : {}) })).then(String);
  const gitRoot = (args: string[], signal?: AbortSignal) => gitAt(input.root, args, signal);
  const gitShowAt = (rev: string, path: string) => gitRoot(['show', `${rev}:${path}`]);
  const gitShow = (path: string) => gitShowAt(input.mergeSha, path);
  const readCheckoutFile = (path: string, fromGit = !localPrepared) => fromGit ? gitShow(path) : readFile(join(worktree, path), 'utf8');
  const resultKeys = (targetFiles: readonly string[]) =>
    localPrepared ? testResultKeys(worktree, targetFiles, dependencies!) : testResultKeysFromGit(input.root, input.mergeSha, targetFiles, dependencies!);
  const initDependencyCache = async (chosenImage: string, withWarm: boolean) => {
    if (!input.caches) return;
    const lockfile = await gitShow('package-lock.json').catch(() => gitShow('pnpm-lock.yaml')).catch(() => null);
    if (lockfile === null) return;
    caches = resolve(input.root, (await gitRoot(['rev-parse', '--git-common-dir'])).trim());
    dependencies = dependencyKey(chosenImage, lockfile);
    if (withWarm) warm = warmDependencies(caches, dependencies);
  };
  // GY-3640: a caching trial runs in its commit's kept built tree (keptBaseBuild), reused by later passes.
  const keptSha = input.caches ? input.mergeSha.toLowerCase() : null;
  const keptEntry = keptSha ? keptBaseBuild(input.base, keptSha) : null;
  let kept: string | null = null, reused = false, releaseKeptLock = async () => {}, releaseKeptUse = async () => {};
  let e2eOverlay: string[] = [], proofOverlay: string[] = [], needsExclusive = false;
  const diffFromE2e = async (cwd: string, paths: readonly string[], filter?: string) => input.e2eFrom && paths.length
    ? (await gitAt(cwd, ['diff', '--name-only', '-z', ...(filter ? [`--diff-filter=${filter}`] : []), input.mergeSha, input.e2eFrom, '--', ...paths])).split('\0').filter(Boolean)
    : [];
  const editedProofFiles = (cwd: string) => diffFromE2e(cwd, input.candidateProofFiles ?? [], 'M');
  const nearCheckoutRoot = () => trialCheckoutRoot(input.checkoutRoots ?? trialCheckoutRoots(), input.minFreeBytes ?? defaultWorktreeRootMinFreeGb * 1e9, input.probe, input.checkoutRoots ? [] : undefined);
  const enterKeptTree = async (): Promise<boolean> => {
    e2eOverlay = input.e2eProofs?.length ? await diffFromE2e(input.root, ['e2e/', 'tests/']) : [];
    proofOverlay = await editedProofFiles(input.root);
    needsExclusive = e2eOverlay.length > 0 || proofOverlay.length > 0;
    let waited = false; const held = await acquireKeptBaseBuild({ base: input.base, sha: keptSha!, entry: keptEntry!, needsExclusive, deadline, now, signal, nearRoot: nearCheckoutRoot, gitAt, gitRoot, onTimeout: detail => timeoutError('install', detail), onWait: () => { if (!waited) { waited = true; input.onStep?.('waiting for base build'); } } });
    if (waited) input.onStep?.(stepLabel);
    if (!held) { needsExclusive = false; e2eOverlay = []; proofOverlay = []; return false; }
    ({ tree: worktree, reused, releaseLock: releaseKeptLock, releaseUse: releaseKeptUse } = held);
    kept = worktree;
    return true;
  };
  const clear = async (directory: string) => {
    if (directory === place) return clearTrialCheckout(directory);
    try { await removeTree(directory); } finally { await rm(tempOwnerMarker(directory), { force: true }).catch(() => {}); }
  };
  // GY-4176: acquire a Lead heavy-job slot only for local-only parts or host-drop fallbacks of a remote trial.
  const withLocalFallbackSlot = async <T>(step: string, part: () => Promise<T>): Promise<T> => {
    if (!input.trialHost) return part();
    const slots = await import('../master/verification-slots.js');
    await slotGate(async () => {
      if (localFallbackSlotDepth > 0) { localFallbackSlotDepth++; return; }
      localFallbackPreviousStep = stepLabel;
      const directory = input.slotsDirectory ?? setting(slots.slotsDirectoryVariable);
      if (directory) {
        localFallbackSlot = input.keepGoing ? await slots.takeIdleSlot(directory, input.localSlot ?? 'builder trial check', setting(slots.projectVariable), signal, undefined,
          { onWait: line => { if (!hostYielded && input.yieldHost) { hostYielded = true; input.yieldHost.release(line); } } }) : await slots.acquireVerificationSlot({
          directory, label: slots.testMergeLabel(input.key ?? input.mergeSha.slice(0, 12)), project: setting(slots.projectVariable), step,
          onWait: () => enterStep(slots.waitStep(directory)),
          signal, drainable: true,
        });
      }
      enterStep(`${step} on this machine`);
      localFallbackSlotDepth++;
    });
    let finished = false;
    try { const result = await (localFallbackSlot ? inheritedVariables.run({ ...inheritedVariables.getStore(), [slots.heldVariable]: '1' }, part) : part()); finished = true; return result; } // a nested heavy job takes no second slot
    finally {
      if (--localFallbackSlotDepth === 0) {
        localFallbackSlot?.release(); localFallbackSlot = null; enterStep(localFallbackPreviousStep);
        // The build machine is taken back only when the run goes on there: not after a host-drop fallback finished it here, a failure or an abort.
        if (hostYielded) { hostYielded = false; if (finished && step !== 'host-drop fallback' && !input.signal?.aborted) await input.yieldHost!.retake(); }
      }
    }
  };
  const runLocalFallback = <T>(build: boolean, step: string, part: () => Promise<T>) =>
    withLocalFallbackSlot(step, async () => { await ensureLocalReady({ build }); return part(); });
  const prepare = async () => {
    if (localPrepared) return;
    checkout ??= await allocateSessionCheckout(input.base, 'trial', input.key ?? 'trial', input.mergeSha, randomUUID());
    worktree = checkout.worktree;
    if (!input.temporaryRoots) await mkdir(durableTemporaryRoot(), { recursive: true }).catch(() => {});
    const root = trialTemporaryRoot(checkout.directory, roots);
    if (root !== checkout.directory) guarded = root;
    temporary = await mkdtemp(join(root, trialTemporaryPrefix)); await chmod(temporary, trialTemporaryMode); await writeTempOwner(temporary);
    home = await mkdtemp(join(root, 'gy-h')); await writeTempOwner(home);
    const { XDG_RUNTIME_DIR: _runtime, DBUS_SESSION_BUS_ADDRESS: _bus, ...hostEnv } = trialEnvironment(input.environment);
    env = { ...hostEnv, ...trialTemporaryVariables(temporary!), ...trialHomeVariables(home, input.environment, true) };
    assertIsolatableHostControlEndpoints({ ...process.env, ...input.environment });
    if (!keptEntry || !await enterKeptTree()) {
      const near = await nearCheckoutRoot();
      if (near) { place = await mkdtemp(join(near, trialCheckoutPrefix)); await writeTempOwner(place); worktree = join(place, 'checkout'); }
      await gitRoot(['worktree', 'add', '--detach', worktree, input.mergeSha], signal);
    }
    localPrepared = true;
  };
  // GY-3275, GY-3420: build repository trial Dockerfile image (base tip, or head when introducing/replacing/gating).
  const image = async (options?: { keepStep?: boolean }): Promise<TrialRun | undefined> => {
    const buildImg = (tip: string) => repositoryTrialImage({ root: input.root, tip, scratch: temporary!, env, run, timeoutMs: remaining(),
      log: line => log.push(line), ...(options?.keepStep ? {} : { onStep: (label: string) => enterStep(label) }) });
    const changed = input.changedFiles.includes(trialDockerfile);
    let own: string | null = null;
    if (changed) {
      try { own = await buildImg(input.mergeSha); }
      catch (error) {
        if (!(error instanceof TrialRepositoryImageError)) throw error;
        log.push(`this head's ${trialDockerfile} does not build: ${error.detail}`);
        enter('build');
        return failBuild([trialDockerfile]);
      }
    }
    const deleted = changed && own === null;
    let imageTip = input.key === gateTrialKey ? input.mergeSha : deleted ? null : input.baseTip ?? null;
    if (imageTip === null && !deleted) imageTip = (await gitRoot(['rev-parse', '--verify', '--quiet', `${input.mergeSha}^1`]).catch(() => '')).trim().toLowerCase() || null;
    let chosen: string | null = null;
    try { chosen = (imageTip ? await buildImg(imageTip) : null) ?? own; }
    catch (error) {
      if (!changed || !(error instanceof TrialRepositoryImageError)) throw error;
      log.push(`the base tip's ${trialDockerfile} does not build and this head replaces it: the trial runs in this head's image`);
      chosen = own;
    }
    await initDependencyCache(chosen ?? trialImage(), true);
    // GY-4226: give concurrent local trials sharing a kept tree their own private .graphyard bind mount.
    const keptOverlays: [string, string][] = kept ? [[await mkdtemp(join(checkout!.directory, 'state-')), join(kept, '.graphyard')]] : [];
    if (kept) await mkdir(join(kept, '.graphyard'), { recursive: true });
    boundary = trialContainerBoundary([checkout!.directory, place, kept, temporary, home], [...trialContainerDependencies(input.root), ...(warm ? [warm] : [])], Date.now() + remaining(), { ...await trialLoad(input.root, input.key === gateTrialKey ? 'gate' : 'merge', cpu.cores(), input.cores ?? availableParallelism()), owner: trialStartOwner(input.root, input.mergeSha) }, chosen ?? undefined, keptOverlays);
    wrapper = boundary(); unqueued = boundary(undefined, false); runImage = chosen ?? undefined;
  };
  const output = (error: unknown) => { const f = error as { stdout?: unknown; stderr?: unknown; message?: string }; return `${typeof f.stdout === 'string' ? f.stdout : ''}${typeof f.stderr === 'string' ? f.stderr : ''}` || String(f.message ?? error); };
  const ending = (error: unknown) => { const f = error as { status?: number | null; signal?: string | null; cause?: unknown }; const cause = f.cause instanceof Error ? f.cause.message : f.cause === undefined ? null : String(f.cause); return `[exit ${f.signal ? `signal ${f.signal}` : `status ${f.status ?? 'unknown'}`}${cause ? `: ${cause}` : ''}]`; };
  const exitCode = (ended: { status: number | null; signal: string | null; cause: unknown }) =>
    ended.cause !== undefined ? -1 : typeof ended.status === 'number' ? ended.status : ended.signal ? 128 + (constants.signals[ended.signal as NodeJS.Signals] ?? 0) : -1;
  type Ended = { ok: boolean; out: string; status: number | null; signal: string | null; cause: unknown };
  const endedOf = (error: unknown, out: string): Ended => {
    const failed = error as { status?: number | null; signal?: string | null; cause?: unknown };
    let status = typeof failed.status === 'number' ? failed.status : null, signal: string | null = failed.signal ?? null;
    if (signal === null && status !== null && status > 128 && status < 160) {
      const name = (Object.entries(constants.signals) as [string, number][]).find(([, value]) => value === status! - 128)?.[0] ?? null;
      if (name) { signal = name; status = null; }
    }
    return { ok: false, out, status, signal, cause: failed.cause };
  };
  const child = async (phase: TrialTimeoutError['phase'], command: string, args: string[], options: { env?: NodeJS.ProcessEnv; entries?: string[]; wrapper?: string[]; imageResent?: boolean } = {}): Promise<Ended> => {
    const entries = options.entries ?? log, cpuBefore = cpu.sample();
    let out: string;
    if (signal?.aborted) throw signal.reason;
    try { out = String(await run(command, args, { group: true, cwd: worktree, env: (options.env ?? env) as Record<string, string>, timeoutMs: remaining(), ...(options.wrapper ?? wrapper ? { wrapper: options.wrapper ?? wrapper } : {}), ...(signal ? { signal } : {}) })); }
    catch (error) {
      const out = output(error), ended = endedOf(error, out);
      const timedOut = isTimedOut(error) || now() >= deadline || repositoryCheckFailure(out).timedOut || /Timed out waiting \d+ms from config\.webServer|file timed out|file timeout/i.test(out);
      cpu.finish(stepLabel, cpuBefore, timedOut, line => entries.push(line));
      if (timedOut && heatWaitSeconds(out) > 60) { entries.push(`$ ${command} ${args.join(' ')}\n${out}`); throw new TrialHeatError(stepLabel, heatWaitSeconds(out)); }
      entries.push(`$ ${command} ${args.join(' ')}\n${out}\n${ending(ended)}`);
      if (isTimedOut(error) || now() >= deadline) throw timeoutError(phase);
      const missing = missingImageFault(out);
      if (missing && !options.imageResent) {
        entries.push(`[rerun] the ${phase} step found ${missing.reason}; provisioning it and running the step once more`);
        await input.ensureTrialImage?.().catch(() => {});
        return child(phase, command, args, { ...options, imageResent: true });
      }
      if (missing) { const reason = `${missing.reason} on ${hostname()}`; await benchHost(localBenchKey, reason, missing.image ? { image: missing.image } : {}).catch(() => {}); throw new TrialHostFaultError(phase, null, reason); }
      const fault = trialContainerFault(out);
      if (fault) throw new TrialHostFaultError(phase, null, fault.slice(fault.indexOf(': ') + 2));
      const denied = nestedSandboxDenied.exec(out.replace(ansiEscape, ''));
      if (denied) throw new TrialSandboxFaultError(phase, denied[0]);
      return ended;
    }
    cpu.finish(stepLabel, cpuBefore, now() >= deadline, line => entries.push(line));
    entries.push(`$ ${command} ${args.join(' ')}\n${out}`);
    if (now() >= deadline) throw timeoutError(phase);
    return remoteEnded({ ok: true, out, status: 0 });
  };
  const hostEnded = (ended: Ended) => !ended.ok && (ended.signal !== null || ended.cause !== undefined);
  const wrapperExecFailed = /^bwrap: execvp (?:node|npm|npx): No such file or directory\s*$/m;
  const toolchainStartFailed = (ended: Ended) => !ended.ok && (() => {
    const diagnostic = ended.out.replace(ansiEscape, '');
    return wrapperExecFailed.test(diagnostic) || /^(?:mise ERROR (?:Config files in .+ are not trusted|No version is set for tool (?:node|npm|npx))\s*$|.*(?:env:|sh:)\s+(?:(?:line )?\d+:\s+)?['‘"]?(?:node|npm|npx)['’"]?:\s+(?:command not found|not found|No such file or directory)\s*$)/m.test(diagnostic);
  })();
  const readOnly = (phase: string, ended: Ended) => {
    if (ended.ok) return;
    const path = readOnlyPath(ended.out), granted = [checkout?.directory ?? null, place, kept, temporary, home].filter((directory): directory is string => !!directory);
    if (path && granted.some(directory => path === directory || path.startsWith(`${directory}/`))) throw new TrialReadOnlyError(phase, path);
  };
  const fetching = async (phase: string, step: () => Promise<Ended>): Promise<Ended> => {
    const first = await step();
    if (first.ok || !networkFaultHost(first.out)) return first;
    log.push(`[rerun] the ${phase} step failed fetching from ${networkFaultHost(first.out)}; running it once more`);
    const again = await step(), host = again.ok ? null : networkFaultHost(again.out);
    if (host) throw new TrialHostFaultError(phase, host);
    return again;
  };
  const runnerFailure = (phase: TrialRunnerError['phase'], ended: Ended, files: string[] = [], finished = 0) =>
    new TrialRunnerError(phase, ended.status, ended.signal, files, finished, failureTail([`${ended.out}\n${ending(ended)}`], runnerDiagnosticTailLength), input.mergeSha, Math.max(0, now() - startedAt));
  const finish = async (build: TrialRun['build'], tests: TrialRun['tests'], runnerExit: number | null = null, groups?: TrialGroup[], logTail?: string, detail?: { failingCase?: string | null; timedOut?: boolean }): Promise<TrialRun> => {
    const last = stepLabel || e2eStep.label, line = stepLabel ? `[step] ${stepLabel} took ${stepSeconds(now() - stepAt)}` : ''; closeStep(); await joined; const closed = enter(); if (line) log.push(line); // GY-4881: the lane run beside is in before the verdict; its own last step wrote its line when it ended
    const failedE2e = e2e.some(entry => entry.failed > 0 || entry.missing || entry.executed === 0);
    const heat = build === 'fail' || tests.failed.length ? heatWaitSeconds(log.join('\n')) : 0;
    if (heat > 60) throw new TrialHeatError(last, heat, build === 'fail' || failedE2e ? [] : tests.failed);
    const cpuLines = trialCpuLines(log);
    return { build, tests, durationMs: Math.max(0, now() - startedAt), logTail: logTail === undefined ? tail() : `${logTail}${line ? `\n${line}` : ''}`, runnerExit, ...(groups ? { groups } : {}), phases: closed, host: remoteTrial?.shortHost ?? trialRunHost, ...(cpuLines.length ? { cpu: cpuLines } : {}),
      ...(detail?.failingCase ? { failingCase: detail.failingCase } : {}), ...(detail?.timedOut ? { timedOut: true } : {}), ...(testCache.cached + testCache.ran ? { testCache } : {}), ...(e2e.length ? { e2e } : {}) };
  };
  const failBuild = (failed: string[] = [], detail?: { failingCase?: string | null; timedOut?: boolean }) =>
    finish('fail', { passed: 0, failed, files: 0 }, null, undefined, undefined, detail);
  const holds = async (path: string) => {
    try { await gitRoot(['cat-file', '-e', `${input.mergeSha}:${path}`]); return true; }
    catch { /* absent, or unreadable: the listing below tells them apart */ }
    let listing: string;
    try { listing = await gitRoot(['ls-tree', '--name-only', input.mergeSha, '--', path]); }
    catch (error) {
      const out = output(error);
      log.push(`$ git ls-tree --name-only ${input.mergeSha} -- ${path}\n${out}\n${ending(error)}`);
      if (isTimedOut(error) || now() >= deadline) throw timeoutError('install');
      const ended = endedOf(error, out);
      throw runnerFailure('install', { ...ended, cause: ended.cause ?? `could not read ${path} from ${input.mergeSha.slice(0, 12)}` });
    }
    return listing.split('\n').some(line => line.trim() === path);
  };
  const remoteEnded = (ended: { ok: boolean; out: string; status: number | null }): Ended => ({ ok: ended.ok, out: ended.out, status: ended.status, signal: null, cause: undefined });
  const remoteStep = async (stepPhase: TrialTimeoutError['phase'], argv: readonly string[], extraEnv?: Record<string, string>, options?: { network?: boolean; timeoutMs?: number }): Promise<Ended> => {
    const active = remoteTrial!;
    const fullArgv = extraEnv && Object.keys(extraEnv).length ? ['/usr/bin/env', ...Object.entries(extraEnv).map(([k, v]) => `${k}=${v}`), ...argv] : argv;
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      try {
        const ended = await active.session.step(active.host, active.stepIndex++, fullArgv, Math.max(1, Math.floor(active.reading.cores)), options);
        log.push(`$ [${active.shortHost}] ${argv.join(' ')}\n${ended.out}`);
        if (ended.verdictError) throw runnerFailure(stepPhase, { ok: false, out: ended.out, status: ended.status, signal: null, cause: ended.verdictError });
        if (now() >= deadline) throw timeoutError(stepPhase);
        return remoteEnded(ended);
      } catch (error) {
        if (error instanceof HostBusyError) { if (now() >= deadline) throw timeoutError(stepPhase); await new Promise(done => setTimeout(done, 250)); continue; }
        if (isTimedOut(error) && options?.timeoutMs !== undefined && now() < deadline) throw error;
        if (isTimedOut(error) || now() >= deadline) throw timeoutError(stepPhase);
        throw error;
      }
    }
  };
  const prepareRemote = async (): Promise<TrialRun | boolean> => {
    const target = input.trialHost!, shortHost = machineName(target);
    enterStep(`checkout on ${shortHost}`);
    const transport = input.remote?.transport ?? shardSshSession(run);
    let session: ReturnType<typeof remoteShardSession> | null = null;
    const closeTransport = () => (session ? session.close() : !input.remote?.transport ? transport.close() : Promise.resolve()).catch(() => {});
    try {
      const checked = await readRemoteHost(transport, target, shortHost, reading => supportsNetworkedE2e(reading.verbs) ? null : 'helper lacks run-e2e:1');
      if ('why' in checked) { log.push(`[remote] trial host ${target} is not ready (${checked.why}); falling back to this machine`); await closeTransport(); return false; }
      if (input.changedFiles.includes(trialDockerfile) || await holds(trialDockerfile)) {
        const imaged = await withLocalFallbackSlot('trial image build', async () => { await prepare(); return image(); });
        if (imaged) { await closeTransport(); return imaged; }
      } else await initDependencyCache(runImage ?? trialImage(), false);
      session = openRemoteSession(transport, [checked.reading], { onLog: onRemoteLog });
      await session.ready(target);
      remoteTrial = { host: target, shortHost, reading: checked.reading, transport, session, stepIndex: firstRemoteStepIndex }; trialRunHost = shortHost;
      return true;
    } catch (error) {
      await closeTransport();
      if (error instanceof HostDroppedError) { log.push(`[remote] trial host ${target} dropped checkout (${error.reason}); falling back to this machine`); return false; }
      throw error;
    }
  };
  const scan = async (): Promise<TrialRun | undefined> => {
    const scanFn = input.secretScan === false ? null : input.secretScan ?? (underTestRunner() ? null : runSecretScan);
    if (!scanFn) return;
    enterStep(stepLabelFor('scan'));
    const badScanStatus = (ended: Ended) => runnerFailure('install', { ...ended, cause: ended.cause ?? (ended.signal ? undefined : `gitleaks exited with status ${ended.status ?? 'unknown'}, not its findings status`) });
    const secretFound = () => { enter('build'); return failBuild(['secret-scan']); };
    if (remoteTrial && scanFn === runSecretScan) {
      const args = secretScanArgv('.', 'gitleaks', await holds(gitleaksIgnorePath), input.baseTip);
      const remote = await remoteStep('install', ['/bin/sh', '-c', 'command -v gitleaks >/dev/null 2>&1 || exit 127; exec "$@"', 'sh', ...args]);
      if (remote.ok) return;
      if (remote.status === 1) return secretFound();
      if (remote.status !== 127) throw badScanStatus(remote);
    }
    const useRoot = !!(remoteTrial && !localPrepared), scanCwd = useRoot ? input.root : worktree;
    const scanned = await scanFn({ worktree: scanCwd, ...(useRoot ? { head: input.mergeSha } : {}), cacheDirectory: secretScanCacheDirectory(input.base), run, timeoutMs: remaining(), ...(input.baseTip ? { baseTip: input.baseTip } : {}) });
    if (!scanned.ok) {
      log.push(`$ ${secretScanArgv(scanCwd, undefined, undefined, input.baseTip, useRoot ? input.mergeSha : 'HEAD').join(' ')}\n${scanned.detail}`);
      if (scanned.unavailable) throw runnerFailure('install', { ok: false, out: scanned.detail, status: null, signal: null, cause: scanned.detail });
      if (scanned.execution) {
        if (scanned.execution.timedOut || now() >= deadline) throw timeoutError('install');
        throw badScanStatus(endedOf(scanned.execution, scanned.detail));
      }
      return secretFound();
    }
  };
  let packageScripts: Record<string, unknown> | undefined;
  let nodePackage = false;
  let manager: PackageManager = { name: 'npm' };
  let affected: string[] | null = null;
  const cachedPnpmBin = (version: string): string | null => {
    for (const cache of [env.npm_config_cache, ...(input.run ? [input.environment?.npm_config_cache] : [])]) {
      if (!cache) continue;
      const npx = join(cache, '_npx');
      try {
        for (const entry of readdirSync(npx)) {
          const bin = join(npx, entry, 'node_modules', '.bin', 'pnpm');
          const pkg = join(npx, entry, 'node_modules', 'pnpm', 'package.json');
          if (existsSync(bin) && existsSync(pkg) && JSON.parse(readFileSync(pkg, 'utf8')).version === version) return bin;
        }
      } catch { /* cache missing or unreadable */ }
    }
    return null;
  };
  const resolvePnpmArgv = (argv: readonly string[], baseEnv: NodeJS.ProcessEnv = env, allowTurbo = false) => {
    if (manager.name === 'pnpm' && argv[0] === 'npm' && argv[1] === 'exec' && argv[2] === '--yes' && argv[3] === '--' && argv[4] === `pnpm@${manager.version}`) {
      const cached = cachedPnpmBin(manager.version);
      if (cached) {
        const rest = argv.slice(5), nextEnv = { ...baseEnv, PATH: `${dirname(cached)}${delimiter}${baseEnv.PATH}` };
        const turboBin = allowTurbo && rest[0] === 'exec' && rest[1] === 'turbo' ? join(worktree, 'node_modules', '.bin', 'turbo') : null;
        return turboBin && existsSync(turboBin) ? { command: turboBin, args: rest.slice(2), env: nextEnv } : { command: cached, args: rest, env: nextEnv };
      }
    }
    return { command: argv[0]!, args: argv.slice(1), env: baseEnv };
  };
  const affectedFromGit = async () => {
    const yaml = await gitShow('pnpm-workspace.yaml').catch(() => '');
    const tree = (await gitRoot(['ls-tree', '-r', '--name-only', input.mergeSha]).catch(() => '')).split('\n').filter(f => f === 'package.json' || f.endsWith('/package.json'));
    let pkgDirs: string[] = [];
    const manifests = new Map<string, Record<string, unknown>>();
    const initial = affectedPackagesFrom(input.changedFiles, yaml, patterns => {
      const pos = patterns.filter(p => !p.startsWith('!')).map(p => `${p.replace(/\/+$/, '')}/package.json`);
      const neg = ['**/node_modules/**', ...patterns.filter(p => p.startsWith('!')).map(p => `${p.slice(1).replace(/\/+$/, '')}/package.json`)];
      return (pkgDirs = tree.filter(f => pos.some(p => matchesGlob(f, p)) && !neg.some(n => matchesGlob(f, n))).map(dirname));
    }, dir => manifests.get(dir) ?? {});
    if (!pkgDirs.length) return initial;
    await Promise.all(pkgDirs.map(async dir => { try { manifests.set(dir, JSON.parse(await gitShow(`${dir}/package.json`)) ?? {}); } catch { manifests.set(dir, {}); } }));
    return affectedPackagesFrom(input.changedFiles, yaml, () => pkgDirs, dir => manifests.get(dir) ?? {});
  };
  const installAndBuild = async (options: { remote?: boolean; build?: boolean; keepStep?: boolean } = {}): Promise<TrialRun | undefined> => {
    const remote = !!options.remote, wantBuild = options.build !== false, keepStep = !!options.keepStep;
    const runStep = async (stepPhase: 'install' | 'build', argv: readonly string[], baseEnv: NodeJS.ProcessEnv, allowTurbo = false) => {
      const ran = await fetching(stepPhase, remote
        ? () => remoteStep(stepPhase, argv, undefined, { network: true })
        : () => { const resolved = resolvePnpmArgv(argv, baseEnv, allowTurbo); return child(stepPhase, resolved.command, resolved.args, { env: resolved.env }); });
      if (!remote) {
        if (hostEnded(ran) || toolchainStartFailed(ran)) throw runnerFailure(stepPhase, ran);
        readOnly(stepPhase, ran);
      }
      if (!ran.ok) return failBuild([], { failingCase: buildStepFailure(`the ${stepPhase} step ${argv.join(' ')}`, ran).failingStep });
    };
    if (remote || !localDepsReady) {
      if (!keepStep) enterStep(stepLabelFor('install', !remote));
      nodePackage = await holds('package.json');
      if (nodePackage) {
        const manifest = await readCheckoutFile('package.json', remote).catch(() => undefined);
        manager = remote
          ? packageManagerFrom({ pnpmLock: await holds('pnpm-lock.yaml'), workspace: await holds('pnpm-workspace.yaml'), turboJson: await holds('turbo.json'), manifest })
          : packageManager(worktree);
        if (manager.name === 'pnpm' && manager.workspace) {
          const selected = remote ? await affectedFromGit() : affectedPackages(worktree, input.changedFiles);
          log.push(`affected packages: ${selected.summary}`);
          affected = selected.packages;
        }
        const scriptsParsed = () => { try { packageScripts = manifest === undefined ? undefined : JSON.parse(manifest)?.scripts; return true; } catch { enter('build'); return false; } };
        if (remote && !scriptsParsed()) return failBuild();
        if (!remote) env = { ...env, PATH: (await pinnedNodePath(worktree, env.PATH, async (command, args) => { const ran = await child('install', command, args, { env: npmCiEnvironment(env) }); if (!ran.ok) throw runnerFailure('install', ran); return ran.out; }))! };
        if (!remote && reused) {
          log.push(`build of ${input.mergeSha.slice(0, 12)} reused: an earlier pass already built this commit`);
          if (!keepStep) { enter('build'); enterStep('build: reused'); }
          localBuilt = true;
        } else {
          const hasNpmLock = manager.name === 'npm' && await holds('package-lock.json');
          let skippedLocal = false;
          if (!remote && manager.name === 'npm') {
            const lockfile = (dir: string) => readFile(join(dir, 'package-lock.json'), 'utf8').catch(() => null);
            const [own, merged] = await Promise.all([lockfile(input.root), lockfile(worktree)]);
            if (!kept && existsSync(join(input.root, 'node_modules')) && own !== null && own === merged) { await symlink(join(input.root, 'node_modules'), join(worktree, 'node_modules')); skippedLocal = true; }
            else if (warm) {
              await (kept ? cp(warm, join(worktree, 'node_modules'), { recursive: true, verbatimSymlinks: true }) : symlink(warm, join(worktree, 'node_modules')));
              log.push(`dependency image ${dependencies!.slice(0, 12)} reused: the same trial image and lockfile installed before, so nothing is installed`);
              skippedLocal = true;
            }
          }
          if (remote && hasNpmLock) log.push('dependency image reused in warm image');
          else if (!skippedLocal && (manager.name === 'pnpm' || hasNpmLock)) {
            const failed = await runStep('install', installArgv(manager), npmCiEnvironment(env));
            if (failed) return failed;
            if (!remote && manager.name === 'npm' && dependencies) {
              await commitDependencies(caches, dependencies, join(worktree, 'node_modules'))
                .then(() => log.push(`dependency image ${dependencies!.slice(0, 12)} committed for later trials with the same trial image and lockfile`),
                  error => log.push(`the dependency image was not committed (the next trial installs again): ${errorMessage(error)}`));
            }
          }
        }
        if (!remote && !scriptsParsed()) return failBuild();
      }
      if (!remote) localDepsReady = true;
    }
    if (!wantBuild || (!remote && localBuilt)) return;
    if (nodePackage && (remote || !reused)) {
      const declaredBuild = declaredBuildArgvFromText(await readCheckoutFile('graphyard.json', remote).catch(() => null), manager);
      const argv = declaredBuild ?? buildArgv(manager, !remote && kept ? null : affected);
      if (argv && (declaredBuild || packageScripts === undefined || packageScripts?.build || (manager.name === 'pnpm' && manager.workspace))) {
        if (!keepStep) { enter('build'); enterStep(stepLabelFor('build', !remote)); }
        const failed = await runStep('build', argv, env, true);
        if (failed) return failed;
      }
    }
    if (!remote) {
      if (kept && !reused) { await writeFile(keptBaseBuildMarker(keptEntry!), `${new Date().toISOString()}\n`).catch(() => {}); if (!needsExclusive) await releaseKeptLock(); }
      localBuilt = true;
    }
  };
  const ensureLocalReady = async (options?: { build?: boolean }) => {
    const wantBuild = options?.build !== false;
    if (localDepsReady && (!wantBuild || localBuilt)) return;
    await readyGate(async () => {
      if (localDepsReady && (!wantBuild || localBuilt)) return;
      const keepStep = remoteTrial !== null;
      await prepare();
      if (!boundary) await image({ keepStep });
      await installAndBuild({ remote: false, build: wantBuild, keepStep });
    });
  };
  const finishTests = async (...verdict: Parameters<typeof finish>) => {
    if (input.countProofs) {
      const proofGit: ChildRun = (command, args) => run(command, args, { timeoutMs: remaining() });
      const reports = new Map<string, string>();
      await input.countProofs(remoteTrial ? {
        root: input.root, rev: input.mergeSha, scratch: '/tmp', git: proofGit,
        readReport: async report => reports.get(report) ?? null,
        runner: async (command, args) => {
          enterStep(stepLabelFor('tests: proof runner'));
          const reportArg = args.find(arg => arg.startsWith('--outputFile=') || arg.startsWith('--junitxml='));
          const reportPath = reportArg ? reportArg.slice(reportArg.indexOf('=') + 1) : '';
          const marker = `GY-PROOF-REPORT-${randomUUID()}`, start = `---${marker}-START---`, end = `---${marker}-END---`;
          const script = 'report="$1"; start="$2"; end="$3"; shift 3; if [ -n "$report" ]; then rm -f "$report"; fi; "$@"; status=$?; if [ -n "$report" ] && [ -f "$report" ]; then printf "\\n%s\\n" "$start"; cat "$report"; printf "\\n%s\\n" "$end"; fi; exit "$status"';
          const ran = await remoteStep('tests', ['/bin/sh', '-c', script, 'sh', reportPath, start, end, command, ...args]);
          if (reportPath) {
            const from = ran.out.indexOf(`${start}\n`), to = from >= 0 ? ran.out.indexOf(`\n${end}`, from + start.length + 1) : -1;
            if (from >= 0 && to >= 0) reports.set(reportPath, ran.out.slice(from + start.length + 1, to));
          }
        },
      } : {
        root: worktree, scratch: temporary!, git: proofGit,
        runner: async (command, args) => { enterStep('tests: proof runner'); const ran = await child('tests', command, args); if (hostEnded(ran)) throw runnerFailure('tests', ran); },
      });
    }
    return finish(...verdict);
  };
  // GY-3209: run a check beside its declared Compose services, tearing the project down afterwards.
  const withServices = async <T>(check: RepositoryTrialCheck, body: () => Promise<T>): Promise<T | { services: string }> => {
    if (!check.services?.length) return body();
    enterStep(`services: ${check.check}`);
    let started: CheckServices;
    try { started = await (input.services ?? startCheckServices)({ checkout: worktree, services: check.services, scratch: temporary!, env, key: input.key ?? 'trial', timeoutMs: remaining() }); }
    catch (error) {
      const fault = await networkPoolFault(error, env);
      if (fault) throw fault;
      const why = `the services of check ${check.check} did not start: ${errorMessage(error)}`;
      log.push(why);
      return { services: why };
    }
    const outer = { env, wrapper };
    try {
      env = { ...env, ...checkServiceVariables(check.services) };
      wrapper = boundary(started.network);
      const [command, ...args] = tcpAcceptProbe(check.services.map(({ service, port }) => ({ host: service, port })), Math.min(120_000, remaining()));
      const ready = await child('tests', command!, args);
      if (hostEnded(ready)) throw runnerFailure('tests', ready);
      if (!ready.ok) return { services: `the services of check ${check.check} accepted no TCP connection: ${ready.out.trim().slice(-300)}` };
      return await body();
    } finally { ({ env, wrapper } = outer); await started.close(); }
  };
  const remoteTrialReady = async (checkLabel: string): Promise<boolean> => {
    if (!remoteTrial) return false;
    const checked = await readRemoteHost(remoteTrial.transport, remoteTrial.host, remoteTrial.shortHost);
    if ('why' in checked) { log.push(`[remote] check ${checkLabel} runs on this machine: ${remoteTrial.host} is ${checked.why}`); return false; }
    remoteTrial.reading = checked.reading;
    return true;
  };
  // GY-3645: run a Compose-service check without selection whole on a ready compute host, else fall back locally.
  const onHost = async (check: RepositoryTrialCheck): Promise<Ended | null> => {
    const here = (reason: string, from: readonly string[] = []) => {
      log.push(`[remote] check ${check.check} runs on this machine: ${reason}`);
      for (const host of from) input.onHostCheck?.({ check: check.check, host, fallback: reason.slice(0, 500) });
      return null;
    };
    const runCheckOnHost = async (session: ReturnType<typeof remoteShardSession>, hostName: string, stepHost: string, hostCores: number): Promise<Ended | null> => {
      try {
        enterStep(`tests: ${check.check} on ${stepHost}`);
        const services = check.services!.map(({ service, port }) => ({ service, port }));
        const probe = tcpAcceptProbe(services.map(({ service, port }) => ({ host: service, port })), 120_000);
        const ended = await session.check(hostName, { file: check.services![0]!.file, services, cpus: Math.max(1, hostCores),
          argv: ['/bin/sh', '-c', `${probe.map(shellQuote).join(' ')} && exec ${check.argv.map(shellQuote).join(' ')}`] });
        input.onHostCheck?.({ check: check.check, host: hostName });
        for (const { step, ms } of ended.steps) input.onTiming?.(`${step}: ${check.check} on ${hostName}`, ms);
        log.push(`[remote] check ${check.check} ran on ${hostName}: ${ended.steps.map(({ step, ms }) => `${step} ${stepSeconds(ms)}`).join(', ')}`, `$ [${hostName}] ${check.argv.join(' ')}\n${ended.out}`);
        return remoteEnded({ ok: ended.status === 0, out: ended.out, status: ended.status });
      } catch (error) {
        if (error instanceof HostDroppedError) { if (/CPU sensor|too hot/i.test(error.reason)) await recordHeat('check', 1, [error.host]); return here(error.message, [error.host]); }
        if (isTimedOut(error)) throw timeoutError('tests');
        throw error;
      }
    };
    if (remoteTrial?.reading.compose) return await remoteTrialReady(check.check) ? runCheckOnHost(remoteTrial.session, remoteTrial.host, remoteTrial.shortHost, remoteTrial.reading.cores) : null;
    const hosts = input.remote?.hosts ?? await shardHosts();
    if (!hosts.length) return here('no compute host is added');
    const transport = input.remote?.transport ?? shardSshSession(run);
    let session: ReturnType<typeof remoteShardSession> | null = null;
    try {
      const readHosts = readHostsFor(transport);
      const readings = await rereadHot(readHosts, (await readHosts(hosts)).slice(1), reading => Boolean(reading.compose));
      session = openRemoteSession(transport, readings, { onLog: onRemoteLog });
      const host = readings.filter(reading => readyHost(reading) && reading.compose)
        .sort((a, b) => Number(supportsCheckImages(b.verbs)) - Number(supportsCheckImages(a.verbs)) || realFreeCores(b) - realFreeCores(a))[0];
      if (!host) {
        const hotHosts = readings.filter(reading => !reading.away && reading.compose && !underHeatLimit(reading)).map(reading => reading.name);
        if (hotHosts.length) await recordHeat('check', 1, hotHosts);
        return here(`no host is ready (${readings.map(reading => `${reading.name}: ${reading.away ? reading.reason ?? 'away' : !reading.compose ? 'no Docker Compose plugin: install docker-compose-plugin there' : isOverloadedHost(reading) ? overloadedHostReason(reading) : reading.reason ?? 'too hot'}`).join('; ')})`, readings.map(reading => reading.name));
      }
      return await runCheckOnHost(session, host.name, host.name, host.cores);
    } finally { await (session ? session.close() : transport.close()); }
  };
  const onThisMachine = input.localSlot ? (await import('../master/verification-slots.js')).sharedHeavyJob(input.localSlot, { strictOnly: true, step: 'local-only tests' }) : <T>(part: () => Promise<T>) => part();
  const withRestoredOverlay = async <T>(files: readonly string[], releaseLock: boolean, body: () => Promise<T>): Promise<T> => {
    if (!files.length) return body();
    await ensureLocalReady({ build: true });
    await gitAt(worktree, ['restore', '--source', input.e2eFrom!, '--staged', '--worktree', '--', ...files]);
    try { return await body(); }
    finally {
      try { await gitAt(worktree, ['restore', '--source', input.mergeSha, '--staged', '--worktree', '--', ...files]); }
      finally { if (releaseLock) await releaseKeptLock(); }
    }
  };
  const runChecks = async (checks: RepositoryTrialCheck[]): Promise<TrialRun> => {
    const cases = async () => { if (input.e2eProofs?.length && !e2eDone) { enter('tests'); enterStep(stepLabelFor('tests: e2e')); e2eStep = { label: stepLabel, at: stepAt };
      const overlay = kept ? e2eOverlay : await diffFromE2e(localPrepared ? worktree : input.root, ['e2e/', 'tests/']), cpuBefore = cpu.sample();
      const here = (proofs: readonly string[], stepHosts?: Parameters<typeof containerTrialE2e>[0]['stepHosts']) => !proofs.length ? Promise.resolve([]) : runLocalFallback(true, input.e2eFrom ? 'reproduce on base' : 'local-only e2e', () => containerTrialE2e({
        worktree, mergeSha: input.mergeSha, proofs, env: input.keepGoing ? { ...env, GRAPHYARD_E2E_KEEP_GOING: '1' } : env, wrapper: boundary.e2e(), origins: input.e2eOrigins,
        networkWrapper: boundary.e2e, runDirectory: input.runDirectory, scratch: temporary ?? checkout!.directory, budgetMs: remaining(), run, log: line => log.push(line), silenceMs: input.e2eSilenceMs, signal, stepHosts,
      }).catch(async error => { throw await networkPoolFault(error, env) ?? error; }));
      // GY-4951: smoke runs here and hands its independent command steps to the ready build machines' lanes, a step slot per four free cores there; a machine with fewer than four free cores gets no lane.
      const hereOnLanes = async (proofs: readonly string[], hosts: readonly string[]) => {
        const ownTransport = !input.remote?.transport, transport = input.remote?.transport ?? shardSshSession(run);
        let session: ReturnType<typeof remoteShardSession> | null = null, index = firstStepLaneIndex;
        try {
          // A machine that cannot be read or prepared gets no lane; smoke runs here all the same.
          const readings = (await readHostsFor(transport)(hosts).catch(error => { log.push(`[remote] smoke steps stay on this machine: ${errorMessage(error)}`); return []; }))
            .slice(1).filter(reading => readyHost(reading) && realFreeCores(reading) >= 4);
          session = openRemoteSession(transport, readings, { onLog: onRemoteLog });
          const opened = session;
          const prepared = (await Promise.all(readings.map(reading => opened.ready(reading.name).then(() => reading, error => { log.push(`[remote] ${reading.name} takes no smoke steps: ${errorMessage(error)}`); return null; })))).filter(reading => reading !== null);
          return await here(proofs, prepared.map(reading => ({ name: reading.name, slots: Math.floor(realFreeCores(reading) / 4), step: async (command: string, timeoutMs: number) => {
            const ended = await opened.step(reading.name, index++, ['sh', '-c', `VITEST_MAX_WORKERS=4 timeout -s KILL ${Math.max(1, Math.ceil(timeoutMs / 1000))} sh -c ${shellQuote(command)}`], 4);
            return { code: ended.status, output: ended.out, timedOut: ended.status === 124 || ended.status === 137 };
          } })));
        } finally { await (session ? session.close() : ownTransport ? transport.close() : Promise.resolve()).catch(() => {}); }
      };
      const runE2e = () => withRestoredOverlay(overlay, needsExclusive && !proofOverlay.length, async () => {
        const hosts = overlay.length ? [] : remoteTrial ? [remoteTrial.host] : (input.remote?.hosts ?? await shardHosts());
        const hostable: string[] = [], stay: string[] = [];
        for (const proof of hosts.length ? input.e2eProofs! : []) (await hostableTrialCase(worktree, proof.slice(4), localPrepared ? undefined : gitShow) ? hostable : stay).push(proof);
        const laned = !remoteTrial && hostable.includes(smokeProof) ? hostable.splice(hostable.indexOf(smokeProof), 1) : [];
        if (!hostable.length && !laned.length) return await here(input.e2eProofs!);
        const [remote, local] = await Promise.all([
          !hostable.length ? Promise.resolve({ cases: [], here: [], faults: [] }) : trialE2eOnHosts({ root: input.root, commit: input.mergeSha, baseTip: input.baseTip, proofs: hostable, withHostStep: (target, body) => hostSteps.run(target, `tests: e2e on ${machineName(target)}`, body), run, deadline, image: runImage, hosts, keepGoing: input.keepGoing, read: input.remote?.read, heatRereadMs: input.remote?.heatRereadMs, heatSleep: input.remote?.heatSleep, signal, onLog: onRemoteLog })
            .catch(error => { log.push(`[remote] e2e cases run on this machine: ${errorMessage(error)}`); return { cases: [], here: hostable, faults: [] }; }),
          here(stay),
        ]);
        // Local-only cases stay off the lanes; smoke runs after them, so one served head at a time.
        if (laned.length) local.push(...await hereOnLanes(laned, hosts));
        e2eShare = { cases: input.e2eProofs!.length, remote: remote.cases.length };
        for (const entry of remote.cases) log.push(`[remote] ${entry.proof} ran on ${entry.host}`);
        for (const fault of remote.faults) log.push(`[remote] host fault: ${fault}; it runs on this machine`);
        if (signal?.aborted) throw signal.reason; else local.push(...await here(remote.here));
        const order = new Map(input.e2eProofs!.map((proof, index) => [proof, index]));
        return [...remote.cases, ...local].sort((a, b) => (order.get(a.proof) ?? 0) - (order.get(b.proof) ?? 0));
      });
      const ran = overlay.length ? await withLocalFallbackSlot('reproduce on base', runE2e) : await runE2e();
      const failures = ran.filter(entry => entry.failed);
      if (!ran.length || ran.some(entry => !entry.host)) cpu.finish(e2eStep.label, cpuBefore, failures.length > 0 && failures.every(entry => /timed?\s*out|did not answer .* within \d+s|timeout/i.test(entry.failingStep ?? '')), line => log.push(line));
      const host = ran.find(entry => entry.hostFailure);
      if (host && !ran.some(entry => entry.executed && entry.failed)) throw runnerFailure('tests', { ok: false, out: '', status: null, signal: null, cause: `e2e case ${host.case}: ${host.failingStep}` });
      e2e.push(...ran.filter(entry => !entry.hostFailure).map(entry => entry.failingStep ? { ...entry, failingStep: entry.failingStep.slice(0, input.keepGoing ? 8000 : 2000) } : entry));
      e2eDone = true;
    } };
    const sweep = async () => { const edited = kept ? proofOverlay : await editedProofFiles(localPrepared ? worktree : input.root); return !edited.length ? testChecks(checks) : withLocalFallbackSlot('reproduce on base', () => withRestoredOverlay(edited, needsExclusive, () => testChecks(checks, true))); };
    // GY-4881: the batch gate's trial runs its e2e cases lane beside its test checks — the browser suite, the selection and the sweep, in their order — so the gate takes about the longer lane, not their sum. The first lane to fail ends the other and is the attempt's own failure; a reproduce run, a trial host or a Compose check keeps the lanes one after the other, as every merge trial does.
    if (input.key !== gateTrialKey || !input.e2eProofs?.length || e2eDone || input.e2eFrom || input.trialHost || checks.some(check => check.services?.length)) return cases().then(sweep);
    const stop = new AbortController(); signal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const running = cases(); stepLabel = ''; stepClosed = true; let first: { error: unknown } | undefined;
    const watched = <T>(lane: Promise<T>): Promise<{ run: T } | { error: unknown }> => lane.then(run => ({ run }), (error: unknown) => { if (!first) { first = { error }; stop.abort(error); } return { error }; });
    const e2eLane = watched(running.finally(() => { log.push(`[step] ${e2eStep.label} took ${stepSeconds(now() - e2eStep.at)}`); input.onTiming?.(e2eStep.label, Math.max(0, now() - e2eStep.at)); })); joined = e2eLane.then(() => undefined);
    const [, swept] = await Promise.all([e2eLane, watched(sweep())]); if (first) throw first.error; if ('error' in swept) throw swept.error; return swept.run;
  };
  const testChecks = async (checks: RepositoryTrialCheck[], localOnly = false): Promise<TrialRun> => {
    if (!checks.length) {
      if (!nodePackage) return finishTests('pass', { passed: 0, failed: [], files: 0 });
      enter('tests');
      log.push(noTestCheckConfigured);
      return finishTests('pass', { passed: 0, failed: [noTestCheckConfigured], files: 0 });
    }
    enter('tests');
    const failed: string[] = [], groups: TrialGroup[] = [], checkResults: Record<string, 'pass' | 'fail'> = {};
    let passed = 0, files = 0, runnerExit: number | null = 0, detail: { failingCase?: string | null; timedOut?: boolean } | undefined, slowest: { file: string; durationMs: number } | undefined, failingOutputs: string[] = [];
    const requestedChecks = new Set((input.checkProofs ?? []).map(proof => proof.slice('check:'.length))), boundFiles = input.files ?? input.changedFiles;
    const withMeta = (verdict: TrialRun): TrialRun => ({ ...verdict, ...(slowest ? { slowest } : {}), ...(Object.keys(checkResults).length ? { checks: checkResults } : {}) });
    const covers = (check: RepositoryTrialCheck) => !!check.selection && boundFiles.some(file => new RegExp(check.selection!.pattern).test(file));
    const viaRunner = (boundFiles.length > 0 || input.boundOnly === 'tests') && !checks.some(covers);
    const failServices = (name: string, why: string) => { checkResults[name] = 'fail'; failed.push(name); detail = { failingCase: why }; runnerExit = null; };
    for (const check of checks) {
      if (check.paths && !touchesPaths(input.changedFiles, check.paths) && !requestedChecks.has(check.check)) continue;
      if (input.boundOnly && !requestedChecks.has(check.check) && !covers(check) && !(viaRunner && !check.selection && (check.check === 'test' || check.argv.includes('test')))) continue;
      if (check.selection) {
        const selected = await withServices(check, () => runSelected(check, localOnly));
        if ('services' in selected) { failServices(check.check, selected.services); break; }
        passed += selected.tests.passed; files += selected.tests.files;
        failed.push(...selected.tests.failed); groups.push(...(selected.groups ?? []));
        runnerExit = selected.runnerExit ?? null;
        if (selected.slowest && selected.slowest.durationMs > (slowest?.durationMs ?? -1)) slowest = selected.slowest;
        checkResults[check.check] = selected.tests.failed.length ? 'fail' : 'pass';
        if (selected.tests.failed.length) { if (!input.keepGoing) return withMeta(await finishTests('pass', { passed, failed, files }, runnerExit, groups, selected.logTail)); failingOutputs.push(selected.logTail); }
        continue;
      }
      files++;
      const useRemoteCheck = !localOnly && !!remoteTrial && !check.services?.length && await remoteTrialReady(check.check);
      enterStep(stepLabelFor(`tests: ${check.check}`, localOnly || !useRemoteCheck));
      const ran = useRemoteCheck
        ? await remoteStep('tests', check.argv, undefined, { network: true })
        : (!localOnly && check.services?.length ? await onHost(check) : null) ?? await runLocalFallback(true, input.e2eFrom ? 'reproduce on base' : `local-only check ${check.check}`, () => withServices(check, () => onThisMachine(() => child('tests', check.argv[0]!, check.argv.slice(1)))));
      if ('services' in ran) { failServices(check.check, ran.services); break; }
      if (hostEnded(ran)) throw runnerFailure('tests', ran);
      if (!ran.ok) {
        checkResults[check.check] = 'fail';
        const parsed = repositoryCheckFailure(ran.out);
        failed.push(...(parsed.files.length ? parsed.files : [check.check]));
        detail ??= { failingCase: parsed.firstCase, timedOut: parsed.timedOut };
        failingOutputs.push(log.at(-1)!); runnerExit = exitCode(ran);
        if (!input.keepGoing) break; else continue;
      }
      checkResults[check.check] = 'pass'; passed++;
    }
    const logTail = failingOutputs.length && log.join('\n').length > tailLength ? failureTail(failingOutputs, tailLength * (input.keepGoing ? failingOutputs.length : 1)) : tail();
    return withMeta(await finishTests('pass', { passed, failed, files }, runnerExit, groups.length ? groups : undefined, logTail, detail));
  };
  const runSelected = async (check: RepositoryTrialCheck, localOnly = false): Promise<Pick<TrialRun, 'tests' | 'runnerExit' | 'groups' | 'logTail' | 'slowest'>> => {
    const result = (tests: TrialRun['tests'], runnerExit: number | null = null, groups?: TrialGroup[], logTail = tail()) => ({ tests, runnerExit, groups, logTail });
    const strategy = check.selection!, selector = checkCommandArgv(strategy.command)!, pattern = new RegExp(strategy.pattern);
    const select = async () => {
      const selectorArgs = selector.slice(1);
      const selectorIndex = input.baseTip && !input.selectorApproved ? selectorArgs.findIndex(arg => !arg.startsWith('-') && /\.(?:[cm]?js|ts)$/.test(arg)) : -1;
      const selectorScript = selectorIndex >= 0 ? selectorArgs[selectorIndex] : undefined;
      const narrow = input.key !== gateTrialKey && !input.rerun;
      const selectionEnv = input.baseTip ? { GRAPHYARD_SELECTION_BASE: input.baseTip, ...(narrow ? { GRAPHYARD_SELECTION_IMPORTERS: '1' } : {}) } : undefined;
      let baseSelectorCache: string | null | undefined;
      const readBaseSelector = async () => baseSelectorCache !== undefined ? baseSelectorCache : (baseSelectorCache = await gitShowAt(input.baseTip!, selectorScript!).catch(() => null));
      const runSelectorRemotely = !!remoteTrial && !localOnly && !(selectorScript && await (async () => {
        const baseSelector = await readBaseSelector();
        return baseSelector !== null && await gitShow(selectorScript).catch(() => null) !== baseSelector;
      })());
      const runSelectionLocally = (reason: string) => runLocalFallback(false, reason, async () => {
        let selectorDirectory: string | null = null;
        const baseSelector = selectorScript ? await readBaseSelector() : null;
        if (selectorScript && baseSelector !== null) {
          const segments = selectorScript.split('/').filter(part => part && part !== '.');
          let safeInTree = segments.length > 0;
          for (let depth = 1; safeInTree && depth <= segments.length; depth++) {
            const info = await lstat(join(worktree, ...segments.slice(0, depth))).catch(() => null);
            safeInTree = !!info && !info.isSymbolicLink() && (depth < segments.length ? info.isDirectory() : info.isFile());
          }
          if (!(safeInTree && await readFile(join(worktree, ...segments), 'utf8').catch(() => null) === baseSelector)) {
            selectorDirectory = await mkdtemp(join(temporary!, 'selector-'));
            for (let depth = 0; depth < segments.length; depth++) {
              const sourceDirectory = join(worktree, ...segments.slice(0, depth)), targetDirectory = join(selectorDirectory, ...segments.slice(0, depth));
              await mkdir(targetDirectory, { recursive: true });
              if ((await lstat(sourceDirectory).catch(() => null))?.isDirectory()) for (const entry of await readdir(sourceDirectory).catch(() => [] as string[])) if (entry !== segments[depth]) await symlink(join(sourceDirectory, entry), join(targetDirectory, entry));
            }
            await writeFile(selectorArgs[selectorIndex] = join(selectorDirectory, ...segments), baseSelector, 'utf8');
          }
        }
        try { return await child('selection', selector[0]!, [...selectorArgs, ...input.changedFiles], selectionEnv ? { wrapper: unqueued, env: { ...env, ...selectionEnv } } : { wrapper: unqueued }); }
        finally { if (selectorDirectory) await rm(selectorDirectory, { recursive: true, force: true }).catch(() => {}); }
      });
      const selectionTimeoutMs = input.remote?.selectionTimeoutMs ?? remoteSelectionTimeoutMs;
      const selection = runSelectorRemotely
        ? await remoteStep('selection', [selector[0]!, ...selectorArgs, ...input.changedFiles], selectionEnv, { network: true, timeoutMs: selectionTimeoutMs }).catch(error => {
            if (!isTimedOut(error) || now() >= deadline) throw error;
            const { stdout, stderr } = error as { stdout?: unknown; stderr?: unknown }, hostOut = `${typeof stdout === 'string' ? stdout : ''}${typeof stderr === 'string' ? stderr : ''}`.trim().slice(-1000);
            onRemoteLog(`[remote] selection on ${remoteTrial!.shortHost} did not finish within ${Math.max(1, Math.round(selectionTimeoutMs / 1000))}s; falling back to local selection${hostOut ? ` — last output:\n${hostOut}` : ' (no output)'}`);
            return runSelectionLocally('selection fallback');
          })
        : await runSelectionLocally(input.e2eFrom ? 'reproduce on base' : 'local-only selection');
      if (hostEnded(selection)) throw runnerFailure('selection', selection);
      if (!selection.ok) return null;
      let selected = selection.out.split('\n').map(line => line.trim()).filter(line => pattern.test(line));
      const cached = dependencies ? cachedPasses(caches, resultKeys(selected)) : new Set<string>();
      if (cached.size) { log.push(`test-result cache: ${cached.size} file(s) passed in an earlier trial with the same content, imports and dependencies, so they are not run again: ${[...cached].join(', ')}`); selected = selected.filter(file => !cached.has(file)); }
      return { selected, cached };
    };
    const given = input.files?.filter(file => pattern.test(file));
    const reruns = given && (given.length || !input.files!.length);
    let chosen = reruns ? { selected: given, cached: new Set<string>() } : input.selections?.get(check.check);
    if (!chosen) {
      enter('selection'); enterStep(stepLabelFor('selection'));
      chosen = await select() ?? undefined;
      if (!chosen) return result({ passed: 0, failed: [strategy.command], files: 0 });
      input.selections?.set(check.check, chosen);
    }
    const { selected, cached } = chosen;
    let files = selected;
    try { if (input.selectFiles && !reruns) files = await input.selectFiles(selected, remaining()); }
    catch (error) { if (isTimedOut(error)) throw timeoutError('selection'); throw runnerFailure('selection', endedOf(error, output(error))); }
    const counted = new Set([...files, ...cached]).size;
    if (dependencies) testCache = { cached: testCache.cached + counted - files.length, ran: testCache.ran + files.length };
    if (!files.length) return result({ passed: counted, failed: [], files: counted });
    enter('tests'); enterStep(stepLabelFor('tests'));
    const cores = cpu.cores(), wholeRemote = remoteTrial && !localOnly ? remoteTrial : null;
    const localReading = (name = hostname()): HostReading => ({ name, cores, busy: 0, steal: 0, celsius: null, limit: Infinity, away: false });
    const hosts = localOnly ? [] : wholeRemote ? [wholeRemote.host] : (input.remote?.hosts ?? await shardHosts());
    const transport = shardTransport = wholeRemote ? wholeRemote.transport : hosts.length ? shardSshSession(run) : undefined;
    const readHosts = transport ? readHostsFor(transport, cores, input.remote?.hostsFile) : null;
    if (wholeRemote) wholeRemote.reading = (await readHosts!([wholeRemote.host]))[1] ?? wholeRemote.reading;
    const initialReadings = wholeRemote ? [localReading(), wholeRemote.reading] : hosts.length ? await readHosts!(hosts) : [];
    const readings = wholeRemote || !hosts.length ? initialReadings : [initialReadings[0]!, ...(await rereadHot(readHosts!, initialReadings.slice(1)))];
    const overloaded = readings.slice(1).filter(isOverloadedHost);
    for (const reading of overloaded) { const reason = overloadedHostReason(reading); reading.reason ??= reason; log.push(`[remote] skipped ${reading.name}: ${reason}`); }
    const remoteLanes = readings.slice(1).filter(readyHost).reduce((sum, reading) => sum + Math.floor(realFreeCores(reading)), 0);
    const fileTexts = new Map<string, Promise<string>>();
    const readTestFile = (file: string) => { let text = fileTexts.get(file); if (!text) fileTexts.set(file, text = readCheckoutFile(file)); return text; };
    const split = await splitLocalOnlyTests(files, readTestFile, hosts.length ? { remoteBrowser: () => trialImageHasBrowser(runImage ?? trialImage(), run) } : {});
    if (split.browserLocalOnly) log.push('browser tests stay on this machine: the trial image lacks a browser');
    const durations = await checkoutDurations(localPrepared ? worktree : null, input.root, strategy.durations, { baseTip: input.baseTip, mergeSha: input.mergeSha, selectorApproved: input.selectorApproved, run });
    const browserSet = new Set((await Promise.all(files.map(async file => isBrowserTestFile(file, await readTestFile(file).catch(() => '')) ? file : null))).filter((file): file is string => file !== null));
    const shards: string[][] = [], pinned: boolean[] = [], load: boolean[] = [], browser: boolean[] = [];
    for (const pool of [{ files: split.remoteable, lanes: wholeRemote ? Math.max(1, remoteLanes || trialShardLanes(cores)) : trialShardLanes(cores) + remoteLanes, local: false }, { files: split.localOnly, lanes: trialShardLanes(cores), local: true }]) {
      const loadFiles = pool.files.filter(isLoadTestFile).sort((a, b) => (durations[b] ?? 0) - (durations[a] ?? 0) || a.localeCompare(b));
      const browserFiles = pool.files.filter(file => !isLoadTestFile(file) && browserSet.has(file)).sort((a, b) => (durations[b] ?? 0) - (durations[a] ?? 0) || a.localeCompare(b));
      const regularFiles = pool.files.filter(file => !isLoadTestFile(file) && !browserSet.has(file));
      for (const file of loadFiles) { shards.push([file]); pinned.push(pool.local); load.push(true); browser.push(false); }
      for (const file of browserFiles) { shards.push([file]); pinned.push(pool.local); load.push(false); browser.push(true); }
      for (const group of input.groupSize === undefined ? shardTestFiles(regularFiles, pool.lanes, durations) : groupTestFiles(regularFiles, input.groupSize)) { shards.push(group); pinned.push(pool.local); load.push(false); browser.push(false); }
    }
    const slots = await import('../master/verification-slots.js'), slotsDirectory = input.slotsDirectory ?? setting(slots.slotsDirectoryVariable);
    const { lanes, breadth } = trialShardBreadth(wholeRemote ? wholeRemote.reading.cores : cores, shards.length, wholeRemote ? null : await trialAffordableFiles(input.memory));
    const skippedOverloaded = overloaded.map(reading => `${machineName(reading.name)} (load ${reading.busy} on ${reading.cores} cores)`);
    input.onTiming?.(`tests: ${lanes} lanes, breadth ${breadth}${skippedOverloaded.length ? `; skipped overloaded ${skippedOverloaded.join(', ')}` : ''}`, 0);
    const settledShards: ({ group: TrialGroup; entries: string[]; unattributed: TrialRunnerError | null; passed: string[]; records: string; machine: string; durationMs: number; finishedAt: number } | undefined)[] = [];
    const localMachine = machineName(readings[0]?.name ?? hostname()), dropped = new Map<string, HostDroppedError>();
    let stopped: unknown = null, outputShown = false;
    const running: string[] = [];
    const session = wholeRemote ? wholeRemote.session : hosts.length
      ? openRemoteSession(transport, readings, { readHost: async target => (await readHosts!([target]))[1] ?? null, onLog: onRemoteLog })
      : null;
    const shard = async (index: number, remote?: string) => {
      const group = shards[index]!, entries: string[] = [];
      try {
        const argv = (list: string, records: string) => [...check.argv.slice(1), ...input.reporter?.args ?? [], '--files-from', list, '--durations', records, `--test-concurrency=${breadth}`, `--file-timeout=${trialFileTimeoutMs}`];
        const shardAt = now();
        let tests: Ended, recordText: string, verdictError: string | undefined, shardDurationMs = 0, shardFinishedAt = shardAt;
        try {
          if (remote) {
            const held = !wholeRemote && slotsDirectory ? await slots.takeHostSlot(slotsDirectory, remote, `${slots.testMergeLabel(input.key ?? input.mergeSha.slice(0, 12))} shard ${index + 1}`, setting(slots.projectVariable)) : null;
            if (!wholeRemote && slotsDirectory && !held) throw new HostBusyError(remote);
            const cpus = Math.max(breadth, Math.floor(readings[hosts.indexOf(remote) + 1]?.cores ?? 0));
            const ended = await session!.run(remote, index, group, (list, records) => [check.argv[0]!, ...argv(list, records)], cpus).finally(() => held?.release());
            entries.push(`$ [${remote}] ${check.argv.join(' ')} (shard ${index + 1})\n${ended.out}`);
            tests = remoteEnded(ended); recordText = ended.records; verdictError = ended.verdictError;
          } else {
            await ensureLocalReady({ build: !wholeRemote });
            const list = join(checkout!.directory, `tests-${index + 1}.txt`), records = join(checkout!.directory, `tests-${index + 1}.jsonl`);
            await writeFile(list, `${group.join('\n')}\n`);
            tests = await onThisMachine(() => child('tests', check.argv[0]!, argv(list, records), { entries }));
            recordText = await readFile(records, 'utf8').catch(() => '');
          }
        } finally {
          shardFinishedAt = now(); shardDurationMs = Math.max(0, shardFinishedAt - shardAt);
          input.onTiming?.(`tests: shard ${index + 1}${remote ? ` on ${remote}` : ''}`, shardDurationMs);
        }
        input.reporter?.output(tests.out);
        const recorded = runnerRecords(recordText), inGroup = recorded.filter(record => group.includes(record.file));
        const namedByRecords = inGroup.filter(record => !record.passed).map(record => record.file);
        const failing = verdictError ? [verdictError] : [...new Set(namedByRecords.length ? namedByRecords : tests.ok ? [] : failingFilesInLog(tests.out, group))];
        const passed = verdictError || (!tests.ok && !failing.length) ? [] : tests.ok && !failing.length ? group : inGroup.filter(record => record.passed && !failing.includes(record.file)).map(record => record.file);
        settledShards[index] = { group: { files: group, status: tests.status, signal: tests.signal, failed: failing }, entries, passed, records: recordText,
          machine: remote ? machineName(remote) : localMachine, durationMs: shardDurationMs, finishedAt: shardFinishedAt,
          unattributed: !tests.ok && !failing.length ? runnerFailure('tests', tests, group, inGroup.length) : null };
        const ended = settledShards.filter(shard => shard !== undefined), slowest = slowestFile(ended.map(shard => shard.records).join('\n'));
        const shown = !outputShown || !tests.ok; outputShown = true;
        input.onStep?.(stepLabel, { tests: { passed: cached.size + ended.reduce((sum, shard) => sum + shard.passed.length, 0), failed: new Set(ended.flatMap(shard => shard.group.failed)).size, files: counted, ...(slowest ? { slowest } : {}) },
          ...(shown ? { output: maskSecrets(entries.join('\n')).slice(-4000) } : {}) });
      } catch (error) {
        if (error instanceof HostBusyError) throw error;
        if (error instanceof HostDroppedError) { if (!dropped.has(error.host)) dropped.set(error.host, error); throw error; }
        log.push(...entries);
        if (isTimedOut(error) || error instanceof TrialTimeoutError) running.push(...runningFiles(`${entries.join('\n')}\n${output(error)}`).map(file => `${file} (shard ${index + 1} on ${remote ? machineName(remote) : localMachine})`));
        stopped ??= isTimedOut(error) ? timeoutError('tests') : error;
      }
    };
    const release = wholeRemote ? async () => {} : await declareTrialFiles(slotsDirectory, input.key ?? input.mergeSha.slice(0, 12), lanes * breadth);
    try {
      const hostShare = (host: string) => wholeRemote ? Infinity : slotsDirectory ? slots.hostShardRoom(slotsDirectory, host) : Infinity;
      const local: PlacedHost<string> = { name: readings[0]?.name ?? 'local', room: lanes, reading: readings[0] ?? localReading('local') };
      const placed = [local, ...hosts.map((host, index) => {
        const reading = readings[index + 1]!;
        if (!underLoadLimit(reading)) return { name: host, remote: host, reading, room: 0 };
        const byCores = Math.max(wholeRemote ? 1 : 0, Math.floor(realFreeCores(reading) / breadth));
        const byShare = reading.share ? Math.min(reading.share.shardsTotal, Math.max(reading.share.shards, Math.min(Math.max(0, reading.share.shardsTotal - reading.share.shardsOthers), byCores))) : byCores;
        return { name: host, remote: host, reading, room: Math.min(byShare, hostShare(host)) };
      })];
      const placement = await (async () => {
        const weights = shards.map(group => group.reduce((sum, file) => sum + (durations[file] ?? 0), 0));
        if (!wholeRemote) return runShardsOnHosts({ count: shards.length, hosts: placed, breadth, pinned, load, browser, weights, stopped: () => stopped !== null, run: (host, index) => shard(index, host.remote) });
        const remoteIndices = shards.map((_, index) => index).filter(index => !pinned[index]);
        const localIndices = shards.map((_, index) => index).filter(index => pinned[index]);
        const ran: string[] = [], droppedHosts = new Set<string>();
        let queuedWhileIdle = 0;
        const runSubset = (indices: number[], subsetHosts: PlacedHost<string>[], useRemote: boolean) =>
          runShardsOnHosts({ count: indices.length, hosts: subsetHosts, breadth, load: indices.map(index => load[index]!), browser: indices.map(index => browser[index]!), weights: indices.map(index => weights[index]!), stopped: () => stopped !== null, run: (host, pos) => shard(indices[pos]!, useRemote ? host.remote : undefined) });
        const runLocalSubset = async (indices: number[], build: boolean, step: string) => {
          if (!indices.length) return;
          await runLocalFallback(build, step, async () => {
            const res = await runSubset(indices, [local], false);
            indices.forEach((shardIndex, pos) => { if (res.ran[pos]) ran[shardIndex] = res.ran[pos]!; });
          });
        };
        const runRemotePool = async () => {
          if (!remoteIndices.length) return;
          const res = await runSubset(remoteIndices, [{ ...local, room: 0 }, ...placed.slice(1)], true);
          queuedWhileIdle += res.queuedWhileIdle;
          for (const host of res.dropped) droppedHosts.add(host);
          const unfinished: number[] = [];
          remoteIndices.forEach((shardIndex, pos) => { if (settledShards[shardIndex]) ran[shardIndex] = res.ran[pos] ?? wholeRemote.host; else if (stopped === null) unfinished.push(shardIndex); });
          await runLocalSubset(unfinished, true, 'host-drop fallback');
        };
        await Promise.all([runRemotePool(), runLocalSubset(localIndices, false, input.e2eFrom ? 'reproduce on base' : 'local-only tests')]);
        return { ran: ran.filter(Boolean), queuedWhileIdle, dropped: [...droppedHosts] };
      })();
      const fileDurations = settledShards.flatMap(settled => settled ? durationRecords(settled.records) : []);
      if (input.onMetrics) {
        const shardsPerHost: Record<string, number> = {};
        for (const host of placement.ran) { const name = host === 'local' ? hostname() : host; shardsPerHost[name] = (shardsPerHost[name] ?? 0) + 1; }
        input.onMetrics({ shardsPerHost, hostTemperatures: readings.length ? Object.fromEntries(readings.map(reading => [reading.name, reading.celsius])) : {}, fileDurations });
      }
      if (hosts.length) { await joined; // GY-4881: the run's record is written once the lane beside it ended, so its wall time and e2e share are the trial's
        const hotHosts = [...readings.slice(1).filter(reading => !reading.away && !underHeatLimit(reading)).map(reading => reading.name),
          ...[...dropped.entries()].filter(([, error]) => /CPU sensor|too hot/i.test(error.reason)).map(([name]) => name)];
        const fallbackShards = placement.ran.filter((name, index) => name === local.name && !pinned[index]).length;
        if (hotHosts.length && fallbackShards > 0) await recordHeat('shard', fallbackShards, [...new Set(hotHosts)]);
        await recordRemoteShardRun(input.root, { ...(input.localSlot ? { label: input.localSlot } : {}), at: new Date().toISOString(), wallMs: Math.max(0, now() - startedAt), shards: placement.ran.length, remote: placement.ran.filter(name => name !== local.name).length, ...(fallbackShards ? { lead: fallbackShards } : {}), ...(e2eShare ? { e2e: e2eShare } : {}),
          queuedWhileIdle: placement.queuedWhileIdle, host: local.name, celsius: local.reading.celsius,
          hosts: readings.map(reading => ({ name: reading.name, away: reading.away || placement.dropped.includes(reading.name), reason: dropped.get(reading.name)?.reason ?? reading.reason, celsius: reading.celsius, freeCores: Math.round(realFreeCores(reading) * 10) / 10 })) }).catch(() => {});
      }
    } finally { await release(); if (!wholeRemote) await session?.close(); }
    const ran = settledShards.filter(shard => shard !== undefined);
    for (const shard of ran) log.push(...shard.entries);
    log.push(...[...dropped.values()].map(error => `[remote] ${error.message}; its shard runs on another host`));
    if (stopped instanceof TrialTimeoutError) throw timeoutError('tests', tail(), running);
    if (stopped !== null) throw stopped;
    const groups = ran.map(shard => shard.group), passedFiles = ran.flatMap(shard => shard.passed);
    if (dependencies && passedFiles.length) await recordPasses(caches, [...resultKeys(passedFiles).values()]).catch(() => {});
    const failingOutput = ran.filter(shard => shard.group.failed.length).map(shard => shard.entries.at(-1)!);
    const unattributed = ran.find(shard => shard.unattributed)?.unattributed ?? null;
    const failed = [...new Set(groups.flatMap(group => group.failed))];
    if (!failed.length && unattributed) throw unattributed;
    const allRecords = ran.map(shard => shard.records).join('\n');
    if (!failed.length && strategy.durations) await refreshDurations(input.root, strategy.durations, allRecords, files).catch(() => {});
    const worst = groups.find(group => group.status !== 0), slowest = slowestFile(allRecords);
    return { ...result({ passed: Math.max(0, counted - failed.length), failed, files: counted }, worst ? exitCode({ status: worst.status, signal: worst.signal, cause: undefined }) : 0, groups,
      failingOutput.length && log.join('\n').length > tailLength ? failureTail(failingOutput) : tail()), ...(slowest ? { slowest } : {}) };
  };
  const runBody = async (): Promise<TrialRun> => {
    const early = await scan() ?? await installAndBuild({ remote: remoteTrial !== null });
    if (early) return early;
    let preMerge: TrialCheckDeclaration[] | null = null;
    if (await holds('graphyard.json')) {
      const declared = declaredPreMerge(await readCheckoutFile('graphyard.json', remoteTrial !== null));
      if ('refusal' in declared) {
        log.push(declared.refusal);
        return finish('pass', { passed: 0, failed: ['graphyard.json'], files: 0 }, null, undefined, undefined, { failingCase: declared.refusal });
      }
      preMerge = declared.preMerge;
    }
    const checks = repositoryTrialChecks({ preMerge, scripts: packageScripts, manager: { test: testArgv(manager, affected), run: manager.name === 'pnpm' ? pnpm(manager.version, 'run') : ['npm', 'run'] } });
    if (input.only === undefined) return await runChecks(checks);
    const named = checks.find(entry => entry.check === input.only);
    if (!named) throw new Error(`No pre-merge check named ${input.only}; this head declares: ${checks.map(entry => entry.check).join(', ') || 'none'}`);
    const { paths: _paths, ...only } = named;
    return await runChecks([only]);
  };
  const closeRemoteTrial = async () => {
    const activeRemote = remoteTrial as { session: ReturnType<typeof remoteShardSession> } | null;
    if (activeRemote) { await activeRemote.session.close().catch(() => {}); remoteTrial = null; }
    hostSteps.close();
  };
  const trial = async (): Promise<TrialRun> => {
    try {
      if (input.trialHost) {
        const prepared = await prepareRemote();
        if (typeof prepared === 'object') return prepared;
        if (prepared) {
          try { return await runBody(); }
          catch (error) {
            if (!(error instanceof HostDroppedError)) throw error;
            log.push(`[remote] trial host ${remoteTrial!.host} dropped (${error.reason}); falling back to this machine`);
            await closeRemoteTrial(); trialRunHost = machineName(hostname());
          }
        }
      }
      return await withLocalFallbackSlot('host-drop fallback', async () => { await prepare(); return await image() ?? await runBody(); });
    } catch (error) {
      if (error instanceof TrialTimeoutError || error instanceof TrialRunnerError || trialOverloadFault(error)) throw error;
      log.push(`trial checkout failed: ${errorMessage(error)}`);
      if (isTimedOut(error) || now() >= deadline) throw timeoutError();
      throw error;
    }
  };
  const cpu = trialCpuMonitor(input.cpu, input.cores);
  let settled: { verdict: TrialRun } | { error: unknown };
  try { settled = { verdict: await trial() }; } catch (error) { settled = { error }; } finally {
    cpu.close(); closeStep(); await closeRemoteTrial(); await shardTransport?.close().catch(() => {});
    const activeFallback = localFallbackSlot as HeldSlot | null;
    if (activeFallback) { activeFallback.release(); localFallbackSlot = null; }
  }
  const setAttemptContext = (error: unknown) => { if (typeof error === 'object' && error) { const cpuLines = trialCpuLines(log); attemptContext.set(error, { phase, phases: enter(), host: trialRunHost, ...(cpuLines.length ? { cpu: cpuLines } : {}) }); } };
  if ('error' in settled) setAttemptContext(settled.error);
  if (guarded && lookupPoisoned(guarded)) { settled = { error: new TrialEnvironmentError(guarded) }; setAttemptContext(settled.error); }
  const failures: { directory: string; cause: unknown }[] = [];
  for (const directory of [temporary, home, place]) if (directory) await clear(directory).catch(cause => { failures.push({ directory, cause }); });
  const activeCheckout = checkout as Awaited<ReturnType<typeof allocateSessionCheckout>> | null;
  if (activeCheckout) await (input.remove ?? removeSessionCheckout)(input.root, input.base, activeCheckout.directory, input.run).catch(cause => { failures.push({ directory: activeCheckout.directory, cause }); });
  await releaseKeptLock(); await releaseKeptUse();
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
