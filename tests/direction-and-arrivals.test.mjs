/**
 * Which way a route runs, and which bus is next.
 *
 * The timetable half used to be picked by the route's position in the list, which
 * was wrong for 81 of the 138 two-way lines on 2026-12-22.
 *
 * Run with `npm test`.
 */

import { stub } from './ts-resolve.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

stub('../../services/storage', 'export const getCachedStops = async () => null;');
const { parseSchedule, scheduleDirection } = await import('../src/utils/scheduleUtils.ts');
const { buildLineGroups, lineMapParams, nextArrival } = await import('../src/features/map/mapUtils.ts');

test('RouteType decides the direction, wherever the route is listed', () => {
  // X96, 2026-12-22: type 1 first, Piraeus → airport, leaving at 05:00.
  const x96 = {
    go: [{ sde_start1: '1900-01-01 05:00:00', sde_start2: null }],
    come: [{ sde_start1: null, sde_start2: '1900-01-01 06:35:00' }],
  };
  assert.deepEqual(parseSchedule(x96, scheduleDirection('1'), 0).times, ['05:00']);
  assert.deepEqual(parseSchedule(x96, scheduleDirection('2'), 0).times, ['06:35']);
});

test('nothing guesses the direction from a list position any more', () => {
  const files = readdirSync(new URL('../src', import.meta.url), { recursive: true })
    .filter((f) => /\.tsx?$/.test(f));
  const guessing = files.filter((f) => (
    /\?\s*'come'\s*:\s*'go'/.test(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'))));
  assert.deepEqual(guessing, ['utils/scheduleUtils.ts'], 'only scheduleDirection may decide');
});

const LINES = new Map([['1173', { LineCode: '1173', LineID: '201', LineDescr: '', LineDescrEng: 'A - B' }]]);
const ROUTE = (code, type) => (
  { RouteCode: code, LineCode: '1173', RouteDescr: '', RouteDescrEng: 'B - A', RouteType: type });
const DUE = (veh, min, route = '10') => ({ route_code: route, veh_code: veh, btime2: String(min) });

test('a line keeps every bus, so the next one takes over when the first has gone', () => {
  const { lines } = buildLineGroups([ROUTE('10', '2')], [DUE('c', 27), DUE('a', 2), DUE('b', 10)], LINES);
  const [line] = lines;
  assert.equal(line.nextMin, 2);
  assert.equal(line.routeType, '2');
  assert.deepEqual(nextArrival(line.arrivals, 0), { min: 2, vehicle: 'a', routeCode: '10' });
  assert.deepEqual(nextArrival(line.arrivals, 3), { min: 7, vehicle: 'b', routeCode: '10' });
  assert.equal(nextArrival(line.arrivals, 28), null);
});

test('a map opened from a stop shows the direction that stops there', () => {
  const { lines: [line] } = buildLineGroups([ROUTE('10', '2'), ROUTE('11', '2')], [DUE('a', 4, '11')], LINES);
  assert.equal(lineMapParams(line, LINES).routeCode, '10');
  // The bus coming can be on another variant of the line than the first listed.
  const p = lineMapParams(line, LINES, { stopCode: '99', bus: line.arrivals[0] });
  assert.deepEqual([p.routeCode, p.stopCode, p.vehicle], ['11', '99', 'a']);
  const quiet = lineMapParams(line, LINES, { stopCode: '99', bus: null });
  assert.equal('vehicle' in quiet, false);
});
