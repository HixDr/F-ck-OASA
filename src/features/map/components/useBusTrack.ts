/**
 * Everything the tracker shows about one bus, kept live.
 *
 * Joins the bus positions the map already polls with the arrivals of a handful
 * of stops ahead. All the reasoning is in `busTracking.ts`; this only decides
 * which stops to ask and remembers the bus through a gap in the feed.
 */

import { useEffect, useMemo, useState } from 'react';
import { useLiveArrivals } from '../../../hooks';
import { buildRouteIndex, type LatLng } from '../busInterpolation';
import {
  anchorStops, fillEtas, fixAgeSec, LOOKAHEAD, nextStopIndex, pickPlace, placesOnRoute,
  stopDistances, vehicleEta, type StopEta,
} from '../busTracking';
import type { RawBus } from './BusLayer';

export interface TrackStop extends LatLng {
  code: string;
  name: string;
}

export type TrackState =
  /** Not enough has loaded to say anything. */
  | 'locating'
  /** On its way, with live arrival times. */
  | 'running'
  /** On the map, but no stop lists it: usually parked before its first stop. */
  | 'waiting'
  /** Off the feed. */
  | 'gone';

export interface BusTrack {
  state: TrackState;
  bus: RawBus | null;
  /** Index into the route's stops; null until the bus has been placed. */
  next: number | null;
  /** By stop index. Null for stops behind the bus or with nothing known. */
  etas: ReadonlyArray<StopEta | null>;
  /** The stop the user picked. */
  target: (TrackStop & { index: number; eta: StopEta | null; stopsLeft: number }) | null;
  targetPassed: boolean;
  /** Age of the position at the last poll. */
  ageSec: number | null;
}

/** The feed drops a bus for a poll or two and brings it back. */
const GONE_AFTER_MS = 60_000;

function codesOf(stops: TrackStop[], indexes: number[]): string[] {
  return [...new Set(indexes.map((i) => stops[i].code))].sort();
}

interface Args {
  vehicle: string | null;
  routeCode: string | undefined;
  targetCode: string | null;
  /** In travel order. */
  stops: TrackStop[];
  geometry: LatLng[];
  buses: RawBus[];
  /** When `buses` was last answered, 0 before that. */
  busesAt: number;
  active: boolean;
}

export function useBusTrack({
  vehicle, routeCode, targetCode, stops, geometry, buses, busesAt, active,
}: Args): BusTrack {
  /* Every line map mounts this hook and most never follow a bus: do nothing then. */
  const on = vehicle != null && geometry.length > 1 && stops.length > 1;
  const idx = useMemo(() => (on ? buildRouteIndex(geometry) : null), [on, geometry]);
  const dists = useMemo(() => (idx ? stopDistances(stops, idx) : []), [idx, stops]);

  /** How often each stop is called at again later: a circular line ends where it
   *  starts, and the stop's one arrival belongs to the end. */
  const laterVisits = useMemo(() => {
    const seen = new Map<string, number>();
    const out = new Array<number>(stops.length);
    for (let i = stops.length - 1; i >= 0; i--) {
      out[i] = seen.get(stops[i].code) ?? 0;
      seen.set(stops[i].code, out[i] + 1);
    }
    return out;
  }, [stops]);

  /* ── The bus, through gaps in the feed ─────────────────────── */

  const found = useMemo(() => buses.find((b) => b.id === vehicle) ?? null, [buses, vehicle]);
  /** The last time the feed had it, or the first time it was looked for: a stop
   *  can list a bus the map's feed is just then leaving out. */
  const [last, setLast] = useState<{ vehicle: string; bus: RawBus | null; at: number } | null>(null);
  useEffect(() => {
    if (!vehicle || !busesAt) return;
    setLast((prev) => (
      found ? { vehicle, bus: found, at: busesAt }
        : prev?.vehicle === vehicle ? prev
        : { vehicle, bus: null, at: busesAt }
    ));
  }, [vehicle, found, busesAt]);
  const remembered = last?.vehicle === vehicle ? last : null;
  const bus = found ?? remembered?.bus ?? null;

  /* ── Where it is ───────────────────────────────────────────── */

  const places = useMemo(
    () => (bus && idx ? placesOnRoute(bus, idx) : []),
    [bus, idx],
  );
  const evidence = useMemo(() => {
    const at = new Set<number>();
    for (const p of places) {
      const from = nextStopIndex(p, dists);
      for (let i = from; i <= from + LOOKAHEAD && i < stops.length; i++) at.add(i);
    }
    return [...at];
  }, [places, dists, stops.length]);

  const evidenceCodes = useMemo(() => codesOf(stops, evidence), [stops, evidence]);
  const near = useLiveArrivals(evidenceCodes, active && on);

  const place = useMemo(() => {
    if (!vehicle || !routeCode) return null;
    return pickPlace(places, dists, (i) => {
      const list = near.get(stops[i].code);
      return list && vehicleEta(list, routeCode, vehicle, laterVisits[i]);
    });
  }, [vehicle, routeCode, places, dists, near, stops, laterVisits]);

  /* ── When it gets there ────────────────────────────────────── */

  const next = place?.next ?? null;
  const targetIndex = useMemo(() => {
    if (!targetCode) return -1;
    const ahead = stops.findIndex((s, i) => s.code === targetCode && i >= (next ?? 0));
    return ahead >= 0 ? ahead : stops.findIndex((s) => s.code === targetCode);
  }, [targetCode, stops, next]);

  const running = place?.eta != null;
  const anchors = useMemo(
    () => (running && next != null ? anchorStops(next, stops.length, targetIndex) : []),
    [running, next, stops.length, targetIndex],
  );
  const anchorCodes = useMemo(() => codesOf(stops, anchors), [stops, anchors]);
  const far = useLiveArrivals(anchorCodes, active && on);

  const etas = useMemo(() => {
    if (!running || next == null || !vehicle || !routeCode) return [];
    const measured = new Map<number, number>();
    for (const i of [...evidence, ...anchors]) {
      const list = near.get(stops[i].code) ?? far.get(stops[i].code);
      const eta = list && vehicleEta(list, routeCode, vehicle, laterVisits[i]);
      if (eta != null) measured.set(i, eta);
    }
    return fillEtas(next, dists, measured);
  }, [running, next, vehicle, routeCode, evidence, anchors, near, far, stops, dists, laterVisits]);

  /* ── What to call it ───────────────────────────────────────── */

  const asked = evidenceCodes.length > 0 && evidenceCodes.every((c) => near.has(c));
  let state: TrackState = 'locating';
  if (running) state = 'running';
  else if (!found && remembered && busesAt - remembered.at > GONE_AFTER_MS) state = 'gone';
  else if (asked) state = 'waiting';

  const targetStop = targetIndex >= 0 ? stops[targetIndex] : null;
  const target = targetStop
    ? {
        ...targetStop,
        index: targetIndex,
        eta: etas[targetIndex] ?? null,
        stopsLeft: next == null ? 0 : targetIndex - next + 1,
      }
    : null;

  return {
    state,
    bus,
    next,
    etas,
    target,
    targetPassed: target != null && next != null && running && target.index < next,
    ageSec: busesAt ? fixAgeSec(bus?.seen, busesAt) : null,
  };
}
