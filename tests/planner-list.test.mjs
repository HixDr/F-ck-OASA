/**
 * What the trip list shows: each itinerary once, and "live" only when it is.
 *
 * Run with `npm test`.
 */

import { stub } from './ts-resolve.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

stub('../../services/storage', `
  export const getCachedSchedule = async () => globalThis.__today;
  export const getCachedScheduleAnyDay = async () => globalThis.__old;
  export const setCachedSchedule = async (_c, v) => { globalThis.__saved = v; };
  export const getCachedRoutes = async () => [{ RouteCode: 'r1', LineCode: '1', RouteType: '2' }];
`);
stub('../../services/network', 'export const isOnline = () => globalThis.__online;');
stub('./rideTimes', `
  export const recordRideObservation = () => {};
  export const resolveRideTime = (_r, _b, _a, raw, live) => live != null
    ? { rideMin: live, source: 'live', lowMin: live, highMin: live }
    : { rideMin: raw, source: 'estimate', lowMin: raw - 2, highMin: raw + 2 };
`);
const S = await import('../src/features/planner/scoring.ts');

const leg = (routeCode, extra = {}) => ({
  routeCode, lineCode: '1', boardStop: { code: 'b' }, alightStop: { code: 'a' },
  rawRideMin: 10, liveRideMin: 10, transferWalkMin: 0, terminusOffsetMin: 0, ...extra,
});
const trip = (id, routes, extra = {}) => ({
  id, legs: routes.map((r) => leg(r)), walkToOriginMin: 2, walkFromDestMin: 2, transferWalkMin: 0, ...extra,
});

test('one itinerary with many ways to get off is listed once, at its best', () => {
  const trips = [
    trip('far', ['r1'], { arriveMin: 620, walkFromDestMin: 9 }),
    trip('best', ['r1'], { arriveMin: 615 }),
    trip('walkier', ['r1'], { arriveMin: 615, walkFromDestMin: 5 }),
    trip('other', ['r2', 'r1'], { arriveMin: 630 }),
  ];
  assert.deepEqual(S.bestPerRoute(trips).map((t) => t.id), ['best', 'other']);
});

test('one itinerary cannot fill the shortlist before the rest are timed', () => {
  const many = Array.from({ length: 60 }, (_, i) => trip(`same${i}`, ['r1']));
  const kept = S.roughTrim([...many, trip('other', ['r2'], { walkToOriginMin: 9 })], 600, 40);
  assert.ok(kept.some((t) => t.id === 'other'));
  assert.ok(kept.length <= 5);
});

const ctx = (arrivals) => ({
  nowMin: 600, arrivals: new Map([['b', arrivals]]), schedules: new Map([['1', { go: [], come: [{ sde_start2: '1900-01-01 10:20:00' }] }]]),
  routes: new Map([['1', [{ RouteCode: 'r1', RouteType: '2' }]]]), parsed: new Map(), headways: new Map(),
});

test('"Live times" needs a live bus you can catch, not only a measured ride', () => {
  const live = trip('t', ['r1']);
  S.applyTripClock(live, ctx([{ route_code: 'r1', veh_code: 'v', btime2: '5' }]));
  assert.equal(live.confidence, 'measured');
  const missed = trip('t', ['r1']);
  S.applyTripClock(missed, ctx([{ route_code: 'r1', veh_code: 'v', btime2: '1' }]));
  assert.equal(missed.legs[0].waitSource, 'scheduled');
  assert.equal(missed.confidence, 'mixed');
});

test("the planner uses today's timetable, and another day's only without one", async () => {
  const day = (t) => ({ go: [], come: [{ sde_start2: `1900-01-01 ${t}:00` }] });
  const planned = async () => (await S.buildPlanContext([trip('t', ['r1'])], 0)).schedules.get('1');
  globalThis.__old = day('08:00');
  globalThis.__online = true;
  let body = day('09:00');
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(body) });
  assert.equal((await planned()).come[0].sde_start2, '1900-01-01 09:00:00');
  assert.ok(globalThis.__saved, 'and keeps it for the next search');
  body = { go: [], come: [] };
  assert.equal((await planned()).come.length, 0, 'not running today is an answer');
  globalThis.__online = false;
  assert.equal((await planned()).come[0].sde_start2, '1900-01-01 08:00:00');
});
