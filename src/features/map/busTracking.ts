/**
 * Where one bus is on its route, and when it reaches each stop ahead.
 *
 * Two independent sources describe the same vehicle, and they share an id: the
 * `VEH_NO` in `getBusLocation` is the `veh_code` in `getStopArrivals`. This file
 * joins them:
 *
 *  - The GPS fix says where the bus was — 28 s ago at the median, 80 s at p90
 *    (177 buses on 60 lines, 2026-12-22).
 *  - The arrivals say which stops are still ahead of it: a vehicle is listed at
 *    every stop it has yet to reach and at none it has passed.
 *
 * So geometry proposes the next stop and the arrivals correct it. Neither is
 * enough alone. Many Athens lines run out and back along the same street, where
 * one fix sits a few metres from both legs; and asking all 40 stops for their
 * arrivals to find where the list begins would be 40 requests per poll.
 *
 * Pure — no React, no network — so `tests/bus-tracking.test.mjs` runs it on
 * recorded buses.
 */

import { lngScaleAt, M_PER_DEG_LAT } from '../../utils/geo';
import { haversine, projectOnSegment, type LatLng, type RouteIndex } from './busInterpolation';

/* ── Stops along the route ───────────────────────────────────── */

/**
 * Distance along the route, in metres, of every stop, never decreasing.
 *
 * Snapping each stop to its own nearest segment is wrong wherever the route
 * passes a place twice: a stop on the way back lands on the way out, and every
 * "stops left" count after it is nonsense. The stops come in travel order, so
 * the assignment with the least total error that keeps that order is the right
 * one, and it is a plain dynamic programme over stops × segments.
 */
export function stopDistances(stops: readonly LatLng[], idx: RouteIndex): number[] {
  const segs = idx.points.length - 1;
  if (stops.length === 0 || segs < 1) return stops.map(() => 0);

  const dist: Float64Array[] = [];
  /** For stop i ending on segment j: the segment stop i-1 used. */
  const from: Int32Array[] = [];
  let prevCost: Float64Array | null = null;

  for (const stop of stops) {
    const cost = new Float64Array(segs);
    const d = new Float64Array(segs);
    const back = new Int32Array(segs);
    let best = Infinity;
    let bestJ = 0;
    for (let j = 0; j < segs; j++) {
      if (prevCost && prevCost[j] < best) { best = prevCost[j]; bestJ = j; }
      const t = projectOnSegment(stop, idx.points[j], idx.points[j + 1], idx.lngScale);
      d[j] = idx.cumDist[j] + t * (idx.cumDist[j + 1] - idx.cumDist[j]);
      const off = haversine(stop, positionOnSegment(idx, j, t));
      cost[j] = off * off + (prevCost ? best : 0);
      back[j] = bestJ;
    }
    dist.push(d);
    from.push(back);
    prevCost = cost;
  }

  let j = 0;
  for (let k = 1; k < segs; k++) if (prevCost![k] < prevCost![j]) j = k;
  const out = new Array<number>(stops.length);
  for (let i = stops.length - 1; i >= 0; i--) {
    out[i] = dist[i][j];
    j = from[i][j];
  }
  // Two stops on one long segment can still project a few metres out of order.
  for (let i = 1; i < out.length; i++) if (out[i] < out[i - 1]) out[i] = out[i - 1];
  return out;
}

function positionOnSegment(idx: RouteIndex, j: number, t: number): LatLng {
  const a = idx.points[j];
  const b = idx.points[j + 1];
  return { lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng) };
}

/* ── The bus along the route ─────────────────────────────────── */

/** Farther than this from the drawn road, the bus is not on this route. */
const MAX_OFF_ROUTE_M = 400;
/** A place this much farther off than the best one is not a rival to it. */
const RIVAL_SLACK_M = 120;
/** Two places closer together than this along the road are the same place. */
const SAME_PLACE_M = 400;
/** No recorded route passes one spot more often than this. */
const MAX_PLACES = 3;

/**
 * Every place on the route the fix could be, as distances along it, nearest
 * first. Empty when the bus is nowhere near the route.
 *
 * More than one is normal: a line that goes out and back along a street passes
 * the same spot twice, kilometres of travel apart. The feed's `VEH_HEADING` looks
 * like the way to choose and is not — on 91 recorded buses it settled one such
 * case and got another one wrong by 46 stops. The arrivals choose; see
 * `pickPlace`.
 */
