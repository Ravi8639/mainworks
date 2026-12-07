import type { ButtonHTMLAttributes, Ref } from 'react';
import { FACTORY_ID, LINE_STATIONS, type HoverCard, type LineStation } from './map-town';

/**
 * What the 3D scene and the 2D view both draw on the page: the factory's board and the hover card.
 */

/** The factory's board: the line's name and total, and the count at each of its stations. The page lays the six out, so they never pile up whatever the zoom; both views place it under the Map's one rule for labels (AC-4). */
export function FactoryBoard({ lineTotal, stations, ref, ...rest }: { lineTotal: number; stations: Record<LineStation, number>; ref?: Ref<HTMLButtonElement> } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" {...rest} ref={ref} className="map-tag map-board" data-tag="factory" data-tag-id={FACTORY_ID} data-factory="true" data-building={FACTORY_ID} aria-label="The Mainworks line">
    <strong>Mainworks line · {lineTotal}</strong>
    <span className="map-stations">{LINE_STATIONS.map(station => <span key={station} data-station-count={station}>{station} {stations[station]}</span>)}</span>
  </button>;
}

/**
 * What hovering says (GY-5112, GY-5117): the name in its district's colour, what it is for and its size,
 * what a building depends on and what depends on it, who is changing it and what changed lately.
 */
export function Hover({ card }: { card: HoverCard }) {
  return <>
    <strong className="map-tip-name" data-hover-name style={{ color: card.colour }}>{card.name}</strong>
    <p data-hover-purpose>{card.purpose}</p>
    <small>{card.detail}</small>
    {card.links && <p className="map-tip-links" data-hover-links>{card.links}</p>}
    {card.working.length > 0 && <div className="map-tip-section" data-hover-working>
      <div className="map-tip-label">Working here</div>
      <ul className="map-tip-list">{card.working.map(figure => <li key={`${figure.key}-${figure.role}`} data-hover-worker={figure.key}>{figure.role} {figure.name} on {figure.key} · {figure.title}</li>)}</ul>
    </div>}
    {card.recent.length > 0 && <div className="map-tip-section" data-hover-recent>
      <div className="map-tip-label">Recent changes</div>
      <ul className="map-tip-list">{card.recent.map(item => <li key={item.key} data-hover-recent-item={item.key}>{item.key} · {item.title}</li>)}</ul>
    </div>}
  </>;
}
