// Concern: the trial child's environment, confinement, temporary roots, and kept base-build trees.
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, readFileSync, readdirSync, statfsSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, matchesGlob, relative, isAbsolute, resolve } from 'node:path';
import { isolatedTestEnvironment, npmCiEnvironment } from '../cli/test-isolation.js';
import { allocateSessionCheckout, removeTree, verifyWorktreeRoot, volatileFilesystem, type FilesystemProbe } from '../install/worktree-root.js';
import { bwrapOnPath, credentialMaskWords, hostFilesystemWords, hostProcessLaunchTargets, processLaunchMaskWords, assertIsolatableHostControlEndpoints } from '../master/confinement.js';
import { socketConfinementWords } from '../master/socket-confinement.js';
import { configHome } from '../install/secrets.js';
import { stateDirectory } from '../install/layout.js';
import { setting } from '../setting.js';
import { readTempOwner, tempOwnerGone, tempOwnerMarker, writeTempOwner } from '../tmp-reclaim.js';
import { clearTrialCheckout, keptBuildPlacePrefix, keptPlaceEntry, reclaimTrialCheckouts, trialCheckoutPrefix } from './trial-checkouts.js';
import { diskFloorBytes, gateTrialKey, trialLoad, trialStartOwner } from './trial-load.js';
import { repositoryTrialImage, trialDockerfile, TrialRepositoryImageError } from './repository-trial-image.js';
import { trialContainerBoundary, trialContainerDependencies, trialImage } from './trial-container.js';
import { commitDependencies, dependencyKey, warmDependencies } from './trial-caches.js';
import { affectedPackages, affectedPackagesFrom, buildArgv, buildStepFailure, declaredBuildArgvFromText, installArgv, packageManager, packageManagerFrom, type PackageManager } from '../package-manager.js';
import { pinnedNodePath } from '../node-pin.js';
import { inheritedVariables } from '../child-runner.js';
import { HostDroppedError, readyHost, isOverloadedHost, overloadedHostReason, shardSshSession, remoteShardSession, realFreeCores, underHeatLimit, shardHosts } from './remote-shards.js';
import { supportsCheckImages, supportsNetworkedE2e } from '../host-shim.js';
import { machineName } from '../model/machine-load.js';
import { gitleaksIgnorePath, runSecretScan, secretScanArgv, secretScanCacheDirectory } from './secret-scan.js';
import { underTestRunner } from '../runtime-environment.js';
import { errorMessage, type TrialEnded } from './trial-log.js';
import type { TrialRun, RepositoryTrialCheck } from './trial.js';
import { shellQuote } from '../shell-quote.js';
import { tcpAcceptProbe } from '../compose-preview.js';

const dropOwned = async (directory: string) => { await rm(directory, { recursive: true, force: true }).catch(() => {}); await rm(tempOwnerMarker(directory), { force: true }).catch(() => {}); };