export function placesOnRoute(fix: LatLng, idx: RouteIndex): number[] {
  const found: Array<{ dist: number; off: number }> = [];
  for (let j = 0; j < idx.points.length - 1; j++) {
    const t = projectOnSegment(fix, idx.points[j], idx.points[j + 1], idx.lngScale);
    const off = haversine(fix, positionOnSegment(idx, j, t));
    if (off > MAX_OFF_ROUTE_M) continue;
    found.push({ dist: idx.cumDist[j] + t * (idx.cumDist[j + 1] - idx.cumDist[j]), off });
  }
  found.sort((a, b) => a.off - b.off);
  const places: typeof found = [];
  for (const f of found) {
    if (f.off > found[0].off + RIVAL_SLACK_M || places.length === MAX_PLACES) break;
    if (places.every((p) => Math.abs(p.dist - f.dist) > SAME_PLACE_M)) places.push(f);
  }
  return places.map((p) => p.dist);
}

/** Index of the first stop still ahead of `dist`; `stopDists.length` past the end. */
export function nextStopIndex(dist: number, stopDists: readonly number[]): number {
  for (let i = 0; i < stopDists.length; i++) if (stopDists[i] > dist) return i;
  return stopDists.length;
}

/* ── Arrivals of one vehicle ─────────────────────────────────── */

interface ArrivalLike { route_code: string; veh_code: string; btime2: string }

/**
 * Minutes until `vehicle` reaches a stop, or null when the stop does not list it.
 *
 * `laterVisits` is how many more times the route calls at this same stop further
 * on. A circular line's first stop is also its last, and the one arrival listed
 * there is for the last: asked for the first visit, the answer is null.
 */
export function vehicleEta(
  arrivals: readonly ArrivalLike[],
  routeCode: string,
  vehicle: string,
  laterVisits = 0,
): number | null {
  const mins = arrivals
    .filter((a) => a.route_code === routeCode && a.veh_code === vehicle)
    .map((a) => Number(a.btime2))
    .filter((m) => Number.isFinite(m) && m >= 0)
    .sort((x, y) => x - y);
  return mins[mins.length - 1 - laterVisits] ?? null;
}

/** ETA of the tracked bus at a stop: minutes, null for "not listed there", or
 *  undefined while that stop's arrivals have not come back. */
export type EtaAt = (stopIndex: number) => number | null | undefined;

/** How many stops past the one geometry names are asked for their arrivals. */
export const LOOKAHEAD = 2;

export interface Place {
  /** Distance along the route, metres. */
  dist: number;
  /** Index of the next stop. */
  next: number;
  /** Minutes to it, or null when no arrivals back this place up. */
  eta: number | null;
}

/**
 * Which place the bus is really at, and its next stop there.
 *
 * At each place, the first stop that lists the bus is its next stop: the fix is
 * old by the time it is read, so the bus has often passed the one geometry names.
 * Between places, the soonest arrival wins. A place the bus has already left
 * behind is not listed at all, and one it has yet to come back to is listed with
 * the whole trip in between.
 *
 * Without any arrivals the nearest place stands, with `eta: null` to say so.
 */
export function pickPlace(
  places: readonly number[],
  stopDists: readonly number[],
  etaAt: EtaAt,
): Place | null {
  let best: Place | null = null;
  for (const dist of places) {
    const from = nextStopIndex(dist, stopDists);
    for (let i = from; i <= from + LOOKAHEAD && i < stopDists.length; i++) {
      const eta = etaAt(i);
      if (eta == null) continue;
      if (!best || best.eta == null || eta < best.eta) best = { dist, next: i, eta };
      break;
    }
    best ??= { dist, next: from, eta: null };
  }
  return best;
}

/**
 * Which stops ahead to ask, so that `fillEtas` has something to work from.
 *
 * On fixed multiples rather than at fixed offsets from the bus: offsets change at
 * every stop it passes, and each change is a new stop with no answer yet, so the
 * whole list would wobble. Measured on 91 recorded buses, times under 15 minutes
 * read off this land within a minute for nine stops in ten.
 */
export function anchorStops(next: number, count: number, target: number): number[] {
  const last = count - 1;
  const near = Math.ceil((next + LOOKAHEAD + 1) / 4) * 4;
  const far = near + 8;
  const beyond = (Math.floor(far / 16) + 1) * 16;
  const at = new Set([near, far, beyond].filter((i) => i < last));
  at.add(last);
  if (target >= next && target <= last) at.add(target);
  return [...at];
}

