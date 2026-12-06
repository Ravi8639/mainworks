import { useEffect, useState } from 'react';
import type { Dashboard } from '../pages/dashboard';
import type { SreAction, SreActionsView } from '../../src/server/routes/sre-actions';
import { formatAge } from '../../src/model/duration';

const number = (value: number | null) => value === null ? '…' : String(Number(value.toFixed(2)));

/** GY-5034: one SRE action in one line — what changed, why, the number it expects to move, before and after. */
export function sreActionLine(action: SreAction) {
  if (action.kind === 'switch') return `SRE actions turned ${action.to} by ${action.by}`;
  return `${action.setting} ${action.from} → ${action.to} · ${action.reason} · ${action.metric} ${number(action.before)} → ${number(action.after)}`;
}

/** GY-5034: the Lead page's list of SRE actions, newest first, and whether they are off. */
export function SreActionList({ view, now }: { view: SreActionsView | null; now: number }) {
  if (!view) return null;
  return <section className="panel" aria-label="SRE actions" data-sre-actions>
    <h2>SRE actions <span className="count">{view.actions.filter(action => action.kind === 'action').length}</span></h2>
    {!view.enabled && <p className="amber" data-sre-off>SRE actions are off: none is recorded or applied until the owner turns them on in Settings › More.</p>}
    {view.actions.length > 0
      ? <ul className="lead-rows">{view.actions.map(action => <li key={action.id} data-kind={action.kind}><span title={sreActionLine(action)}>{sreActionLine(action)}</span><span className="muted">{formatAge(action.at, now)}</span></li>)}</ul>
      : <p className="muted">No SRE actions yet; each setting the SRE changes shows here.</p>}
  </section>;
}

/** GY-5034: Settings › More — the owner's off switch for SRE actions; each flip is recorded. */
export function SreActionSwitch({ api }: Pick<Dashboard, 'api'>) {
  const [view, setView] = useState<SreActionsView | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { void api('sre-actions').then(setView, (e: Error) => setError(e.message)); }, []);
  const flip = (enabled: boolean) => void api('sre-actions/switch', { enabled }).then((next: SreActionsView) => { setView(next); setError(''); }, (e: Error) => setError(e.message));
  return <div className="panel" data-sre-switch>
    <label><input type="checkbox" disabled={!view} checked={view?.enabled ?? false} onChange={event => flip(event.target.checked)}/> Allow SRE actions</label>
    <p className="muted">Off, no SRE action is recorded or applied. Each change is listed on the Lead page.</p>
    {error && <p role="alert" className="amber">{error}</p>}
  </div>;
}
