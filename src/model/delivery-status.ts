import type { GateRecord } from '../batch-gate.js';
import type { ServingReport } from '../deploy-watch.js';

/** Gate bootstrap alone is not a passed release check; health alone is not verification. */
export function deliveryStatus(serving: Pick<ServingReport, 'main' | 'pending'>, observed: { commit: string; at: string; stale: boolean } | null, gate: GateRecord | null) {
  const outcome = gate?.lastOutcome;
  const passed = !!gate?.verified && ((outcome?.outcome === 'verified' && outcome.tip === gate.verified) || gate.verifiedRuns?.some(run => run.at === gate.verifiedAt));
  const verified = passed && observed && !observed.stale && observed.commit === gate?.verified
    ? { commit: observed.commit, at: gate!.verifiedAt } : null;
  const flight = gate?.inFlight;
  return {
    main: serving.main, pending: serving.pending, observed, verified,
    check: {
      state: flight ? 'Running' : gate?.held ? 'Held' : outcome?.outcome === 'verified' ? 'Passed' : outcome ? 'Failed' : 'Pending',
      commit: flight?.tip ?? outcome?.tip ?? null,
      at: flight?.startedAt ?? outcome?.finishedAt ?? null,
      reason: gate?.held?.reason ?? outcome?.reason ?? null,
      cases: outcome?.cases ?? {},
    },
  };
}
