import './goals.css';
import { useEffect, useState, type ReactNode } from 'react';
import { goalName } from '../../src/model/project-memory';
import { isClosed, type Work } from '../../src/model';
import { formatDuration } from '../../src/model/duration';
import { plainStage } from '../../src/model/plain-stage';
import { verifiedLive } from '../../src/model/dashboard-snapshot';
import { releaseView } from '../../src/model/release';
import { EmptyState, MoreDetails, PageHeader } from '../components/page-layout';
import type { Dashboard } from './dashboard';

/** Default rows before a list expands; any longer list shows this many and a count. */
const preview = 5;
/** The most items a goal panel lists once expanded; Open in Work shows them all. */
const panelCap = 20;

/** A short list: five rows, then a count that expands to the rest. */
function ShortList({ items, label, render }: { items: string[]; label: string; render: (id: string) => ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? items : items.slice(0, preview);
  return <section className="panel goal-rows" aria-label={label}>
    <ul>{shown.map(render)}</ul>
    {items.length > preview && <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer' : `Show ${items.length - preview} more`}</button>}
  </section>;
}

/**
 * GY-4953, GY-4956: the Goals destination. Each open goal is one row: its name and how many of its
 * changes are verified live. A row opens the goal: its target, verified live and the outcome check as
 * two separate facts, and its items with their status.
 */
export default function GoalsPage(dashboard: Dashboard) {
  const { work, counts, status, setDelegating } = dashboard;
  const [open, setOpen] = useState<string | null>(null);
  const release = releaseView(status);
  const tally = (goal: string) => {
    const all = work.filter(w => w.goal && goalName(w.goal) === goal && !isClosed(w));
    return counts?.goals[goal] ?? { shipped: all.filter(w => w.stage === 'done').length, total: all.length, verifiedLive: all.filter(w => verifiedLive(w, release.environment)).length };
  };
  const goals = [...new Set(work.flatMap(w => w.goal && w.stage !== 'done' && !isClosed(w) ? [goalName(w.goal)] : []))].sort((a, b) => a.localeCompare(b));
  if (open && goals.includes(open)) return <GoalPanel key={open} dashboard={dashboard} goal={open} tally={tally(open)} onBack={() => setOpen(null)}/>;
  const admin = status?.actor?.role === 'admin';
  return <>
    <PageHeader title="Goals" fact={`${goals.length} open`}/>
    {goals.length ? <ShortList items={goals} label="Open goals" render={goal => { const { verifiedLive: verified = 0, total } = tally(goal);
      return <li key={goal}><button type="button" className="goal-row" data-goal={goal} onClick={() => setOpen(goal)}>
        <span className="goal-name">{goal}<span className="track" aria-hidden="true"><b style={{ width: `${total ? verified / total * 100 : 0}%` }}/></span></span>
        <span className="muted">{verified}/{total} verified live ›</span>
      </button></li>; }}/>
      : <EmptyState title="No open goals." action={admin && <button type="button" onClick={() => setDelegating(true)}>Delegate goal</button>}/>}
  </>;
}

type Outcome = 'Not measured' | 'Pending' | 'Failing' | 'Met';

/**
 * The outcome check: the goal's criteria that state its success criterion. Met once every item carrying
 * one is delivered, failing when a trusted check of one failed on the current head, else pending; not
 * measured while no item carries it. Verified live is the separate delivery fact.
 */
export function outcomeCheck(items: Work[], target: string | null): Outcome {
  const wanted = target?.trim().toLowerCase();
  const carrying = wanted ? items.filter(w => w.criteria.some(ac => ac.text.trim().toLowerCase() === wanted)) : [];
  if (!carrying.length) return 'Not measured';
  if (carrying.every(w => w.stage === 'done')) return 'Met';
  const failing = carrying.some(w => w.criteria.filter(ac => ac.text.trim().toLowerCase() === wanted).some(ac => ac.proofs.some(proof =>
    w.evidence?.findLast(e => e.proof === proof && e.trusted && e.sha === w.candidate?.sha)?.result === 'fail')));
  return failing ? 'Failing' : 'Pending';
}

function GoalPanel({ dashboard, goal, tally, onBack }: { dashboard: Dashboard; goal: string; tally: { shipped: number; total: number; verifiedLive?: number }; onBack(): void }) {
  const { work, status, observedAt, api, setSelected, setQuery, setView } = dashboard;
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  const release = releaseView(status);
  const items = work.filter(w => w.goal && goalName(w.goal) === goal && !isClosed(w)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  // The item Delegate goal filed carries the success criterion as its why; it is the goal's first item titled as the goal.
  const first = items.find(w => w.title === goal) ?? items[0];
  const [target, setTarget] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!first) return;
    let active = true;
    void api(`work/${encodeURIComponent(first.key)}`).then((item: Work) => {
      if (active) setTarget(item.why?.trim() || null);
    }, () => {});
    return () => { active = false; };
  }, [first?.key, api]);
  const outcome = outcomeCheck(items, target);
  const open = items.filter(w => w.stage !== 'done');
  const merged = (w: Work) => w.delivery?.mergedAt ?? w.stageEnteredAt ?? '';
  const ordered = [...open, ...items.filter(w => w.stage === 'done').sort((a, b) => merged(b).localeCompare(merged(a)))].slice(0, panelCap);
  const listed = expanded ? ordered : ordered.slice(0, preview);
  const openInWork = () => { setQuery(goal); setView('work'); };
  return <>
    <PageHeader title={goal} fact={`${open.length} open · ${tally.shipped} merged`} actions={<button type="button" className="text-button" onClick={onBack}>← All goals</button>}/>
    <section className="panel goal-panel" aria-label="Goal">
      <dl className="goal-facts">
        <dt>Target</dt><dd>{target ?? 'Not set'}</dd>
        <dt>Verified live</dt><dd data-fact="verified">{tally.verifiedLive ?? 0} of {tally.total} changes</dd>
        <dt>Outcome check</dt><dd data-fact="outcome">{outcome}</dd>
      </dl>
    </section>
    <section className="panel goal-rows" aria-label="Goal items"><ul>{listed.map(w => {
      const since = Date.parse(w.stageEnteredAt ?? w.updatedAt);
      return <li key={w.id}><button type="button" className="goal-row" data-item={w.key} onClick={() => setSelected(w.id)}>
        <span className="goal-name">{w.title}</span>
        <span className="muted">{plainStage(w, now, release)}{Number.isFinite(since) && ` · ${formatDuration((now - since) / 60000)}`}</span>
      </button></li>; })}</ul>
      {ordered.length > preview && <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer' : `Show ${ordered.length - preview} more`}</button>}
      <button type="button" className="text-button" onClick={openInWork}>Open in Work ›</button>
    </section>
    <MoreDetails summary="Details"><p>{first && `Filed as ${first.key} · `}{listed.length} of {tally.total} items listed</p></MoreDetails>
  </>;
}
