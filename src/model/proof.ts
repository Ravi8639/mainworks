import type { Principal } from './work.js';
/**
 * The post-deployment smoke proof. It is required through the work policy, never through an
 * acceptance criterion: a criterion gates the merge, and nothing is deployed before the merge.
 */
export const deploySmokeProof = 'e2e:deploy-smoke';
/**
 * GY-4900: the shared smoke case's proof. The batch gate runs smoke once on each merged batch, so an
 * item's merge trial leaves it out and runs the item's affected tests and its other bound cases; the
 * gate's verdict on a commit holding the item's merge is what meets an `e2e:smoke` criterion.
 */
export const smokeProof = 'e2e:smoke';
/** A merge that changes or adds a smoke step (any file under e2e/cases/smoke*) runs smoke in its own trial; an entry that names no path changes none. */
export const smokeStepFile = (path: string) => String(path ?? '').startsWith('e2e/cases/smoke');
/**
 * A criterion that binds `proof` and anchors it to the head ("from this head …") asks the trial
 * itself to run it: a re-land of a merge the gate reverted for smoke carries one, so its trial
 * proves the fix before it merges again.
 */
export const proofFromHead = (criterion: { text: string; proofs: readonly string[] }, proof: string) =>
  criterion.proofs.includes(proof) && /\bfrom\s+this\s+head\b/i.test(criterion.text);
export function proofMatchesGrant(pattern: string, proof: string): boolean {
  const separator = pattern.indexOf(':');
  const kind = pattern.slice(0, separator), scope = pattern.slice(separator + 1);
  if (!proof.startsWith(`${kind}:`)) return false;
  const name = proof.slice(kind.length + 1);
  if (!name) return false;
  if (scope === '*') return true;
  // A bounded prefix authorizes strictly below its own path segment, never the
  // segment itself and never a sibling that merely shares a textual prefix.
  if (scope.endsWith('/*')) { const prefix = scope.slice(0, -1); return name.startsWith(prefix) && name.length > prefix.length; }
  return name === scope;
}
export const grantsAuthorize = (patterns: readonly string[], proof: string) => patterns.some(pattern => proofMatchesGrant(pattern, proof));
/** Roles that can never hold proof authority, whatever their roster entry says. */
export const ungrantableRoles = ['worker', 'reader', 'coordinator', 'operator-agent'] as const;
/** One principal's proof authority: an admin or a producer proves exactly its roster patterns, no other role proves anything. */
export interface ProofAuthority { principalId: string; role: Principal['role']; patterns: string[] }
export const proofAuthority = (principal: Pick<Principal, 'id' | 'role' | 'proofs'>): ProofAuthority => ({ principalId: principal.id, role: principal.role,
  patterns: principal.role === 'admin' || principal.role === 'producer' ? [...principal.proofs ?? []] : [] });
/** The single authorization question every trusted-evidence path asks. */
export const authorizedForProof = (actor: Pick<Principal, 'id' | 'role' | 'proofs'>, proof: string) =>
  !(ungrantableRoles as readonly string[]).includes(actor.role) && grantsAuthorize(proofAuthority(actor).patterns, proof);
/**
 * Required proof names no configured principal may produce. A manual proof the work names in
 * `producerProofs` is run by a producer session, never attested, so an admin's `manual:*` pattern does not cover it.
 */
export const unauthorizedProofs = (principals: readonly Pick<Principal, 'id' | 'role' | 'proofs'>[], proofs: readonly string[], producerProofs: readonly string[] = []) =>
  proofs.filter(proof => !proof.startsWith('human:') && !principals.some(principal => (principal.role === 'producer' || !producerProofs.includes(proof)) && authorizedForProof(principal, proof)));