export const withheldTrialVariables = ['GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'GIT_SSH_COMMAND', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'TMPDIR', 'TMP', 'TEMP'] as const;
/**
 * Whether a variable name is credential-bearing and must not reach the trial child (GY-1548): the
 * named helpers above, plus any name carrying a token, secret, password, private key, API key,
 * access key or credential (so AWS_SECRET_ACCESS_KEY, NPM_TOKEN and the like never ride into the
 * child or its diagnostic record when a runner echoes its environment).
 */
export const credentialTrialVariable = (name: string) =>
  (withheldTrialVariables as readonly string[]).includes(name)
  || /(?:TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL)/i.test(name);
/** The trial child's environment: the isolated test one, with every credential and Mainworks control removed and git's global configuration off. */
export function trialEnvironment(environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const kept = Object.fromEntries(Object.entries(isolatedTestEnvironment(environment)).filter(([name]) => !/^(GRAPHYARD_|MAINWORKS_|HERDR_|LC_)/.test(name) && name !== 'LANG' && !credentialTrialVariable(name)));
  // Use the running Node installation before host version-manager shims: the trial's empty
  // home intentionally cannot supply the host's mise trust/configuration to those shims.
  // The private image supplies C.UTF-8, not the service manager's host locales.
  // Normalize every inherited category before builds, tests and E2E start.
  return { ...kept, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', PATH: [dirname(process.execPath), kept.PATH].filter(Boolean).join(delimiter), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
}

/**
 * GY-2997: the trial child's home and caches belong to its allocation. The
 * installed Chromium lives in the read-only image, while its profiles use scratch. Preserve
 * explicit host mise resolution for launcher tooling; candidate commands use the
 * private container's toolchain without mounting the host home.
 */
export function trialHomeVariables(home: string, host: NodeJS.ProcessEnv = process.env, installedBrowsers = existsSync('/etc/graphyard-trial')): Record<string, string> {
  const shared: Record<string, string> = {};
  for (const [kind, base, fallback] of [
    ['CONFIG', 'XDG_CONFIG_HOME', '.config'], ['CACHE', 'XDG_CACHE_HOME', '.cache'],
    ['DATA', 'XDG_DATA_HOME', '.local/share'], ['STATE', 'XDG_STATE_HOME', '.local/state'],
  ] as const) {
    const name = `MISE_${kind}_DIR`;
    const directory = host[base] ?? (host.HOME ? join(host.HOME, fallback) : undefined);
    if (host[name] !== undefined) shared[name] = host[name];
    else if (directory) shared[name] = join(directory, 'mise');
  }
  return { ...shared, npm_config_cache: join(home, '.npm'), PLAYWRIGHT_BROWSERS_PATH: installedBrowsers ? '/opt/graphyard-browsers' : join(home, '.cache', 'ms-playwright'), HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state') };
}
/** GY-3269: the operator's gh config directory (GH_CONFIG_DIR, else XDG_CONFIG_HOME/gh, else ~/.config/gh) — the gh login that, under --push-auth gh, is itself the merge writer's credential, and is no trial's to read even when a deploy key is. */
export const ghConfigDirectory = (environment: NodeJS.ProcessEnv = process.env) =>
  environment.GH_CONFIG_DIR || join(environment.XDG_CONFIG_HOME || join(environment.HOME ?? homedir(), '.config'), 'gh');
/** GY-2997: what a trial child must not read by its absolute path: the operator config home (coordinator credentials, the deploy key's default place), the operator's gh config directory (the gh login), the deploy key wherever it is configured, and the loop's runtime directory (its session bus and sockets). */
export const trialHiddenPaths = (credentialFile: string | undefined, environment: NodeJS.ProcessEnv = process.env, uid = process.getuid?.()): string[] =>
  [...new Set([configHome(setting('CONFIG_HOME', environment)), ghConfigDirectory(environment), credentialFile, environment.XDG_RUNTIME_DIR, uid === undefined ? undefined : `/run/user/${uid}`].filter((path): path is string => !!path && isAbsolute(path)))];
/**
 * The bubblewrap words every trial child runs under: a read-only host, private devices and
 * scratch, host launch sockets hidden, credential masks, then only the trial's allocated
 * directories bound writable. The child sees only
 * its own processes and dies with the runner, so a killed trial leaves nothing behind.
 */
export function trialConfinement(hidden: readonly string[], reexposed: readonly (string | null)[], bwrap = bwrapOnPath() ?? 'bwrap', readable: readonly string[] = [], environment: NodeJS.ProcessEnv = process.env): string[] {
  const masks = credentialMaskWords({ configHome: '', extraPaths: hidden, own: [], cli: [] }, []);
  const binds = [...new Set(reexposed.filter((path): path is string => !!path && existsSync(path)).map(path => realpathSync(path)))];
  // Its own PID namespace and a fresh /proc, so no host process's /proc/<pid>/root leads back past the masks.
  const scratch = binds.at(-1);
  if (!scratch) throw new Error('A trial sandbox requires an allocated writable directory');
  // Keep the short allocated temporary path in the child: nested trials and cleanup
  // must refer to their own allocation, including through the namespace aliases.
  return [bwrap, '--die-with-parent', ...hostFilesystemWords(scratch, environment, binds),
    ...masks, ...readable.filter(existsSync).map(path => realpathSync(path)).flatMap(path => ['--ro-bind', path, path]),
    ...binds.flatMap(path => ['--bind', path, path]),
    ...processLaunchMaskWords({ ...hostProcessLaunchTargets(undefined, environment), secretsBus: null }, []), '--',
    ...socketConfinementWords(binds)];
}

export const trialLookupEntries = ['node_modules', '.git', 'package.json'] as const;
export const durableTemporaryRoot = (home = homedir()) => join(home, '.gy', 'tmp');
export const trialTemporaryRoots = (own = tmpdir(), home = homedir()): string[] => [...new Set(['/tmp', own, durableTemporaryRoot(home)])];
export function lookupPoisoned(directory: string, exists: (path: string) => boolean = existsSync): boolean {
  for (let at = directory; ; at = dirname(at)) {
    if (trialLookupEntries.some((entry: any) => exists(join(at, entry)))) return true;
    if (dirname(at) === at) return false;
  }
}
export const trialTemporaryRoot = (sessionDirectory: string, roots: readonly string[] = trialTemporaryRoots(), exists: (path: string) => boolean = existsSync,
  volatile: (path: string) => string | null = volatileFilesystem) =>
  roots.find(root => exists(root) && !volatile(root) && !lookupPoisoned(root, exists)) ?? sessionDirectory;
export function trialTemporaryRootReport(root: string, { roots = trialTemporaryRoots(), exists = existsSync, volatile = volatileFilesystem,
  size = path => { try { const info = statfsSync(path); return Number(info.blocks) * Number(info.bsize); } catch { return null; } } }: {
  roots?: readonly string[]; exists?: (path: string) => boolean; volatile?: (path: string) => string | null; size?: (path: string) => number | null } = {}) {
  const floor = diskFloorBytes({ run: (() => { try { return JSON.parse(readFileSync(join(stateDirectory(root), 'master.json'), 'utf8')).run ?? {}; } catch { return {}; } })() });
  const chosen = trialTemporaryRoot('the trial session directory', roots, exists, volatile);
  const skipped = roots.filter(path => exists(path) && volatile(path)).map(path => `${path} is a ${volatile(path)}, so trials do not use it`);
  const bytes = exists(chosen) ? size(chosen) : null;
  const fits = bytes === null || bytes >= floor;
  return { path: chosen, skipped, status: fits ? 'pass' as const : 'fail' as const,
    ...(fits ? {} : { fix: `${chosen} holds ${(bytes! / 1e9).toFixed(1)} GB in all, under the ${(floor / 1e9).toFixed(1)} GB disk floor, so trials there would wait forever: move ${durableTemporaryRoot()} to a larger durable volume, or lower run.diskFloorGb in .graphyard/master.json` }) };
}
export const trialCheckoutRoots = (home = homedir()): string[] => [join(home, '.gy', 'trials')];
export const trialExcludedRoots = (own = tmpdir(), home = homedir()): string[] => [...new Set(['/tmp', '/var/tmp', own, durableTemporaryRoot(home)])];
const within = (path: string, root: string) => { const to = relative(root, path); return to === '' || !to.startsWith('..') && !isAbsolute(to); };
export async function trialCheckoutRoot(roots: readonly string[], minFreeBytes: number, probe?: FilesystemProbe, excluded: readonly string[] = trialExcludedRoots(),
  reclaim: (root: string) => Promise<string[]> = reclaimTrialCheckouts): Promise<string | null> {
  for (const root of roots) {
    if (excluded.some(temporary => within(root, temporary))) continue;
    try {
      const taking = reclaim(root);
      const choose = async (): Promise<string | null> => {
        await verifyWorktreeRoot(root, { minFreeBytes, ...(probe ? { probe } : {}) });
        await mkdir(root, { recursive: true });
        return lookupPoisoned(root) ? null : root;
      };
      const first = await choose().catch(() => null);
      if (first) return first;
      await taking.catch(() => []);
      const retried = await choose().catch(() => null);
      if (retried) return retried;
    } catch { /* the next root */ }
  }
  return null;
}
export const trialTemporaryPrefix = 'gy-t';
/** GY-3589/GY-3640: commit-keyed kept built tree under the trial worktree root, reused across passes. */
const keptBaseBuildPrefix = 'mainworks-base-build-';
export const keptBuildLimit = 4;
export const keptBaseBuild = (base: string, sha: string) => join(base, `${keptBaseBuildPrefix}${sha.toLowerCase()}`);
export const keptBaseBuildMarker = (directory: string) => `${directory}.built`;
export const keptBaseBuildSha = (name: string): string | null =>
  new RegExp(`^${keptBaseBuildPrefix}([0-9a-f]{40})(?:\\.built|(?:\\.lock|\\.use-[0-9a-f-]+)(?:\\.owner)?)?$`).exec(name)?.[1] ?? null;
const ownerLive = async (directory: string) => { const owner = await readTempOwner(directory).catch(() => null); return !owner || !tempOwnerGone(owner); };
const lockLive = async (entry: string) => existsSync(`${entry}.lock`) && await ownerLive(`${entry}.lock`);
const claimKeptUse = async (entry: string) => {
  const use = `${entry}.use-${randomUUID()}`;
  try { await mkdir(use, { recursive: true }); await writeTempOwner(use); } catch (error) { await dropOwned(use); throw error; }
  return { use, release: () => dropOwned(use) };
};
const takeKeptLock = async (entry: string): Promise<string | null> => {
  const lock = `${entry}.lock`;
  try { await mkdir(lock); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || await ownerLive(lock)) return null;
    await dropOwned(lock);
    try { await mkdir(lock); } catch { return null; }
  }
  await writeTempOwner(lock).catch(() => {});
  return lock;
};
async function keptBuildUses(entry: string, own: string | null = null): Promise<string[]> {
  const live: string[] = [];
  for (const name of await readdir(dirname(entry)).catch(() => [] as string[])) {
    const use = join(dirname(entry), name);
    if (!name.startsWith(`${basename(entry)}.use-`) || name.endsWith('.owner') || use === own) continue;
    if (await ownerLive(use)) live.push(use);
    else await dropOwned(use);
  }
  return live;
}
/** GY-3679: hold commit `sha`'s kept built tree for a preview, or null if not built and idle. */
export async function useKeptBaseBuild(base: string, sha: string): Promise<{ tree: string; release(): Promise<void> } | null> {
  const entry = keptBaseBuild(base, sha);
  if (!existsSync(keptBaseBuildMarker(entry))) return null;
  const held = await claimKeptUse(entry);
  if (!existsSync(keptBaseBuildMarker(entry)) || await lockLive(entry)) { await held.release(); return null; }
  return { tree: await realpath(entry), release: held.release };
}
const keptLockWaiters = new Map<string, Set<() => void>>();
const notifyKeptLock = (entry: string) => { const set = keptLockWaiters.get(entry); if (!set) return; keptLockWaiters.delete(entry); for (const wake of set) wake(); };
const waitKeptLock = (entry: string, signal?: AbortSignal) => new Promise<void>(resolve => {
  const set = keptLockWaiters.get(entry) ?? keptLockWaiters.set(entry, new Set()).get(entry)!, done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); set.delete(done); if (!set.size) keptLockWaiters.delete(entry); resolve(); };
  set.add(done); const timer = setTimeout(done, 500); signal?.addEventListener('abort', done, { once: true });
});
export async function acquireKeptBaseBuild(options: {
  base: string; sha: string; entry: string; needsExclusive: boolean; deadline: number; now: () => number; signal?: AbortSignal;
  nearRoot: () => Promise<string | null>; gitAt: (cwd: string, args: string[], signal?: AbortSignal) => Promise<string>; gitRoot: (args: string[], signal?: AbortSignal) => Promise<string>;
  onTimeout: (detail: string) => Error; onWait?: () => void;
}): Promise<{ tree: string; reused: boolean; releaseLock(): Promise<void>; releaseUse(): Promise<void> } | null> {
  const { base, sha, entry, needsExclusive, deadline, now, signal, nearRoot, gitAt, gitRoot, onTimeout, onWait } = options;
  const takeBack = async (target: string) => {
    await rm(keptBaseBuildMarker(target), { force: true }).catch(() => {});
    const tree = await readlink(target).catch(() => target);
    try { await gitRoot(['worktree', 'remove', '--force', tree]); } catch { /* not registered or gone */ }
    await removeTree(tree === target ? tree : dirname(tree)).catch(() => {});
    if (tree !== target) await rm(keptPlaceEntry(dirname(tree)), { force: true }).catch(() => {});
    await rm(target, { recursive: true, force: true }).catch(() => {});
  };
  const shas = new Set((await readdir(base).catch(() => [] as string[])).flatMap(name => { const found = keptBaseBuildSha(name); return found && found !== sha ? [found] : []; }));
  const idle: { entry: string; usedAt: number }[] = [];
  for (const other of shas) {
    const target = keptBaseBuild(base, other);
    if (await lockLive(target) || (await keptBuildUses(target)).length) continue;
    idle.push({ entry: target, usedAt: await stat(keptBaseBuildMarker(target)).then(found => found.mtimeMs, () => 0) });
  }
  for (const { entry: target } of [...idle.filter(tree => tree.usedAt).sort((a: any, b: any) => b.usedAt - a.usedAt).slice(keptBuildLimit), ...idle.filter(tree => !tree.usedAt)]) {
    await takeBack(target);
    await dropOwned(`${target}.lock`);
  }
  let lock: string | null = null, heldUse: { use: string; release: () => Promise<void> } | null = null, reused = false;
  const releaseLock = async () => { if (!lock) return; const held = lock; lock = null; await dropOwned(held); notifyKeptLock(entry); };
  const releaseUse = async () => { if (heldUse) await heldUse.release(); heldUse = null; };
  const ready = async () => {
    if (!existsSync(keptBaseBuildMarker(entry)) || (lock === null && await lockLive(entry))) return false;
    try { return (await gitAt(entry, ['rev-parse', 'HEAD'])).trim().toLowerCase() === sha && (await gitAt(entry, ['status', '--porcelain'])).trim() === ''; }
    catch { return false; }
  };
  try {
    for (;;) {
      if (!needsExclusive && existsSync(keptBaseBuildMarker(entry)) && !await lockLive(entry)) {
        heldUse = await claimKeptUse(entry);
        if (await ready()) { reused = true; break; }
        await releaseUse();
      }
      if ((lock = await takeKeptLock(entry))) {
        if (!needsExclusive && await ready()) { heldUse = await claimKeptUse(entry); await releaseLock(); reused = true; break; }
        if ((await keptBuildUses(entry)).length) { await releaseLock(); return null; }
        heldUse = await claimKeptUse(entry);
        if (await ready()) { if (!needsExclusive) await releaseLock(); reused = true; break; }
        await takeBack(entry);
        const near = await nearRoot();
        if (near) await symlink(join(await mkdtemp(join(near, keptBuildPlacePrefix)), 'checkout'), entry);
        await gitRoot(['worktree', 'add', '--detach', near ? await readlink(entry) : entry, sha], signal);
        break;
      }
      if (now() >= deadline) throw onTimeout(`waited for another pass to build ${sha.slice(0, 12)}`);
      signal?.throwIfAborted();
      onWait?.(); await waitKeptLock(entry, signal);
    }
    const tree = await realpath(entry);
    if (basename(dirname(tree)).startsWith(keptBuildPlacePrefix)) await writeFile(keptPlaceEntry(dirname(tree)), entry).catch(() => {});
    if (reused) { const at = new Date(); await utimes(keptBaseBuildMarker(entry), at, at).catch(() => {}); }
    return { tree, reused, releaseLock, releaseUse };
  } catch (error) { await releaseLock(); await releaseUse(); throw error; }
}
export const trialTemporaryMode = 0o1700;
export const trialTemporaryVariables = (directory: string) => ({ TMPDIR: directory, TMP: directory, TEMP: directory, TURBO_CACHE_DIR: join(directory, 'turbo') });

