/**
 * Updating the offline bundle must never leave less than there was.
 *
 * The real download and the real API layer, over a fake network and a fake disk.
 *
 * Run with `npm test`.
 */

import { stub } from './ts-resolve.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const disk = globalThis.__disk = {};
const put = (name) => `(v) => { globalThis.__disk['${name}'] = v; return true; }`;
stub('./storage', `
  export const setCachedLines = async (v) => { globalThis.__disk.lines = v; };
  export const setAllCachedStops = async (v) => { globalThis.__disk.stops = v; };
  export const setCachedSchedulesBulk = ${put('schedules')};
  export const setCachedRoutesBulk = ${put('routes')};
  export const setCachedStopsBulk = ${put('routeStops')};
  export const setCachedRoutesForStopBulk = ${put('routesForStop')};
  export const setOfflineDataFlag = async (v) => { globalThis.__disk.flag = v; };
  export const clearOfflineData = async () => {};
  export const getFavoriteStops = () => [];
`);
const { downloadAllOfflineData } = await import('../src/services/offlineData.ts');
mock.method(console, 'log', () => {});
mock.method(console, 'error', () => {});

const LINES = Array.from({ length: 20 }, (_, i) => ({ LineCode: i, LineID: `L${i}` }));
let answers = 0;
/** `alive(n, act)` decides whether the n-th request gets through. */
function network(alive) {
  answers = 0;
  globalThis.fetch = async (url) => {
    const q = new URL(url).searchParams;
    const act = q.get('act');
    if (!alive(answers++, act)) throw new TypeError('Network request failed');
    const body = {
      webGetLines: LINES,
      getAllStops: [{ stop_code: 1 }],
      webGetRoutes: [{ RouteCode: `r${q.get('p1')}`, LineCode: q.get('p1') }],
      webGetStops: [{ StopCode: 1 }, { StopCode: 2 }],
      // Line 7 does not run today. That is an answer, not a failure.
      getDailySchedule: { go: q.get('line_code') === '7' ? [] : [{ sde_start1: 'x' }], come: [] },
    }[act];
    return { ok: true, text: async () => JSON.stringify(body) };
  };
}
async function run() {
  let last;
  const ok = await downloadAllOfflineData((p) => { last = p; });
  return { ok, last };
}
const OLD = { routes: 'old', routeStops: 'old', schedules: 'old', routesForStop: 'old', flag: true };

test('a full download lands and is marked complete', async () => {
  Object.assign(disk, { ...OLD, flag: false });
  network(() => true);
  const { ok, last } = await run();
  assert.equal(ok, true);
  assert.equal(last.phase, 'done');
  assert.equal(Object.keys(disk.routes).length, 20);
  assert.equal(Object.keys(disk.schedules).length, 19);
  assert.equal(disk.flag, true);
});

test('no signal at all leaves the old bundle usable', async () => {
  Object.assign(disk, OLD);
  network(() => false);
  const { ok, last } = await run();
  assert.equal(ok, false);
  assert.equal(last.phase, 'error');
  assert.deepEqual({ ...disk, lines: 0, stops: 0 }, { ...OLD, lines: 0, stops: 0 });
});

test('signal lost halfway replaces nothing with a part', async () => {
  Object.assign(disk, OLD);
  network((n) => n < 25);
  const { ok } = await run();
  assert.equal(ok, false);
  assert.equal(disk.routes, 'old');
  assert.equal(disk.schedules, 'old');
  assert.equal(disk.flag, true);
});

test('a few dropped requests are asked again', async () => {
  Object.assign(disk, OLD);
  network((n) => n < 5 || n % 9 !== 0);
  const { ok } = await run();
  assert.equal(ok, true);
  assert.equal(Object.keys(disk.routes).length, 20);
  assert.equal(Object.keys(disk.routeStops).length, 20);
  assert.equal(Object.keys(disk.schedules).length, 19);
});
