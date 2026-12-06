// Concern: GY-5004 — each runtime account has exactly one login home, the directory on its host its
// runtime's sign-in lives in. Local and remote sessions both read that one home, accounts sharing it
// share its sign-in state, and a signed-out home shows one line naming the one command to run.
import type { AgentRegistry, FleetAccount } from './registry.js';

/** The runtime default login home, relative to the host's home, when an account names none. */
const defaultHomes: Record<string, { variable: string; dir: string }> = {
  claude: { variable: 'CLAUDE_CONFIG_DIR', dir: '.claude' },
  codex: { variable: 'CODEX_HOME', dir: '.codex' },
  cursor: { variable: 'CURSOR_CONFIG_DIR', dir: '.cursor' },
  opencode: { variable: 'XDG_DATA_HOME', dir: '.local/share' },
};
const loginCommands: Record<string, string> = { claude: 'claude auth login', codex: 'codex login', cursor: 'agent login', opencode: 'opencode auth login' };

/** `~/<dir>` for a runtime with a known default login home, else null. */
export const runtimeDefaultHome = (kind: string) => defaultHomes[kind] ? `~/${defaultHomes[kind]!.dir}` : null;

export interface AccountLoginHome { host: string; kind: string; home: string }

/** An account's one login home: its registered home, or `~/<runtime default>` on its host. */
export function accountLoginHome(registry: Pick<AgentRegistry, 'runtimes'>, account: Pick<FleetAccount, 'runtime' | 'credential'>): AccountLoginHome {
  const kind = registry.runtimes.find(runtime => runtime.name === account.runtime)?.launch.kind ?? account.runtime;
  return { host: account.credential.host, kind, home: account.credential.home ?? runtimeDefaultHome(kind) ?? '~' };
}

/** Expand a `~/` login home against the home directory of the machine that reads it. */
export const expandLoginHome = (home: string, userHome: string) => home === '~' ? userHome : home.startsWith('~/') ? `${userHome}/${home.slice(2)}` : home;

const sameHome = (a: AccountLoginHome, b: AccountLoginHome) => a.host === b.host && a.kind === b.kind && a.home === b.home;

/** Another enabled account on the same login home that a check found signed out, or null. */
export function signedOutSibling(registry: Pick<AgentRegistry, 'runtimes' | 'accounts'>, account: FleetAccount): FleetAccount | null {
  const home = accountLoginHome(registry, account);
  return registry.accounts.find(other => other.name !== account.name && other.enabled && other.quota.loggedIn === false && sameHome(accountLoginHome(registry, other), home)) ?? null;
}

/** The one command that signs a runtime into its login home: the home variable set when the home is not the runtime's own default. */
export function loginHomeCommand(login: AccountLoginHome): string {
  const known = defaultHomes[login.kind], command = loginCommands[login.kind] ?? `${login.kind} login`;
  // cursor-agent reads its sign-in from $XDG_CONFIG_HOME/cursor/auth.json, so its home is applied there too, default or not (GY-3329).
  if (!known || (login.kind !== 'cursor' && login.home === `~/${known.dir}`)) return command;
  return `${known.variable}=${login.home}${login.kind === 'cursor' ? ` XDG_CONFIG_HOME=${login.home}` : ''} ${command}`;
}
