/**
 * Following one bus, checked on real ones.
 *
 * `fixtures/buses-2026-12-22.json` is three routes as OASA answered them within a
 * few seconds: the road, the stops, every bus's position, and every stop's
 * arrivals. The stops that list a bus are the ones it has yet to reach, so the
 * first of them is its true next stop — which the app, asking only a few, has to
 * find. 4028 and 2557 go out and back along the same streets; 5044 is a loop.
 *
 * Run with `npm test`.
 */

import './ts-resolve.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const T = await import('../src/features/map/busTracking.ts');
const { buildRouteIndex, haversine, positionAtDist } = await import('../src/features/map/busInterpolation.ts');

const ROUTES = JSON.parse(readFileSync(new URL('./fixtures/buses-2026-12-22.json', import.meta.url)))
  .map((r) => {
    const idx = buildRouteIndex(r.shape.map(([lat, lng]) => ({ lat, lng })));
    const stops = r.stops.map(([code, lat, lng]) => ({ code, lat, lng }));
    const dists = T.stopDistances(stops, idx);
    const later = stops.map((s, i) => stops.slice(i + 1).filter((o) => o.code === s.code).length);
    const lists = r.arrivals.map((a) => a.map(([veh, min]) => (
      { route_code: r.route, veh_code: veh, btime2: String(min) })));
    const eta = (veh, i) => T.vehicleEta(lists[i], r.route, veh, later[i]);
    const buses = r.buses.map(([veh, lat, lng, seen]) => {
      const etas = stops.map((_, i) => eta(veh, i));
      return { veh, lat, lng, seen, etas, trueNext: etas.findIndex((e) => e != null) };
    });
    return { route: r.route, at: r.at, idx, stops, dists, buses };
  });
const place = (r, b) => T.pickPlace(T.placesOnRoute(b, r.idx), r.dists, (i) => b.etas[i]);

test('stops are laid along the road in travel order, next to the road', () => {
  for (const r of ROUTES) {
    r.dists.forEach((d, i) => {
      if (i > 0) assert.ok(d >= r.dists[i - 1], `${r.route}: stop ${i} is before stop ${i - 1}`);
      const off = haversine(r.stops[i], positionAtDist(d, r.idx));
      assert.ok(off < 100, `${r.route}: stop ${i} was put ${Math.round(off)} m from itself`);
    });
  }
});

test('every listed bus gets the right next stop, at most one late', () => {
  let checked = 0;
  for (const r of ROUTES) for (const b of r.buses) {
    if (b.trueNext < 0) continue;
    checked++;
    const got = place(r, b).next;
    assert.ok(got === b.trueNext || got === b.trueNext + 1,
      `${r.route} bus ${b.veh}: next stop ${got}, really ${b.trueNext}`);
  }
  assert.ok(checked >= 12, `only ${checked} buses in the fixture`);
});

test('the fixture does contain a bus that geometry alone cannot place', () => {
  const ambiguous = ROUTES.flatMap((r) => r.buses.filter((b) => T.placesOnRoute(b, r.idx).length > 1));
  assert.ok(ambiguous.length >= 3);
});

test('a bus no stop lists is placed without an arrival time', () => {
  const parked = ROUTES.flatMap((r) => r.buses.filter((b) => b.trueNext < 0).map((b) => place(r, b)));
  assert.ok(parked.length > 0);
  for (const p of parked) assert.equal(p.eta, null);
});

test('times in between are close, and marked as estimates', () => {
  const errors = [];
  for (const r of ROUTES) for (const b of r.buses) {
    if (b.trueNext < 0) continue;
    const { next } = place(r, b);
    const asked = [next, next + 1, next + 2, ...T.anchorStops(next, r.stops.length, -1)];
    const known = new Map(asked.filter((i) => b.etas[i] != null).map((i) => [i, b.etas[i]]));
    assert.ok(known.size <= 7, `${known.size} stops asked for one bus`);
    T.fillEtas(next, r.dists, known).forEach((e, i) => {
      if (!e) return;
      if (e.measured) assert.equal(e.min, b.etas[i]);
      else if (b.etas[i] != null && b.etas[i] <= 15) errors.push(Math.abs(e.min - b.etas[i]));
    });
  }
  errors.sort((a, b) => a - b);
  assert.ok(errors.length > 30);
  assert.ok(errors[Math.floor(errors.length * 0.9)] <= 2, `p90 error ${errors[Math.floor(errors.length * 0.9)]} min`);
});

test("a loop's first stop does not claim the arrival at its last", () => {
  const list = [{ route_code: '1', veh_code: 'A', btime2: '30' }];
  assert.equal(T.vehicleEta(list, '1', 'A', 1), null);
  assert.equal(T.vehicleEta(list, '1', 'A', 0), 30);
  assert.equal(T.vehicleEta(list, '1', 'B'), null);
  assert.equal(T.vehicleEta(list, '2', 'A'), null);
});

test('the age of a position is Athens time against Athens time', () => {
  // 11:31:22 in Athens is 09:31:22 UTC in winter and 08:31:22 in summer.
  assert.equal(T.fixAgeSec('2026-12-22 11:31:22.000', Date.parse('2026-12-22T09:31:50Z')), 28);
  assert.equal(T.fixAgeSec('2026-07-01 11:31:22.000', Date.parse('2026-07-01T08:32:22Z')), 60);
  assert.equal(T.fixAgeSec('', 0), null);
  assert.equal(T.fixAgeSec(undefined, 0), null);
  const ages = ROUTES.flatMap((r) => r.buses.map((b) => T.fixAgeSec(b.seen, r.at)));
  assert.ok(ages.every((a) => a >= 0 && a < 900), String(ages));
});

test('the camera keeps bus and stop in view, and never zooms in absurdly', () => {
  const view = { width: 370, height: 710, covered: 270 };
  /** Where a point lands on the screen, dp from the top left. */
  const onScreen = (r, p) => ({
    x: view.width * (0.5 + (p.lng - r.longitude) / r.longitudeDelta),
    y: view.height * (0.5 - (p.lat - r.latitude) / r.latitudeDelta),
  });
  const bus = { lat: 38, lng: 23.7 };
  for (const stop of [
    { lat: 38.0001, lng: 23.7 }, { lat: 38.1, lng: 23.71 }, { lat: 37.9, lng: 23.8 }, { lat: 38, lng: 23.5 },
  ]) {
    const r = T.followRegion(bus, stop, view);
    for (const p of [bus, stop]) {
      const { x, y } = onScreen(r, p);
      assert.ok(x >= 44 && x <= view.width - 44, `x ${x}`);
      assert.ok(y >= 89 && y <= view.height - view.covered - 29, `y ${y} is under the header or the sheet`);
    }
  }
  const alone = T.followRegion(bus, null, view);
  assert.ok(alone.latitudeDelta > 0.01 && alone.latitudeDelta < 0.05, String(alone.latitudeDelta));
});
