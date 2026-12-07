import type { ButtonHTMLAttributes, Ref } from 'react';
import { FACTORY_ID, LINE_STATIONS, type LineStation } from './map-town';

/**
 * The factory's board: the line's name and total, and the count at each of its stations. The page lays
 * the six out, so they never pile up whatever the zoom; the 3D scene and the 2D view both place it under
 * the Map's one rule for labels (AC-4).
 */
export default function FactoryBoard({ lineTotal, stations, ref, ...rest }: { lineTotal: number; stations: Record<LineStation, number>; ref?: Ref<HTMLButtonElement> } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" {...rest} ref={ref} className="map-tag map-board" data-tag="factory" data-tag-id={FACTORY_ID} data-factory="true" data-building={FACTORY_ID} aria-label="The Mainworks line">
    <strong>Mainworks line · {lineTotal}</strong>
    <span className="map-stations">{LINE_STATIONS.map(station => <span key={station} data-station-count={station}>{station} {stations[station]}</span>)}</span>
  </button>;
}
