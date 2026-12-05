import { useEffect, useState } from 'react';
import type { Work } from '../../src/model';
import type { Dashboard } from './dashboard';
import { PageHeader, PageSection } from '../components/page-layout';
import { hostOwnerAddKind, itemHumanOnlyRows, openHumanOnly } from '../../src/model/human-request';
import { humanAsk } from '../../src/model/human-ask';
import { formatDuration } from '../../src/model/duration';
import { classify, summarySentence, type BoardItem, type OpenGroup } from '../groups';
import type { Work } from '../../src/model';
import { workState } from '../work-state';
import HomeBrief from '../components/home-brief';
import { HomeStatus } from '../components/home';
import { hasMergedWork } from '../../src/model/first-run';
import FirstRunPage from './first-run';
import { hostsNeedingUpdate, hostUpdateCommand } from '../components/top-bar';
import { machineName } from '../../src/model/machine-load';
import FirstTimeChecklist from '../components/home-checklist';
import TaskKey from '../components/task-key';
import { normaliseFailureLine } from '../../src/model/incidents';
import { plainStatus } from '../../src/model/plain-status';
import type { FlowReport } from '../../src/server/flow';

const stageLabel: Partial<Record<Work['stage'], string>> = { ready: 'Starting', build: 'Building', review: 'In review', test: 'Testing', acceptance: 'Proving', merge: 'Merging' };

interface BottleneckGroup {
  key: string;
  label: string;
  items: Work[];
  oldestAt: number;
}

/** A group's cause in its first item's own words; the key that names only that item stays off, since the item is listed under it. */
const cause = (raw: string, key: string) => raw.replace(new RegExp(`\\b${key}\\b`), '').replace(/\(\s*\)/g, '').replace(/\s{2,}/g, ' ').trim() || raw;

/** Group blocked items by shared normalised root-cause blocker so repeated faults collapse into one line. */
function groupBottlenecks(items: Work[], now: number): BottleneckGroup[] {
  const groups = new Map<string, BottleneckGroup>();
  for (const item of items) {
    const raw = item.blocker?.trim() || plainStatus(item, now).blocking || 'Blocked';
    const cleaned = normaliseFailureLine(raw).replace(/\(\s*\)\s*$/, '').trim();
    const label = cause(raw, item.key);
    const key = (cleaned || raw).toLowerCase();
    const at = Date.parse(item.blockedAt ?? item.stageEnteredAt);
    const ts = Number.isFinite(at) ? at : now;
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(item);
      if (ts < existing.oldestAt) existing.oldestAt = ts;
    } else {
      groups.set(key, { key, label, items: [item], oldestAt: ts });
    }
  }
  return [...groups.values()].sort((a, b) => b.items.length - a.items.length || a.oldestAt - b.oldestAt);
}

/**
 * The Home factory console (GY-4763): compact inline Needs You strip (when owner asks exist),
 * 4 scannable KPI tiles (Throughput, First-Pass Yield, Release check, Fleet/Compute),
 * then what changed since the last visit, and the Active/Bottlenecks split above the fold.
 */