export const makeGate = () => { let wait: Promise<void> | null = null; return async (fn: () => Promise<void>) => { while (wait) await wait; let done!: () => void; wait = new Promise<void>(resolve => { done = resolve; }); try { await fn(); } finally { wait = null; done(); } }; };

export const cachedPnpmBin = (version: string, caches: readonly (string | undefined)[]): string | null => {
  for (const cache of caches) {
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

export const resolvePnpmArgv = (manager: PackageManager, argv: readonly string[], worktree: string, baseEnv: NodeJS.ProcessEnv, allowTurbo = false) => {
  if (manager.name === 'pnpm' && argv[0] === 'npm' && argv[1] === 'exec' && argv[2] === '--yes' && argv[3] === '--' && argv[4] === `pnpm@${manager.version}`) {
    const cached = cachedPnpmBin(manager.version, [baseEnv.npm_config_cache]);
    if (cached) {
      const rest = argv.slice(5), nextEnv = { ...baseEnv, PATH: `${dirname(cached)}${delimiter}${baseEnv.PATH}` };
      const turboBin = allowTurbo && rest[0] === 'exec' && rest[1] === 'turbo' ? join(worktree, 'node_modules', '.bin', 'turbo') : null;
      return turboBin && existsSync(turboBin) ? { command: turboBin, args: rest.slice(2), env: nextEnv } : { command: cached, args: rest, env: nextEnv };
    }
  }
  return { command: argv[0]!, args: argv.slice(1), env: baseEnv };
};

/** Bind attempt-scoped checkout/image/install helpers onto shared attempt state `s`. */
export function bindAttemptEnvironment(s: any): void {
  s.makeGate = makeGate;
  s.cachedPnpmBin = (version: string) => cachedPnpmBin(version, [s.env?.npm_config_cache, ...(s.input.run ? [s.input.environment?.npm_config_cache] : [])]);
  s.resolvePnpmArgv = (argv: readonly string[], baseEnv: NodeJS.ProcessEnv = s.env, allowTurbo = false) => resolvePnpmArgv(s.manager, argv, s.worktree, baseEnv, allowTurbo);
  s.initDependencyCache = async (chosenImage: string, withWarm: boolean) => {
    if (!s.input.caches) return;
    const lockfile = await s.gitShow('package-lock.json').catch(() => s.gitShow('pnpm-lock.yaml')).catch(() => null);
    if (lockfile === null) return;
    s.caches = resolve(s.input.root, (await s.gitRoot(['rev-parse', '--git-common-dir'])).trim());
    s.dependencies = dependencyKey(chosenImage, lockfile);
    if (withWarm) s.warm = warmDependencies(s.caches, s.dependencies);
  };
  s.enterKeptTree = async (): Promise<boolean> => {
    s.e2eOverlay = s.input.e2eProofs?.length ? await s.diffFromE2e(s.input.root, ['e2e/', 'tests/']) : [];
    s.proofOverlay = await s.editedProofFiles(s.input.root);
    s.needsExclusive = s.e2eOverlay.length > 0 || s.proofOverlay.length > 0;
    let waited = false; const held = await acquireKeptBaseBuild({ base: s.input.base, sha: s.keptSha!, entry: s.keptEntry!, needsExclusive: s.needsExclusive, deadline: s.deadline, now: s.now, signal: s.signal, nearRoot: s.nearCheckoutRoot, gitAt: s.gitAt, gitRoot: s.gitRoot, onTimeout: detail => s.timeoutError('install', detail), onWait: () => { if (!waited) { waited = true; s.input.onStep?.('waiting for base build'); } } });
    if (waited) s.input.onStep?.(s.stepLabel);
    if (!held) { s.needsExclusive = false; s.e2eOverlay = []; s.proofOverlay = []; return false; }
    ({ tree: s.worktree, reused: s.reused, releaseLock: s.releaseKeptLock, releaseUse: s.releaseKeptUse } = held);
    s.kept = s.worktree;
    return true;
  };
  s.clear = async (directory: string) => {
    if (directory === s.place) return clearTrialCheckout(directory);
    try { await removeTree(directory); } finally { await rm(tempOwnerMarker(directory), { force: true }).catch(() => {}); }
  };
  s.withLocalFallbackSlot = async <T>(step: string, part: () => Promise<T>): Promise<T> => {
    if (!s.input.trialHost) return part();
    const slots = await import('../master/verification-slots.js');
    await s.slotGate(async () => {
      if (s.localFallbackSlotDepth > 0) { s.localFallbackSlotDepth++; return; }
      s.localFallbackPreviousStep = s.stepLabel;
      const directory = s.input.slotsDirectory ?? setting(slots.slotsDirectoryVariable);
      if (directory) {
        s.localFallbackSlot = s.input.keepGoing ? await slots.takeIdleSlot(directory, s.input.localSlot ?? 'builder trial check', setting(slots.projectVariable), s.signal, undefined,
          { onWait: (line: any) => { if (!s.hostYielded && s.input.yieldHost) { s.hostYielded = true; s.input.yieldHost.release(line); } } }) : await slots.acquireVerificationSlot({
          directory, label: slots.testMergeLabel(s.input.key ?? s.input.mergeSha.slice(0, 12)), project: setting(slots.projectVariable), step,
          onWait: () => s.enterStep(slots.waitStep(directory)),
          signal: s.signal, drainable: true,
        });
      }
      s.enterStep(`${step} on this machine`);
      s.localFallbackSlotDepth++;
    });
    let finished = false;
    try { const result = await (s.localFallbackSlot ? inheritedVariables.run({ ...inheritedVariables.getStore(), [slots.heldVariable]: '1' }, part) : part()); finished = true; return result; } // a nested heavy job takes no second slot
    finally {
      if (--s.localFallbackSlotDepth === 0) {
        s.localFallbackSlot?.release(); s.localFallbackSlot = null; s.enterStep(s.localFallbackPreviousStep);
        // The build machine is taken back only when the run goes on there: not after a host-drop fallback finished it here, a failure or an abort.
        if (s.hostYielded) { s.hostYielded = false; if (finished && step !== 'host-drop fallback' && !s.input.signal?.aborted) await s.input.yieldHost!.retake(); }
      }
    }
  };
  s.runLocalFallback = <T>(build: boolean, step: string, part: () => Promise<T>) =>
    s.withLocalFallbackSlot(step, async () => { await s.ensureLocalReady({ build }); return part(); });
  s.prepare = async () => {
    if (s.localPrepared) return;
    s.checkout ??= await allocateSessionCheckout(s.input.base, 'trial', s.input.key ?? 'trial', s.input.mergeSha, randomUUID());
    s.worktree = s.checkout.worktree;
    if (!s.input.temporaryRoots) await mkdir(durableTemporaryRoot(), { recursive: true }).catch(() => {});
    const root = trialTemporaryRoot(s.checkout.directory, s.roots);
    if (root !== s.checkout.directory) s.guarded = root;
    s.temporary = await mkdtemp(join(root, trialTemporaryPrefix)); await chmod(s.temporary, trialTemporaryMode); await writeTempOwner(s.temporary);
    s.home = await mkdtemp(join(root, 'gy-h')); await writeTempOwner(s.home);
    const { XDG_RUNTIME_DIR: _runtime, DBUS_SESSION_BUS_ADDRESS: _bus, ...hostEnv } = trialEnvironment(s.input.environment);
    s.env = { ...hostEnv, ...trialTemporaryVariables(s.temporary!), ...trialHomeVariables(s.home, s.input.environment, true) };
    assertIsolatableHostControlEndpoints({ ...process.env, ...s.input.environment });
    if (!s.keptEntry || !await s.enterKeptTree()) {
      const near = await s.nearCheckoutRoot();
      if (near) { s.place = await mkdtemp(join(near, trialCheckoutPrefix)); await writeTempOwner(s.place); s.worktree = join(s.place, 'checkout'); }
      await s.gitRoot(['worktree', 'add', '--detach', s.worktree, s.input.mergeSha], s.signal);
    }
    s.localPrepared = true;
  };
  s.image = async (options?: { keepStep?: boolean }): Promise<TrialRun | undefined> => {
    const buildImg = (tip: string) => repositoryTrialImage({ root: s.input.root, tip, scratch: s.temporary!, env: s.env, run: s.run, timeoutMs: s.remaining(),
      log: (line: any) => s.log.push(line), ...(options?.keepStep ? {} : { onStep: (label: string) => s.enterStep(label) }) });
    const changed = s.input.changedFiles.includes(trialDockerfile);
    let own: string | null = null;
    if (changed) {
      try { own = await buildImg(s.input.mergeSha); }
      catch (error) {
        if (!(error instanceof TrialRepositoryImageError)) throw error;
        s.log.push(`this head's ${trialDockerfile} does not build: ${error.detail}`);
        s.enter('build');
        return s.failBuild([trialDockerfile]);
      }
    }
    const deleted = changed && own === null;
    let imageTip = s.input.key === gateTrialKey ? s.input.mergeSha : deleted ? null : s.input.baseTip ?? null;
    if (imageTip === null && !deleted) imageTip = (await s.gitRoot(['rev-parse', '--verify', '--quiet', `${s.input.mergeSha}^1`]).catch(() => '')).trim().toLowerCase() || null;
    let chosen: string | null = null;
    try { chosen = (imageTip ? await buildImg(imageTip) : null) ?? own; }
    catch (error) {
      if (!changed || !(error instanceof TrialRepositoryImageError)) throw error;
      s.log.push(`the base tip's ${trialDockerfile} does not build and this head replaces it: the trial runs in this head's image`);
      chosen = own;
    }
    await s.initDependencyCache(chosen ?? trialImage(), true);
    // GY-4226: give concurrent local trials sharing a kept tree their own private .graphyard bind mount.
    const keptOverlays: [string, string][] = s.kept ? [[await mkdtemp(join(s.checkout!.directory, 'state-')), join(s.kept, '.graphyard')]] : [];
    if (s.kept) await mkdir(join(s.kept, '.graphyard'), { recursive: true });
    s.boundary = trialContainerBoundary([s.checkout!.directory, s.place, s.kept, s.temporary, s.home], [...trialContainerDependencies(s.input.root), ...(s.warm ? [s.warm] : [])], Date.now() + s.remaining(), { ...await trialLoad(s.input.root, s.input.key === gateTrialKey ? 'gate' : 'merge', s.cpu.cores(), s.input.cores ?? availableParallelism()), owner: trialStartOwner(s.input.root, s.input.mergeSha) }, chosen ?? undefined, keptOverlays);
    s.wrapper = s.boundary(); s.unqueued = s.boundary(undefined, false); s.runImage = chosen ?? undefined;
  };
  s.holds = async (path: string) => {
    try { await s.gitRoot(['cat-file', '-e', `${s.input.mergeSha}:${path}`]); return true; }
    catch { /* absent, or unreadable: the listing below tells them apart */ }
    let listing: string;
    try { listing = await s.gitRoot(['ls-tree', '--name-only', s.input.mergeSha, '--', path]); }
    catch (error) {
      const out = s.output(error);
      s.log.push(`$ git ls-tree --name-only ${s.input.mergeSha} -- ${path}\n${out}\n${s.ending(error)}`);
      if (s.isTimedOut(error) || s.now() >= s.deadline) throw s.timeoutError('install');
      const ended = s.endedOf(error, out);
      throw s.runnerFailure('install', { ...ended, cause: ended.cause ?? `could not read ${path} from ${s.input.mergeSha.slice(0, 12)}` });
    }
    return listing.split('\n').some((line: any) => line.trim() === path);
  };
  s.prepareRemote = async (): Promise<TrialRun | boolean> => {
    const target = s.input.trialHost!, shortHost = machineName(target);
    s.enterStep(`checkout on ${shortHost}`);
    const transport = s.input.remote?.transport ?? shardSshSession(s.run);
    let session: ReturnType<typeof remoteShardSession> | null = null;
    const closeTransport = () => (session ? session.close() : !s.input.remote?.transport ? transport.close() : Promise.resolve()).catch(() => {});
    try {
      const checked = await s.readRemoteHost(transport, target, shortHost, (reading: any) => supportsNetworkedE2e(reading.verbs) ? null : 'helper lacks run-e2e:1');
      if ('why' in checked) { s.log.push(`[remote] trial host ${target} is not ready (${checked.why}); falling back to this machine`); await closeTransport(); return false; }
      if (s.input.changedFiles.includes(trialDockerfile) || await s.holds(trialDockerfile)) {
        const imaged = await s.withLocalFallbackSlot('trial image build', async () => { await s.prepare(); return s.image(); });
        if (imaged) { await closeTransport(); return imaged; }
      } else await s.initDependencyCache(s.runImage ?? trialImage(), false);
      session = s.openRemoteSession(transport, [checked.reading], { onLog: s.onRemoteLog });
      await session!.ready(target);
      s.remoteTrial = { host: target, shortHost, reading: checked.reading, transport, session, stepIndex: s.firstRemoteStepIndex }; s.trialRunHost = shortHost;
      return true;
    } catch (error) {
      await closeTransport();
      if (error instanceof HostDroppedError) { s.log.push(`[remote] trial host ${target} dropped checkout (${error.reason}); falling back to this machine`); return false; }
      throw error;
    }
  };
  s.scan = async (): Promise<TrialRun | undefined> => {
    const scanFn = s.input.secretScan === false ? null : s.input.secretScan ?? (underTestRunner() ? null : runSecretScan);
    if (!scanFn) return;
    s.enterStep(s.stepLabelFor('scan'));
    const badScanStatus = (ended: TrialEnded) => s.runnerFailure('install', { ...ended, cause: ended.cause ?? (ended.signal ? undefined : `gitleaks exited with status ${ended.status ?? 'unknown'}, not its findings status`) });
    const secretFound = () => { s.enter('build'); return s.failBuild(['secret-scan']); };
    if (s.remoteTrial && scanFn === runSecretScan) {
      const args = secretScanArgv('.', 'gitleaks', await s.holds(gitleaksIgnorePath), s.input.baseTip);
      const remote = await s.remoteStep('install', ['/bin/sh', '-c', 'command -v gitleaks >/dev/null 2>&1 || exit 127; exec "$@"', 'sh', ...args]);
      if (remote.ok) return;
      if (remote.status === 1) return secretFound();
      if (remote.status !== 127) throw badScanStatus(remote);
    }
    const useRoot = !!(s.remoteTrial && !s.localPrepared), scanCwd = useRoot ? s.input.root : s.worktree;
    const scanned = await scanFn({ worktree: scanCwd, ...(useRoot ? { head: s.input.mergeSha } : {}), cacheDirectory: secretScanCacheDirectory(s.input.base), run: s.run, timeoutMs: s.remaining(), ...(s.input.baseTip ? { baseTip: s.input.baseTip } : {}) });
    if (!scanned.ok) {
      s.log.push(`$ ${secretScanArgv(scanCwd, undefined, undefined, s.input.baseTip, useRoot ? s.input.mergeSha : 'HEAD').join(' ')}\n${scanned.detail}`);
      if (scanned.unavailable) throw s.runnerFailure('install', { ok: false, out: scanned.detail, status: null, signal: null, cause: scanned.detail });
      if (scanned.execution) {
        if (scanned.execution.timedOut || s.now() >= s.deadline) throw s.timeoutError('install');
        throw badScanStatus(s.endedOf(scanned.execution, scanned.detail));
      }
      return secretFound();
    }
  };
  s.affectedFromGit = async () => {
    const yaml = await s.gitShow('pnpm-workspace.yaml').catch(() => '');
    const tree = (await s.gitRoot(['ls-tree', '-r', '--name-only', s.input.mergeSha]).catch(() => '')).split('\n').filter((f: any) => f === 'package.json' || f.endsWith('/package.json'));
    let pkgDirs: string[] = [];
    const manifests = new Map<string, Record<string, unknown>>();
    const initial = affectedPackagesFrom(s.input.changedFiles, yaml, patterns => {
      const pos = patterns.filter(p => !p.startsWith('!')).map(p => `${p.replace(/\/+$/, '')}/package.json`);
      const neg = ['**/node_modules/**', ...patterns.filter(p => p.startsWith('!')).map(p => `${p.slice(1).replace(/\/+$/, '')}/package.json`)];
      return (pkgDirs = tree.filter((f: any) => pos.some(p => matchesGlob(f, p)) && !neg.some(n => matchesGlob(f, n))).map(dirname));
    }, dir => manifests.get(dir) ?? {});
    if (!pkgDirs.length) return initial;
    await Promise.all(pkgDirs.map(async dir => { try { manifests.set(dir, JSON.parse(await s.gitShow(`${dir}/package.json`)) ?? {}); } catch { manifests.set(dir, {}); } }));
    return affectedPackagesFrom(s.input.changedFiles, yaml, () => pkgDirs, dir => manifests.get(dir) ?? {});
  };
  s.installAndBuild = async (options: { remote?: boolean; build?: boolean; keepStep?: boolean } = {}): Promise<TrialRun | undefined> => {
    const remote = !!options.remote, wantBuild = options.build !== false, keepStep = !!options.keepStep;
    const runStep = async (stepPhase: 'install' | 'build', argv: readonly string[], baseEnv: NodeJS.ProcessEnv, allowTurbo = false) => {
      const ran = await s.fetching(stepPhase, remote
        ? () => s.remoteStep(stepPhase, argv, undefined, { network: true })
        : () => { const resolved = s.resolvePnpmArgv(argv, baseEnv, allowTurbo); return s.child(stepPhase, resolved.command, resolved.args, { env: resolved.env }); });
      if (!remote) {
        if (s.hostEnded(ran) || s.toolchainStartFailed(ran)) throw s.runnerFailure(stepPhase, ran);
        s.readOnly(stepPhase, ran);
      }
      if (!ran.ok) return s.failBuild([], { failingCase: buildStepFailure(`the ${stepPhase} step ${argv.join(' ')}`, ran).failingStep });
    };
    if (remote || !s.localDepsReady) {
      if (!keepStep) s.enterStep(s.stepLabelFor('install', !remote));
      s.nodePackage = await s.holds('package.json');
      if (s.nodePackage) {
        const manifest = await s.readCheckoutFile('package.json', remote).catch(() => undefined);
        s.manager = remote
          ? packageManagerFrom({ pnpmLock: await s.holds('pnpm-lock.yaml'), workspace: await s.holds('pnpm-workspace.yaml'), turboJson: await s.holds('turbo.json'), manifest })
          : packageManager(s.worktree);
        if (s.manager.name === 'pnpm' && s.manager.workspace) {
          const selected = remote ? await s.affectedFromGit() : affectedPackages(s.worktree, s.input.changedFiles);
          s.log.push(`affected packages: ${selected.summary}`);
          s.affected = selected.packages;
        }
        const scriptsParsed = () => { try { s.packageScripts = manifest === undefined ? undefined : JSON.parse(manifest)?.scripts; return true; } catch { s.enter('build'); return false; } };
        if (remote && !scriptsParsed()) return s.failBuild();
        if (!remote) s.env = { ...s.env, PATH: (await pinnedNodePath(s.worktree, s.env.PATH, async (command: any, args: any) => { const ran = await s.child('install', command, args, { env: npmCiEnvironment(s.env) }); if (!ran.ok) throw s.runnerFailure('install', ran); return ran.out; }))! };
        if (!remote && s.reused) {
          s.log.push(`build of ${s.input.mergeSha.slice(0, 12)} reused: an earlier pass already built this commit`);
          if (!keepStep) { s.enter('build'); s.enterStep('build: reused'); }
          s.localBuilt = true;
        } else {
          const hasNpmLock = s.manager.name === 'npm' && await s.holds('package-lock.json');
          let skippedLocal = false;
          if (!remote && s.manager.name === 'npm') {
            const lockfile = (dir: string) => readFile(join(dir, 'package-lock.json'), 'utf8').catch(() => null);
            const [own, merged] = await Promise.all([lockfile(s.input.root), lockfile(s.worktree)]);
            if (!s.kept && existsSync(join(s.input.root, 'node_modules')) && own !== null && own === merged) { await symlink(join(s.input.root, 'node_modules'), join(s.worktree, 'node_modules')); skippedLocal = true; }
            else if (s.warm) {
              await (s.kept ? cp(s.warm, join(s.worktree, 'node_modules'), { recursive: true, verbatimSymlinks: true }) : symlink(s.warm, join(s.worktree, 'node_modules')));
              s.log.push(`dependency image ${s.dependencies!.slice(0, 12)} reused: the same trial image and lockfile installed before, so nothing is installed`);
              skippedLocal = true;
            }
          }
          if (remote && hasNpmLock) s.log.push('dependency image reused in warm image');
          else if (!skippedLocal && (s.manager.name === 'pnpm' || hasNpmLock)) {
            const failed = await runStep('install', installArgv(s.manager), npmCiEnvironment(s.env));
            if (failed) return failed;
            if (!remote && s.manager.name === 'npm' && s.dependencies) {
              await commitDependencies(s.caches, s.dependencies, join(s.worktree, 'node_modules'))
                .then(() => s.log.push(`dependency image ${s.dependencies!.slice(0, 12)} committed for later trials with the same trial image and lockfile`),
                  (error: any) => s.log.push(`the dependency image was not committed (the next trial installs again): ${errorMessage(error)}`));
            }
          }
        }
        if (!remote && !scriptsParsed()) return s.failBuild();
      }
      if (!remote) s.localDepsReady = true;
    }
    if (!wantBuild || (!remote && s.localBuilt)) return;
    if (s.nodePackage && (remote || !s.reused)) {
      const declaredBuild = declaredBuildArgvFromText(await s.readCheckoutFile('graphyard.json', remote).catch(() => null), s.manager);
      const argv = declaredBuild ?? buildArgv(s.manager, !remote && s.kept ? null : s.affected);
      if (argv && (declaredBuild || s.packageScripts === undefined || s.packageScripts?.build || (s.manager.name === 'pnpm' && s.manager.workspace))) {
        if (!keepStep) { s.enter('build'); s.enterStep(s.stepLabelFor('build', !remote)); }
        const failed = await runStep('build', argv, s.env, true);
        if (failed) return failed;
      }
    }
    if (!remote) {
      if (s.kept && !s.reused) { await writeFile(keptBaseBuildMarker(s.keptEntry!), `${new Date().toISOString()}\n`).catch(() => {}); if (!s.needsExclusive) await s.releaseKeptLock(); }
      s.localBuilt = true;
    }
  };
  s.ensureLocalReady = async (options?: { build?: boolean }) => {
    const wantBuild = options?.build !== false;
    if (s.localDepsReady && (!wantBuild || s.localBuilt)) return;
    await s.readyGate(async () => {
      if (s.localDepsReady && (!wantBuild || s.localBuilt)) return;
      const keepStep = s.remoteTrial !== null;
      await s.prepare();
      if (!s.boundary) await s.image({ keepStep });
      await s.installAndBuild({ remote: false, build: wantBuild, keepStep });
    });
  };
  s.remoteTrialReady = async (checkLabel: string): Promise<boolean> => {
    if (!s.remoteTrial) return false;
    const checked = await s.readRemoteHost(s.remoteTrial.transport, s.remoteTrial.host, s.remoteTrial.shortHost);
    if ('why' in checked) { s.log.push(`[remote] check ${checkLabel} runs on this machine: ${s.remoteTrial.host} is ${checked.why}`); return false; }
    s.remoteTrial.reading = checked.reading;
    return true;
  };
  s.onHost = async (check: RepositoryTrialCheck): Promise<TrialEnded | null> => {
    const here = (reason: string, from: readonly string[] = []) => {
      s.log.push(`[remote] check ${check.check} runs on this machine: ${reason}`);
      for (const host of from) s.input.onHostCheck?.({ check: check.check, host, fallback: reason.slice(0, 500) });
      return null;
    };
    const runCheckOnHost = async (session: ReturnType<typeof remoteShardSession>, hostName: string, stepHost: string, hostCores: number): Promise<TrialEnded | null> => {
      try {
        s.enterStep(`tests: ${check.check} on ${stepHost}`);
        const services = check.services!.map(({ service, port }) => ({ service, port }));
        const probe = tcpAcceptProbe(services.map(({ service, port }) => ({ host: service, port })), 120_000);
        const ended = await session!.check(hostName, { file: check.services![0]!.file, services, cpus: Math.max(1, hostCores),
          argv: ['/bin/sh', '-c', `${probe.map(shellQuote).join(' ')} && exec ${check.argv.map(shellQuote).join(' ')}`] });
        s.input.onHostCheck?.({ check: check.check, host: hostName });
        for (const { step, ms } of ended.steps) s.input.onTiming?.(`${step}: ${check.check} on ${hostName}`, ms);
        s.log.push(`[remote] check ${check.check} ran on ${hostName}: ${ended.steps.map(({ step, ms }) => `${step} ${s.stepSeconds(ms)}`).join(', ')}`, `$ [${hostName}] ${check.argv.join(' ')}\n${ended.out}`);
        return s.remoteEnded({ ok: ended.status === 0, out: ended.out, status: ended.status });
      } catch (error) {
        if (error instanceof HostDroppedError) { if (/CPU sensor|too hot/i.test(error.reason)) await s.recordHeat('check', 1, [error.host]); return here(error.message, [error.host]); }
        if (s.isTimedOut(error)) throw s.timeoutError('tests');
        throw error;
      }
    };
    if (s.remoteTrial?.reading.compose) return await s.remoteTrialReady(check.check) ? runCheckOnHost(s.remoteTrial.session, s.remoteTrial.host, s.remoteTrial.shortHost, s.remoteTrial.reading.cores) : null;
    const hosts = s.input.remote?.hosts ?? await shardHosts();
    if (!hosts.length) return here('no compute host is added');
    const transport = s.input.remote?.transport ?? shardSshSession(s.run);
    let session: ReturnType<typeof remoteShardSession> | null = null;
    try {
      const readHosts = s.readHostsFor(transport);
      const readings = await s.rereadHot(readHosts, (await readHosts(hosts)).slice(1), (reading: any) => Boolean(reading.compose));
      session = s.openRemoteSession(transport, readings, { onLog: s.onRemoteLog });
      const host = readings.filter((reading: any) => readyHost(reading) && reading.compose)
        .sort((a: any, b: any) => Number(supportsCheckImages(b.verbs)) - Number(supportsCheckImages(a.verbs)) || realFreeCores(b) - realFreeCores(a))[0];
      if (!host) {
        const hotHosts = readings.filter((reading: any) => !reading.away && reading.compose && !underHeatLimit(reading)).map((reading: any) => reading.name);
        if (hotHosts.length) await s.recordHeat('check', 1, hotHosts);
        return here(`no host is ready (${readings.map((reading: any) => `${reading.name}: ${reading.away ? reading.reason ?? 'away' : !reading.compose ? 'no Docker Compose plugin: install docker-compose-plugin there' : isOverloadedHost(reading) ? overloadedHostReason(reading) : reading.reason ?? 'too hot'}`).join('; ')})`, readings.map((reading: any) => reading.name));
      }
      return await runCheckOnHost(session as any, host.name, host.name, host.cores);
    } finally { await (session ? session.close() : transport.close()); }
  };
  s.withRestoredOverlay = async <T>(files: readonly string[], releaseLock: boolean, body: () => Promise<T>): Promise<T> => {
    if (!files.length) return body();
    await s.ensureLocalReady({ build: true });
    await s.gitAt(s.worktree, ['restore', '--source', s.input.e2eFrom!, '--staged', '--worktree', '--', ...files]);
    try { return await body(); }
    finally {
      try { await s.gitAt(s.worktree, ['restore', '--source', s.input.mergeSha, '--staged', '--worktree', '--', ...files]); }
      finally { if (releaseLock) await s.releaseKeptLock(); }
    }
  };
}
