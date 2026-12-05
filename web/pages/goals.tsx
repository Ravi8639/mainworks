import { isClosed } from '../../src/model';
import { formatDuration } from '../../src/model/duration';
import { EmptyState, PageHeader } from '../components/page-layout';
import type { Dashboard } from './dashboard';

/**
 * GY-4953: the Goals destination. Each open goal is one row: its name, how many of its tasks
 * shipped, and how long it has been open. A row opens Work searched to that goal.
 */
export default function GoalsPage({ work, counts, observedAt, status, setCreating, setQuery, setView }: Dashboard) {
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  const goals = [...new Set(work.flatMap(w => w.goal && w.stage !== 'done' && !isClosed(w) ? [w.goal] : []))].sort((a, b) => a.localeCompare(b)).map(goal => {
    const all = work.filter(w => w.goal === goal && !isClosed(w));
    const { shipped, total } = counts?.goals[goal] ?? { shipped: all.filter(w => w.stage === 'done').length, total: all.length };
    const since = Math.min(...all.map(w => Date.parse(w.createdAt)));
    return { goal, shipped, total, age: Number.isFinite(since) ? formatDuration((now - since) / 60000) : '' };
  });
  const admin = status?.actor?.role === 'admin';
  return <>
    <PageHeader title="Goals" fact={`${goals.length} open`}/>
    {goals.length ? <section className="panel goal-rows" aria-label="Open goals"><ul>{goals.map(({ goal, shipped, total, age }) =>
      <li key={goal}><button type="button" className="goal-row" data-goal={goal} onClick={() => { setQuery(goal); setView('work'); }}>
        <span className="goal-name">{goal}<span className="track" aria-hidden="true"><b style={{ width: `${total ? shipped / total * 100 : 0}%` }}/></span></span>
        <span className="muted">{shipped}/{total} shipped{age && ` · ${age}`} ›</span>
      </button></li>)}</ul></section>
      : <EmptyState title="No open goals." action={admin && <button type="button" onClick={() => setCreating(true)}>Delegate goal</button>}/>}
  </>;
}
