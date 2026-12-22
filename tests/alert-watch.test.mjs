/**
 * The arrival alert, run for real against a fake clock and a fake OASA.
 *
 * `react-native-background-actions` is the installed library; only its native
 * half is replaced. That matters: the library stops the service when a task
 * returns, whichever task it was, and that is what killed a re-armed alert.
 *
 * Run with `npm test`.
 */

import { stub } from './ts-resolve.mjs';
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const sim = globalThis.__sim = {
  tasks: new Map(), service: null, arrivals: [], calls: 0, hold: null,
  notices: [], posts: [], popups: [], sounds: [], active: false,
};

stub('react-native', `
  const s = globalThis.__sim;
  export const Platform = { OS: 'android' };
  export const Vibration = { vibrate() {} };
  export const Alert = { alert: (t) => s.popups.push(t) };
  export const AppRegistry = { registerHeadlessTask: (n, f) => s.tasks.set(n, f) };
  export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) };
  export class NativeEventEmitter { addListener() {} }
  export const NativeModules = { RNBackgroundActions: {
    async start(o) { s.service = o.taskName; void s.tasks.get(o.taskName)()(); },
    async stop() { s.service = null; },
    async updateNotification(o) { s.notices.push(o.taskDesc); },
  } };
`);
stub('eventemitter3', 'export default class { on() {} emit() {} }');
stub('expo-av', `export const Audio = { setAudioModeAsync: async () => {}, Sound: { createAsync: async (_f, o) => {
  globalThis.__sim.sounds.push(o);
  return { sound: { playAsync: async () => {}, stopAsync: async () => {}, unloadAsync: async () => {}, setOnPlaybackStatusUpdate() {} } };
} } };`);
stub('expo-constants', "export const ExecutionEnvironment = { StoreClient: 'x' }; export default { executionEnvironment: 'standalone' };");
stub('expo-notifications', `
  export const setNotificationHandler = () => {};
  export const AndroidImportance = { HIGH: 4 }; export const AndroidNotificationPriority = { MAX: 'max' };
  export const getPermissionsAsync = async () => ({ status: 'granted' });
  export const requestPermissionsAsync = getPermissionsAsync;
  export const setNotificationChannelAsync = async () => {};
  export const scheduleNotificationAsync = async (n) => { globalThis.__sim.posts.push(n.content.title); };
`);
stub('./api', `export const getStopArrivals = (_c, { signal }) => {
  const s = globalThis.__sim; s.calls++;
  if (!s.hold) return Promise.resolve(s.arrivals);
  return new Promise((_ok, fail) => signal.addEventListener('abort', () => fail(new Error('aborted'))));
};`);
stub('./appState', 'export const isAppActive = () => globalThis.__sim.active;');
// Metro bundles the sounds; here they only have to exist.
Object.assign(globalThis, { require: () => 1 });

mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-22T10:00:00Z') });
const { startAlertWatch, stopAlertWatch } = await import('../src/services/notifications.ts');

/** Let promises settle, then move the clock, a second at a time. */
async function pass(seconds) {
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  await settle();
  for (let i = 0; i < seconds; i++) { mock.timers.tick(1000); await settle(); }
}
const DUE = (veh, min) => ({ route_code: '10', veh_code: veh, btime2: String(min) });
const WATCH = { stopCode: '99', stopName: 'SYNTAGMA', thresholdMin: 5, lineId: '140', routeCodes: ['10'] };
const TRACK = { ...WATCH, track: { vehicle: 'mine', lineCode: '1', lineDescr: '', routeCode: '10' } };

beforeEach(async () => {
  sim.hold = null;
  await stopAlertWatch();
  await pass(3);
  Object.assign(sim, { arrivals: [], calls: 0, notices: [], posts: [], popups: [], sounds: [], active: false });
});

test('an alert re-armed while the old one was asking OASA stays alive', async () => {
  sim.hold = true;
  await startAlertWatch(WATCH);
  await pass(1);
  assert.equal(sim.calls, 1, 'the first watch has a request out');
  await stopAlertWatch();
  sim.hold = null;
  sim.arrivals = [DUE('a', 30)];
  await startAlertWatch({ ...WATCH, thresholdMin: 10 });
  await pass(40);
  assert.ok(sim.service, 'the service was stopped under the new alert');
  sim.arrivals = [DUE('a', 9)];
  await pass(31);
  assert.deepEqual(sim.posts, ['🚌 140 arriving!']);
});

test('following one bus ignores the bus in front of it', async () => {
  sim.arrivals = [DUE('other', 1), DUE('mine', 12)];
  await startAlertWatch(TRACK);
  await pass(35);
  assert.deepEqual(sim.posts, []);
  sim.arrivals = [DUE('mine', 5)];
  await pass(31);
  assert.deepEqual(sim.posts, ['🚌 140 arriving!']);
});

test('the ongoing notification counts down', async () => {
  sim.arrivals = [DUE('mine', 12)];
  await startAlertWatch(TRACK);
  await pass(2);
  sim.arrivals = [DUE('mine', 11)];
  await pass(31);
  assert.deepEqual(sim.notices, [
    '12 min away · alert at 5 min · SYNTAGMA', '11 min away · alert at 5 min · SYNTAGMA']);
});

test('a followed bus that vanishes is reported lost, but not for one missed poll', async () => {
  sim.arrivals = [DUE('mine', 12)];
  await startAlertWatch(TRACK);
  await pass(2);
  sim.arrivals = [];
  await pass(90);
  assert.deepEqual(sim.posts, []);
  await pass(60);
  assert.deepEqual(sim.posts, ['Lost 140']);
  assert.equal(sim.service, null);
});

test('with no bus listed yet, an ordinary alert keeps waiting', async () => {
  await startAlertWatch(WATCH);
  await pass(300);
  assert.deepEqual(sim.posts, []);
  assert.ok(sim.service);
});

test('the pop-up is only for someone looking at the app', async () => {
  sim.arrivals = [DUE('a', 3)];
  await startAlertWatch(WATCH);
  await pass(5);
  assert.deepEqual([sim.posts.length, sim.popups.length], [1, 0]);
  sim.active = true;
  await startAlertWatch(WATCH);
  await pass(5);
  assert.deepEqual([sim.posts.length, sim.popups.length], [2, 1]);
});

test('the keep-alive sound is muted, so it takes no audio focus', async () => {
  sim.arrivals = [DUE('a', 30)];
  await startAlertWatch(WATCH);
  await pass(1);
  assert.equal(sim.sounds[0].isMuted, true);
});