export default function HomePage(dashboard: Dashboard) {
  const { work, board, status, observedAt, api, setView, setFilter, setSelected, setCreating } = dashboard;
  const [flow, setFlow] = useState<FlowReport | null>(null);
  useEffect(() => {
    let active = true;
    if (typeof api === 'function') {
      void Promise.resolve(api('flow')).then(value => { if (active && value && typeof value === 'object') setFlow(value); }, () => {});
    }
    return () => { active = false; };
  }, [api]);

  // GY-4787: the first dashboard snapshot holds open items only, so an install with deliveries counts as started even before its closed rows arrive.
  if (!(dashboard.counts?.delivered ?? 0) && !hasMergedWork(work)) return <FirstRunPage {...dashboard}/>;

  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  const rows = [...(status?.humanOnly ?? openHumanOnly(work.map(item => ({ work: item })), now))].sort((a, b) => b.waitedMs - a.waitedMs);
  // GY-4345: a machine whose helper cannot self-update is run in a terminal, never answered here; the server raises its row from the loop's hosts.
  const ownerAdds = rows.filter(row => row.rule === hostOwnerAddKind);
  const requests = itemHumanOnlyRows(rows);
  const { byGroup } = classify(work, now);
  const byId = new Map(work.map(item => [item.id, item]));
  const openEntries: { item: Work; group: OpenGroup; queued?: boolean }[] = board
    ? (Object.values(board.groups).flat() as BoardItem[]).flatMap(entry => byId.has(entry.id) ? [{ item: byId.get(entry.id)!, group: entry.group, queued: Boolean(entry.queue) }] : [])
    : (Object.entries(byGroup) as [OpenGroup, Work[]][]).flatMap(([group, items]) => items.map(item => ({ item, group })));
  const counts: Record<OpenGroup, number> = { 'needs-you': 0, blocked: 0, moving: 0, 'up-next': 0, backlog: 0 };
  for (const { item, group, queued } of openEntries) {
    if (group === 'needs-you') { counts['needs-you']++; continue; }
    if (workState(item, group, now, { queued }).blocked) counts.blocked++;
    else counts[group === 'blocked' ? 'moving' : group]++;
  }
  const activeItems = openEntries.filter(({ item, group, queued }) => (group === 'moving' || group === 'blocked') && !workState(item, group, now, { queued }).blocked).map(({ item }) => item);
  const blockedItems = openEntries.filter(({ item, group, queued }) => group !== 'needs-you' && workState(item, group, now, { queued }).blocked).map(({ item }) => item);
  const bottlenecks = groupBottlenecks(blockedItems, now);
  const stall = typeof status?.setup?.stallAlarm === 'string' ? status.setup.stallAlarm : null;
  const admin = status?.actor?.role === 'admin';
  // GY-3827: each test machine whose helper is older than this release waits on its owner's one-time prepare.
  const outdated = hostsNeedingUpdate(status);
  const local = Array.isArray(status?.hosts) ? status.hosts.find((host: { local?: unknown; host?: unknown }) => host?.local === true && typeof host.host === 'string')?.host : undefined;
  const coordinator = local ? machineName(local) : 'the main machine';
  const needs = requests.length + outdated.length + ownerAdds.length;
  const fact = work.length === 0 ? 'The yard is quiet.' : summarySentence(counts);

  return <div className="home-console">
    {needs > 0 && <section className="panel work-group group-needs-you home-needs-strip" data-needs-you-strip aria-label="Needs you">
      <h2>Needs you <span className="count">{needs}</span><button type="button" className="text-button push" onClick={() => setView('needs-you')}>Open all requests →</button></h2>
      <ul className="shipped-list">{outdated.map(host => <li key={host} data-host-action={host}>
        <strong>{machineName(host)}</strong>
        <span>Takes no test work until a one-time update; updating it moves test work off {coordinator}.</span>
        <span>In a terminal here, run <span className="mono">{hostUpdateCommand(host)}</span>.</span>
      </li>)}{ownerAdds.map(row => <li key={`owner-add:${row.work}`} data-host-owner-add={row.work}>
        <strong>{row.work}</strong>
        <span>Old helper cannot self-update.</span>
        <span>Run <span className="mono">{row.request.needed}</span> once (sudo asked once).</span>
      </li>)}{requests.slice(0, 3).map(row => <li key={row.request.id}>
        <span className="task-cell"><TaskKey itemKey={row.work}/><strong>{row.title}</strong></span>
        <span className="home-need-ask">{humanAsk(row.request)}</span>
        <span className="muted">waiting {formatDuration(row.waitedMs / 60000)}</span>
        <button type="button" className="decide push compact-btn" onClick={() => setSelected(row.id)}>Review request</button>
      </li>)}</ul>
    </section>}

    <HomeStatus counts={dashboard.counts} work={work} status={status} now={now} flow={flow} setView={setView} setSelected={setSelected}/>

    <PageHeader title="Home" fact={fact} actions={admin && <button type="button" className="compact-btn" onClick={() => setCreating(true)}>New task</button>}/>
    {stall && <PageSection title="Stall alarm" className="work-group group-blocked" actions={<button type="button" className="text-button" onClick={() => setView('lead')}>Open Lead →</button>}>
      <p className="stall-alarm" role="alert">{stall}</p>
    </PageSection>}

    <HomeBrief counts={dashboard.counts} work={work} status={status} now={now} api={api}>
      <FirstTimeChecklist/>
      <div className="home-split">
        <section className="panel home-split-col" data-home-active aria-label="Active work">
          <h2>Active <span className="count">{activeItems.length}</span><button type="button" className="text-button push" onClick={() => { setFilter('in-flight'); setView('work'); }}>View all →</button></h2>
          {activeItems.length > 0 ? <ul className="home-list">{activeItems.slice(0, 6).map(item => {
            const age = formatDuration((now - Date.parse(item.stageEnteredAt)) / 60000);
            return <li key={item.id} className="home-list-row" data-home-active-row={item.key}>
              <TaskKey itemKey={item.key}/>
              <span className="home-stage-pill">{stageLabel[item.stage] ?? 'Moving'}</span>
              <button type="button" className="text-button home-row-title" onClick={() => setSelected(item.id)} title={item.title}>{item.title}</button>
              <span className="muted home-row-age">{age}</span>
            </li>;
          })}{activeItems.length > 6 && <li className="muted home-list-more">+{activeItems.length - 6} more active</li>}</ul>
            : <p className="muted">Nothing building right now; ready work starts when a Builder is free.</p>}
        </section>

        <section className="panel home-split-col" data-home-bottlenecks aria-label="Bottlenecks">
          <h2>Bottlenecks <span className="count">{blockedItems.length}</span><button type="button" className="text-button push" onClick={() => { setFilter('blocked'); setView('work'); }}>Open blocked →</button></h2>
          {bottlenecks.length > 0 ? <ul className="home-list">{bottlenecks.slice(0, 5).map(group => <li key={group.key} className="home-bottleneck" data-bottleneck-group>
            <div className="home-bottleneck-head">
              <span className="count bottleneck-count">{group.items.length}</span>
              <span className="home-bottleneck-reason" title={group.label}>{group.label}</span>
            </div>
            <div className="home-bottleneck-items">{group.items.slice(0, 4).map(item => <button key={item.id} type="button" className="text-button bottleneck-item-btn" onClick={() => setSelected(item.id)} title={item.title}>{item.key} · {item.title}</button>)}{group.items.length > 4 && <span className="muted">+{group.items.length - 4} more</span>}</div>
          </li>)}</ul>
            : <p className="muted">Nothing blocked right now; blocked items group here by cause.</p>}
        </section>
      </div>
    </HomeBrief>
  </div>;
}