export interface StopEta {
  min: number;
  /** False when it was read off the line between two measured stops. */
  measured: boolean;
}

/**
 * ETAs for every stop from `next` on, from the few that were asked for.
 *
 * Between two measured stops the time is shared out by distance. Past the last
 * measured one there is no estimate at all: nothing bounds it.
 */
export function fillEtas(
  next: number,
  stopDists: readonly number[],
  measured: ReadonlyMap<number, number>,
): Array<StopEta | null> {
  const out: Array<StopEta | null> = stopDists.map(() => null);
  const known = [...measured.entries()].filter(([i]) => i >= next).sort((a, b) => a[0] - b[0]);
  for (let k = 0; k < known.length; k++) {
    const [i, min] = known[k];
    out[i] = { min, measured: true };
    if (k === 0) continue;
    const [pi, pmin] = known[k - 1];
    const span = stopDists[i] - stopDists[pi];
    for (let s = pi + 1; s < i; s++) {
      const f = span > 0 ? (stopDists[s] - stopDists[pi]) / span : 0;
      out[s] = { min: Math.round(pmin + f * (min - pmin)), measured: false };
    }
  }
  return out;
}

/* ── Age of a fix ────────────────────────────────────────────── */

/** Past this the position is a memory, not a live bus: 2 of 177 were. */
export const OLD_FIX_SEC = 180;

const ATHENS_CLOCK = { timeZone: 'Europe/Athens', hourCycle: 'h23' } as const;

/**
 * Seconds since a `CS_DATE` ("2026-12-22 11:31:22.000", Athens wall clock), or
 * null when it cannot be read. Compares wall clock with wall clock, so the
 * phone's own time zone does not matter.
 */
export function fixAgeSec(csDate: string | null | undefined, nowMs: number): number | null {
  const m = csDate?.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const fixed = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const parts = new Intl.DateTimeFormat('en-GB', {
    ...ATHENS_CLOCK,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(nowMs);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const now = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  if (!Number.isFinite(now)) return null;
  return Math.max(0, Math.round((now - fixed) / 1000));
}

/* ── Camera ──────────────────────────────────────────────────── */

/** Tightest view, about 1 km across: close enough to see which street it is on. */
const FOLLOW_MIN_M = 1_000;
/** Room around the pins, dp. A bus pin stands 60 above the point it marks. */
const FOLLOW_MARGIN = { top: 90, bottom: 30, side: 45 };

/** The map on screen, dp. `covered` is how much of its bottom a sheet hides. */
export interface MapView2D { width: number; height: number; covered: number }

/**
 * The map region that puts the bus, and the stop it is heading for if any, in the
 * part of the map the sheet leaves free.
 *
 * Worked out here instead of with the map's own padding: changing that moves the
 * camera itself, and on a phone it cancelled the move to the bus that was made in
 * the same moment.
 */
export function followRegion(bus: LatLng, target: LatLng | null, view: MapView2D) {
  const to = target ?? bus;
  const mPerLng = M_PER_DEG_LAT * lngScaleAt(bus.lat);
  const across = Math.max(FOLLOW_MIN_M, Math.abs(bus.lng - to.lng) * mPerLng);
  const down = Math.max(FOLLOW_MIN_M, Math.abs(bus.lat - to.lat) * M_PER_DEG_LAT);
  const freeW = Math.max(1, view.width - 2 * FOLLOW_MARGIN.side);
  const freeH = Math.max(1, view.height - view.covered - FOLLOW_MARGIN.top - FOLLOW_MARGIN.bottom);
  /** Metres per dp, the same both ways. */
  const scale = Math.max(across / freeW, down / freeH);
  // From the middle of the free part to the middle of the whole map.
  const lower = (view.covered + FOLLOW_MARGIN.bottom - FOLLOW_MARGIN.top) / 2;
  return {
    latitude: (bus.lat + to.lat) / 2 - (lower * scale) / M_PER_DEG_LAT,
    longitude: (bus.lng + to.lng) / 2,
    latitudeDelta: (view.height * scale) / M_PER_DEG_LAT,
    longitudeDelta: (view.width * scale) / mPerLng,
  };
}
