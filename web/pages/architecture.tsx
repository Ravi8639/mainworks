import { useEffect, useState } from 'react';
import type { Building, Figure, Overlays } from '../../src/architecture/overlays';
import { EmptyState, PageHeader, PageSection } from '../components/page-layout';

type ArchitectureMap = Overlays & { served: string | null };
const sizeClass = (modules: number) => modules >= 30 ? 'l' : modules >= 8 ? 'm' : 's';
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * GY-4979: who is changing which component. One building per component of the served revision, in a
 * fixed order and size; the agents at work stand on top of them, read again on every dashboard poll.
 * Figures never move a building, the selection or the zoom.
 */
export default function ArchitecturePage({ api, observedAt }: { api: (path: string) => Promise<any>; observedAt: number }) {
  const [map, setMap] = useState<ArchitectureMap | null>(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [zoom, setZoom] = useState<'campus' | 'close'>('campus');
  useEffect(() => {
    let live = true;
    api('architecture/overlays').then(next => { if (!live) return; if (!Array.isArray(next?.buildings)) setError(next?.error ?? 'The control plane answered without a map.'); else { setMap(next); setError(''); } }, e => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [observedAt]);

  const name = new Map((map?.buildings ?? []).map(building => [building.id, building.name]));
  const building = map?.buildings.find(entry => entry.id === selected) ?? null;
  const working = (id: string) => map?.figures.filter(figure => figure.counts.some(entry => entry.building === id)) ?? [];
  return <section className="architecture-page" aria-label="Architecture">
    <PageHeader title="Architecture"
      fact={map ? `${plural(map.buildings.length, 'component')} · ${plural(map.figures.length, 'agent')} at work${map.lobby.length ? ` · ${map.lobby.length} in the lobby` : ''}` : error ? 'No map yet.' : 'Reading the map…'}
      actions={<div className="zoom" role="group" aria-label="Zoom">{(['campus', 'close'] as const).map(level =>
        <button key={level} type="button" className="text-button" aria-pressed={zoom === level} onClick={() => setZoom(level)}>{level === 'campus' ? 'Campus' : 'Close up'}</button>)}</div>}/>
    {error && <EmptyState title="The map could not be read.">{error}</EmptyState>}
    {map && <PageSection title="Map" label="Map">
      <div className={`campus zoom-${zoom}`}>{map.buildings.map(entry => <BuildingTile key={entry.id} building={entry} figures={map.figures} selected={entry.id === selected} select={() => setSelected(entry.id === selected ? null : entry.id)}/>)}</div>
    </PageSection>}
    {building && <PageSection title={building.name} label="Component">
      <p className="muted">{building.paths.join(', ')} · {plural(building.modules, 'module')}</p>
      <h3>Working here</h3>
      {working(building.id).length ? <ul className="plain-list">{working(building.id).map(figure => <li key={`${figure.key}-${figure.role}`} data-working={figure.key}>
        <strong>{figure.role} {figure.name}</strong>{figure.previous && <> · previously {figure.previous}</>} · {figure.key} {figure.title}
        <br/><small>{figure.counts.map(entry => `${name.get(entry.building)} ${entry.files}`).join(' · ')}{figure.source === 'planned' ? ' (planned)' : ''}</small>
        {figure.contested.length > 0 && <><br/><small className="amber">Shared file: {figure.contested.join(', ')}</small></>}
      </li>)}</ul> : <p className="muted">Nobody is changing it now.</p>}
      {map!.changed.some(entry => entry.buildings.includes(building.id)) && <><h3>Changed since served</h3><ul className="plain-list">
        {map!.changed.filter(entry => entry.buildings.includes(building.id)).map(entry => <li key={entry.key} data-changed={entry.key}>{entry.key} {entry.title}</li>)}</ul></>}
    </PageSection>}
    {map && map.lobby.length > 0 && <PageSection title="Lobby" count={map.lobby.length} label="Lobby">
      <ul className="plain-list">{map.lobby.map(entry => <li key={`${entry.key}-${entry.role}`} data-lobby={entry.key}><strong>{entry.key}</strong> {entry.role} {entry.name}: {entry.reason}</li>)}</ul>
    </PageSection>}
  </section>;
}

function BuildingTile({ building, figures, selected, select }: { building: Building; figures: Figure[]; selected: boolean; select(): void }) {
  const here = figures.filter(figure => figure.at === building.id);
  const markers = figures.filter(figure => figure.at !== building.id && figure.counts.some(entry => entry.building === building.id));
  return <button type="button" className={`building size-${sizeClass(building.modules)}`} data-building={building.name} aria-pressed={selected} onClick={select}>
    <span className="building-name">{building.name}</span>
    <span className="building-people">
      {here.map(figure => <span key={`${figure.key}-${figure.role}`} className="figure" data-figure={figure.key}>
        <span>{figure.role} {figure.name}</span>
        {figure.previous && <small>previously {figure.previous}</small>}
        {figure.contested.length > 0 && <small className="contested" data-contested={figure.contested.join(' ')}>Shared file: {figure.contested.join(', ')}</small>}
      </span>)}
      {markers.map(figure => <span key={`${figure.key}-${figure.role}`} className="marker" data-marker={figure.key}>{figure.key}</span>)}
    </span>
  </button>;
}
