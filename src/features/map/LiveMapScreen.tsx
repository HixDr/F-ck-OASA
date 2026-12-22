/**
 * Live Map screen — real-time bus positions on a dark-themed Google Map.
 * Uses react-native-maps (Google Maps provider) for native performance.
 *
 * Polling is React Query's job (useBusLocations / useArrivals) and bus motion
 * is Animated's job (components/BusLayer). This component re-renders when its
 * own state changes and not otherwise — no requestAnimationFrame loop, no
 * setInterval, no per-frame `setOptions` on the native header.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { lineBadge, spokenLine } from '../../utils/lineLabels';
import { View, Text, ActivityIndicator, Alert } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Polyline } from 'react-native-maps';
import { Ionicons } from '@expo/vector-icons';
import { colors, font } from '../../theme';
import {
  useBusLocations, useStops, useRoutes, useSchedule, useArrivals, useRoutesForStop, BUS_POLL_MS,
} from '../../hooks';
import { useLinesMap, useCatalogueHeal } from '../../hooks/useLinesMap';
import { useInitialRegion } from '../../hooks/useInitialRegion';
import { useUserLocation } from '../../hooks/useUserLocation';
import { getRouteDetails } from '../../services/api';
import {
  isFavorite, addFavorite, removeFavorite, getStamps, addStamp, removeStamp,
  getToggle, setToggle, getCachedBusPositions, setCachedBusPositions,
  isFavoriteStop, addFavoriteStop, removeFavoriteStop,
  getCachedRouteShape, setCachedRouteShape,
} from '../../services/storage';
import { useNetworkStatus } from '../../services/network';
import { useSettings } from '../settings/SettingsProvider';
import { METRO_POLYLINES } from '../../data/metroPolylines';
import { mapStyles as ms } from '../../theme/mapStyles';
import {
  buildLineGroups, describeApiError, getArrivalColor, isInRegion, lineMapParams, simplifyPath, type LineGroup,
} from './mapUtils';
import StampModal from '../../components/StampModal';
import ScheduleGrid from '../../components/ScheduleGrid';
import UserLocationMarker from '../../components/UserLocationMarker';
import Pressable from '../../ui/Pressable';
import { MAP_SCREEN_CONTENT_STYLE, MapSurfaceSlot, useMapSurface, type MapFrame } from '../../ui/MapHost';
import MapControls, { type MapToggle } from '../../ui/MapControls';
import StopSheet, { useStopSheetInset, type StopSheetArrival, type StopSheetLine } from '../../ui/StopSheet';
import TrackSheet from '../../ui/TrackSheet';
import RefreshTimer from './components/RefreshTimer';
import MapStatus from './components/MapStatus';
import BusLayer, { type RawBus } from './components/BusLayer';
import StampLayer from './components/StampLayer';
import { RouteStopMarker } from './components/StopMarkers';
import { StopMarkerCaptureHost } from './components/StopMarkerImages';
import { useMinuteTick, useScreenFocused, useVisibleRegion, useWalkingRoute } from './components/mapHooks';
import { useBusTrack } from './components/useBusTrack';
import { fixAgeSec, followRegion, OLD_FIX_SEC } from './busTracking';
import { BusMarkerRenderer, useBusMarkerImage } from '../../components/BusMarkerSvg';
import { mapPerf } from '../../utils/mapPerf';
import { bearingBetween } from '../../utils/geo';
import { athensNowMin, parseSchedule, scheduleDirection, type LineSchedule } from '../../utils/scheduleUtils';
import { s } from './LiveMapScreen.styles';
import type { MapStamp } from '../../types';

/** Douglas-Peucker tolerance for the route shape, metres. `getRouteDetails`
 *  hands back 300-1500 raw points; below ~8m nothing is visible at city zoom. */
const ROUTE_SIMPLIFY_M = 8;
/** Above this latitude span (~28 km) stop markers are hidden outright. That is
 *  wider than any Athens line, so the default fitted view still shows them;
 *  it only kicks in when the user has zoomed past the point of usefulness. */
const STOP_HIDE_DELTA = 0.25;

const EMPTY_BUSES: RawBus[] = [];
const NO_SCHEDULE: LineSchedule = { times: [], nextDeparture: null, nextIsTomorrow: false };
const EMPTY_STOPS: StopWithBearing[] = [];
const FIT_PADDING = { top: 60, right: 60, bottom: 60, left: 60 };

interface ParsedStop { lat: number; lng: number; name: string; code: string }
interface StopWithBearing extends ParsedStop { bearing: number }

/* ── Live Map Component ──────────────────────────────────────── */

export default function LiveMapScreen() {
  useEffect(() => { mapPerf('line map screen mounted'); }, []);
  const router = useRouter();
  /* The three after the line come from a stop — see `lineMapParams`. They only say
     how the screen opens; after that its own state decides, until the alert pill
     asks for its bus again, which `asked` marks. */
  const { lineCode, lineId, lineDescr, routeCode, stopCode, vehicle, asked } = useLocalSearchParams<{
    lineCode: string;
    lineId: string;
    lineDescr: string;
    routeCode?: string;
    stopCode?: string;
    vehicle?: string;
    asked?: string;
  }>();

  // expo-router's native stack keeps pushed-behind screens mounted. Everything
  // that polls or animates is gated on this.
  const focused = useScreenFocused();
  const minuteTick = useMinuteTick();

  const { data: allRoutes, error: routesError, refetch: refetchRoutes } = useRoutes(lineCode);
  const { linesMap, linesReady } = useLinesMap();
  const [activeRouteCode, setActiveRouteCode] = useState<string | undefined>(routeCode);
  const [fav, setFav] = useState(() => isFavorite(lineCode));
  const [showRouteMenu, setShowRouteMenu] = useState(false);
  const [showSchedule, setShowSchedule] = useState(() => getToggle('schedule', false));
  const [showMetro, setShowMetro] = useState(() => getToggle('metro', true));
  const [showStamps, setShowStamps] = useState(() => getToggle('stamps', true));
  const { primaryColor, iconStyle } = useSettings();

  // Stop all-lines expansion state
  const [showAllLines, setShowAllLines] = useState(false);
  /* Declared up here with the rest of the screen's state, not beside the stop
     sheet below: the timetable query is gated on it and runs earlier. */
  const [selectedStop, setSelectedStop] = useState<ParsedStop | null>(null);

  /** The bus being followed, and the stop it is being followed to. */
  const [tracked, setTracked] = useState<{ vehicle: string; targetCode: string | null } | null>(
    () => (vehicle ? { vehicle, targetCode: stopCode ?? null } : null),
  );
  /** The camera keeps up with it, until the user moves the map. */
  const [following, setFollowing] = useState(true);

  // Stamp state
  const [stamps, setStamps] = useState<MapStamp[]>(() => getStamps());
  const [stampModal, setStampModal] = useState<{ lat: number; lng: number } | null>(null);
  const [stampName, setStampName] = useState('');
  const [stampEmoji, setStampEmoji] = useState('📍');

  // Schedule
  /* Deferred: the overlay is off by default and the stop sheet's next-departure
     row needs nothing until a stop is tapped, so this no longer competes with
     the route and stop requests for the open. */
  const { data: scheduleData, isLoading: loadingSchedule } =
    useSchedule(lineCode, showSchedule || selectedStop != null);
  const activeRouteType = allRoutes?.find((r) => r.RouteCode === activeRouteCode)?.RouteType;
  /* The same parser the saved-stop cards use. This screen had its own copy, on the
     phone's clock instead of Athens' and with no idea that the next departure can
     be tomorrow's. */
  const schedule = useMemo(() => {
    if (!scheduleData || !activeRouteType) return NO_SCHEDULE;
    return parseSchedule(scheduleData, scheduleDirection(activeRouteType), athensNowMin());
    // minuteTick: without it "Next: 14:05" stays on screen long after 14:05.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheduleData, activeRouteType, minuteTick]);

  // Auto-select first route, unless the way in already named one
  useEffect(() => {
    if (allRoutes && allRoutes.length > 0 && !activeRouteCode) {
      setActiveRouteCode(allRoutes[0].RouteCode);
    }
  }, [allRoutes, activeRouteCode]);

  /* ── Route shape ───────────────────────────────────────────── */

  const [routePath, setRoutePath] = useState<Array<{ lat: number; lng: number }>>([]);
  const [shapeError, setShapeError] = useState<unknown>(null);
  const [shapeLoading, setShapeLoading] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (!activeRouteCode) { setRoutePath([]); setShapeError(null); setShapeLoading(false); return; }
    // Toggling direction A→B→A could land B's polyline last, and every A bus
    // then snapped onto B's geometry. The abort signal is the stale guard.
    const ac = new AbortController();
    const code = activeRouteCode;
    setRoutePath([]);
    setShapeError(null);
    setShapeLoading(true);

    /* Cache-first, then revalidate. The shape is the largest response of the
       whole open, so drawing the stored one immediately is the difference
       between a line that appears with the map and one that arrives after it. */
    let drewFromCache = false;
    let networkLanded = false;

    getCachedRouteShape(code).then((cached) => {
      // A network reply that has already landed is newer by definition.
      if (ac.signal.aborted || networkLanded || !cached || cached.length < 2) return;
      drewFromCache = true;
      setRoutePath(cached);
      setShapeLoading(false);
    });

    getRouteDetails(code, { signal: ac.signal })
      .then((pts) => {
        if (ac.signal.aborted) return;
        networkLanded = true;
        // Stored simplified so the warm path skips this pass too.
        const simplified = simplifyPath(pts, ROUTE_SIMPLIFY_M);
        setRoutePath(simplified);
        setShapeLoading(false);
        if (simplified.length > 1) setCachedRouteShape(code, simplified);
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        networkLanded = true;
        setShapeLoading(false);
        // A cached line already on screen is worth more than an error about a
        // refresh the user never asked for. Only a route we have never drawn
        // reports failure.
        if (drewFromCache) return;
        // getRouteDetails throws now, so [] genuinely means "no shape on file"
        // and this branch genuinely means "the request failed".
        setRoutePath([]);
        setShapeError(err);
      });
    return () => ac.abort();
  }, [activeRouteCode, retryNonce]);

  const {
    data: buses, dataUpdatedAt: busUpdatedAt, isFetching: busFetching,
    error: busError, refetch: refetchBuses,
  } = useBusLocations(activeRouteCode, focused);
  const { data: stops, error: stopsError, refetch: refetchStops } = useStops(activeRouteCode);
  const isOnline = useNetworkStatus();

  // 1 Hz GPS only while this screen is actually on top of the stack.
  const { userLocationRef, userLoc, userHeading } = useUserLocation({ highAccuracy: focused });

  /* ── Bus marker bitmap ─────────────────────────────────────── */

  const busSvgRef = useRef<any>(null);
  const trackedSvgRef = useRef<any>(null);
  const busMarkerUri = useBusMarkerImage(busSvgRef, primaryColor);
  const trackedMarkerUri = useBusMarkerImage(trackedSvgRef, primaryColor);

  /* ── Buses ─────────────────────────────────────────────────── */

  const [staleBusTs, setStaleBusTs] = useState<number | null>(null);
  const [staleBuses, setStaleBuses] = useState<RawBus[]>(EMPTY_BUSES);
  const staleLoadedFor = useRef<string | null>(null);

  const parsedBuses = useMemo<RawBus[]>(() => {
    if (!buses || buses.length === 0) return EMPTY_BUSES;
    // OASA occasionally reports the same VEH_NO twice on one route. Duplicate
    // React keys silently drop a marker, so collapse on the vehicle number.
    const byId = new Map<string, RawBus>();
    for (const b of buses) {
      if (b.ROUTE_CODE !== activeRouteCode) continue;
      const lat = parseFloat(b.CS_LAT);
      const lng = parseFloat(b.CS_LNG);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      byId.set(b.VEH_NO, { id: b.VEH_NO, lat, lng, seen: b.CS_DATE });
    }
    return byId.size > 0 ? [...byId.values()] : EMPTY_BUSES;
  }, [buses, activeRouteCode]);

  useEffect(() => {
    if (parsedBuses.length > 0 && activeRouteCode) {
      setCachedBusPositions(activeRouteCode, parsedBuses);
      setStaleBusTs(null);
      setStaleBuses(EMPTY_BUSES);
    }
  }, [parsedBuses, activeRouteCode]);

  useEffect(() => {
    // The cached lookup is per route, so the "already tried" latch has to be
    // too — otherwise switching direction while offline never loads again.
    if (!activeRouteCode || staleLoadedFor.current === activeRouteCode) return;
    if (isOnline || (buses && buses.length > 0)) return;
    staleLoadedFor.current = activeRouteCode;
    let cancelled = false;
    getCachedBusPositions(activeRouteCode).then((cached) => {
      if (cancelled || !cached || cached.buses.length === 0) return;
      // Discard stale positions older than 1 hour
      if ((Date.now() - cached.ts) / 60000 > 60) return;
      setStaleBuses(cached.buses);
      setStaleBusTs(cached.ts);
    });
    return () => { cancelled = true; };
  }, [activeRouteCode, isOnline, buses]);

  const staleLabel = useMemo(() => {
    if (!staleBusTs) return null;
    const diffMin = Math.round((Date.now() - staleBusTs) / 60000);
    if (diffMin < 1) return 'last seen <1 min ago';
    if (diffMin < 60) return `last seen ${diffMin} min ago`;
    const h = Math.floor(diffMin / 60);
    return `last seen ${h}h ago`;
    // minuteTick: this used to be pinned at "<1 min ago" for as long as the
    // pill was on screen, because Date.now() was not a dependency of anything.
  }, [staleBusTs, minuteTick]);

  const busMarkers = parsedBuses.length > 0 ? parsedBuses : staleBuses;
  const busStale = staleBuses.length > 0 && parsedBuses.length === 0;

  /* A bus whose tracker went quiet stays in the feed where it was last seen, and
     the map drew it like any other. Keyed on the poll, not on the buses: an
     unchanged answer is exactly how one gets old. */
  const oldBusIds = useMemo(() => {
    const old = new Set<string>();
    for (const b of parsedBuses) {
      const age = fixAgeSec(b.seen, busUpdatedAt);
      if (age != null && age > OLD_FIX_SEC) old.add(b.id);
    }
    return old;
  }, [parsedBuses, busUpdatedAt]);

  /* ── Stops & geometry ──────────────────────────────────────── */

  const parsedStops = useMemo<ParsedStop[]>(() => {
    if (!stops) return [];
    return stops.map((st) => ({
      lat: parseFloat(st.StopLat), lng: parseFloat(st.StopLng),
      name: st.StopDescrEng || st.StopDescr, code: st.StopCode,
    }));
  }, [stops]);

  // Bearings for directional stop markers
  const stopsWithBearings = useMemo<StopWithBearing[]>(() => {
    if (parsedStops.length < 2) return parsedStops.map((st) => ({ ...st, bearing: 0 }));
    return parsedStops.map((st, i) => {
      const next = parsedStops[Math.min(i + 1, parsedStops.length - 1)];
      const prev = parsedStops[Math.max(i - 1, 0)];
      const target = i < parsedStops.length - 1 ? next : prev;
      return { ...st, bearing: bearingBetween(st.lat, st.lng, target.lat, target.lng) };
    });
  }, [parsedStops]);

  const routeShape = useMemo(() => simplifyPath(routePath, ROUTE_SIMPLIFY_M), [routePath]);

  // One source of truth for the drawn line AND the interpolator. They used to
  // disagree: the polyline fell back to stops while the interpolator got an
  // empty route and bailed, so buses teleported every poll with bearing 0.
  const routeGeometry = useMemo(() => (
    routeShape.length > 1
      ? routeShape
      : parsedStops.map((p) => ({ lat: p.lat, lng: p.lng }))
  ), [routeShape, parsedStops]);

  const routePolyline = useMemo(
    () => routeGeometry.map((p) => ({ latitude: p.lat, longitude: p.lng })),
    [routeGeometry],
  );

  /* ── Viewport culling ──────────────────────────────────────── */

  const initialRegion = useInitialRegion(0.05);
  const { region, onRegionChangeStart, onRegionChangeComplete } = useVisibleRegion();

  const stopsHidden = region != null && region.latitudeDelta > STOP_HIDE_DELTA;
  const visibleStops = useMemo(() => {
    // Before the map has reported a region we cannot cull safely — a missed
    // first event would otherwise leave the route drawn with no stops on it.
    if (!region) return stopsWithBearings;
    if (region.latitudeDelta > STOP_HIDE_DELTA) return EMPTY_STOPS;
    return stopsWithBearings.filter((st) => isInRegion(st.lat, st.lng, region));
  }, [stopsWithBearings, region]);

  // Metro polyline data (pre-computed constant)
  const metroLines = useMemo(() => METRO_POLYLINES.map((line, i) => (
    <Polyline key={`mp-${i}`} coordinates={line.coords}
      strokeColor={line.color + '99'} strokeWidth={2.5} lineCap="round" />
  )), []);

  const lineRouteCodes = useMemo(
    () => new Set((allRoutes ?? []).map((r) => r.RouteCode)),
    [allRoutes],
  );

  /* ── Selected stop ─────────────────────────────────────────── */

  const selectedStopCode = selectedStop?.code ?? null;

  // React Query owns arrivals polling: keyed by stop code, so a slow response
  // for stop A can no longer land in stop B's card, and it pauses when the
  // screen is unfocused or the app is backgrounded.
  const arrivalsQuery = useArrivals(selectedStopCode ?? undefined, focused);
  // `useArrivals` keeps the previous result as placeholder data so a 15s
  // refetch does not flash a spinner — but across a *key* change that
  // placeholder is the previous stop's arrivals. `isPlaceholderData` is true
  // only in that case, which is exactly when it must not be shown.
  const rawArrivals = arrivalsQuery.isPlaceholderData ? undefined : arrivalsQuery.data;
  const arrivalsLoading = arrivalsQuery.isLoading || arrivalsQuery.isPlaceholderData;

  const arrivals = useMemo(() => {
    if (!rawArrivals) return null;
    return rawArrivals
      .filter((a) => lineRouteCodes.has(a.route_code))
      .sort((a, b) => Number(a.btime2) - Number(b.btime2))
      .slice(0, 5)
      .map((a) => {
        const min = Number(a.btime2);
        return { min, color: getArrivalColor(min), vehicle: a.veh_code, routeCode: a.route_code };
      });
  }, [rawArrivals, lineRouteCodes]);

  const walkTarget = useMemo(
    () => (selectedStop ? { lat: selectedStop.lat, lng: selectedStop.lng, key: selectedStop.code } : null),
    [selectedStop],
  );
  const walk = useWalkingRoute(walkTarget, userLoc);

  // Read through a ref so `onStopPress` stays stable — a new callback identity
  // would re-render every memoized marker whenever the stop list changed.
  const stopsByCode = useMemo(
    () => new Map(parsedStops.map((st) => [st.code, st])),
    [parsedStops],
  );
  const stopsByCodeRef = useRef(stopsByCode);
  stopsByCodeRef.current = stopsByCode;

  const trackedRef = useRef(tracked);
  trackedRef.current = tracked;
  const selectedStopRef = useRef(selectedStop);
  selectedStopRef.current = selectedStop;

  const onStopPress = useCallback((code: string) => {
    const st = stopsByCodeRef.current.get(code);
    if (!st) return;
    // While a bus is followed, a stop on the map means "to here".
    if (trackedRef.current) {
      setTracked((t) => t && { ...t, targetCode: code });
      setFollowing(true);
      return;
    }
    setSelectedStop(st);
    setShowAllLines(false);
  }, []);

  const closeStop = useCallback(() => {
    setSelectedStop(null);
    setShowAllLines(false);
  }, []);

  // Opened from a stop with no bus on its way: show the stop itself.
  const openedStop = useRef(false);
  useEffect(() => {
    if (openedStop.current || !stopCode || vehicle || parsedStops.length === 0) return;
    openedStop.current = true;
    const st = stopsByCode.get(stopCode);
    if (st) setSelectedStop(st);
  }, [stopCode, vehicle, parsedStops, stopsByCode]);

  /* ── The bus being followed ────────────────────────────────── */

  const track = useBusTrack({
    vehicle: tracked?.vehicle ?? null,
    routeCode: activeRouteCode,
    targetCode: tracked?.targetCode ?? null,
    stops: parsedStops,
    geometry: routeGeometry,
    buses: parsedBuses,
    busesAt: busUpdatedAt,
    active: focused,
  });

  const followBus = useCallback((id: string, targetCode: string | null) => {
    setTracked({ vehicle: id, targetCode });
    setFollowing(true);
    setSelectedStop(null);
    setShowAllLines(false);
  }, []);

  const answered = useRef(asked);
  useEffect(() => {
    if (asked === answered.current || !vehicle) return;
    answered.current = asked;
    setActiveRouteCode(routeCode);
    followBus(vehicle, stopCode ?? null);
  }, [asked, vehicle, routeCode, stopCode, followBus]);

  // With a stop open, the bus tapped is the one being waited for there.
  const onBusPress = useCallback(
    (id: string) => followBus(id, selectedStopRef.current?.code ?? trackedRef.current?.targetCode ?? null),
    [followBus],
  );

  const onPressArrival = useCallback((a: StopSheetArrival) => {
    // The line's other direction can call at the same stop.
    setActiveRouteCode(a.routeCode);
    followBus(a.vehicle, selectedStopRef.current?.code ?? null);
  }, [followBus]);

  const onPickTarget = useCallback((code: string | null) => {
    setTracked((t) => t && { ...t, targetCode: code });
    setFollowing(true);
  }, []);

  const stopTracking = useCallback(() => setTracked(null), []);

  const trackTarget = track.targetPassed ? null : track.target;
  const trackAlert = useMemo(() => (
    tracked && trackTarget && activeRouteCode
      ? {
          stopCode: trackTarget.code,
          stopName: trackTarget.name,
          lineId: lineId || null,
          routeCodes: [activeRouteCode],
          track: {
            vehicle: tracked.vehicle, lineCode, lineDescr: lineDescr ?? '', routeCode: activeRouteCode,
          },
        }
      : null
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scalars, not the
    // target object, which is new on every arrivals poll
  ), [tracked, trackTarget?.code, trackTarget?.name, activeRouteCode, lineId, lineCode, lineDescr]);

  // Saved-stop state, mirrored so the bookmark icon can re-render on toggle.
  const [stopSaved, setStopSaved] = useState(false);
  useEffect(() => {
    setStopSaved(selectedStop ? isFavoriteStop(selectedStop.code) : false);
  }, [selectedStop]);

  const toggleStopSaved = useCallback(() => {
    if (!selectedStop) return;
    if (isFavoriteStop(selectedStop.code)) {
      Alert.alert('Remove Stop', `Remove "${selectedStop.name}" from saved stops?`, [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Remove', style: 'destructive', onPress: () => {
          removeFavoriteStop(selectedStop.code);
          setStopSaved(false);
        } },
      ]);
    } else {
      addFavoriteStop({ stopCode: selectedStop.code, stopName: selectedStop.name, lat: selectedStop.lat, lng: selectedStop.lng });
      setStopSaved(true);
    }
  }, [selectedStop]);

  // An alert armed here watches every direction of the line being tracked.
  const alertTarget = useMemo(
    () => ({ lineId: lineId ?? '', routeCodes: [...lineRouteCodes] }),
    [lineId, lineRouteCodes],
  );

  // All lines at this stop — cached + offline-tolerant via the shared hook.
  const { data: stopRoutes, isLoading: loadingStopLines } = useRoutesForStop(
    showAllLines && selectedStopCode ? selectedStopCode : undefined,
  );
  const stopBuilt = useMemo(() => {
    if (!showAllLines || !stopRoutes) return null;
    /* Not until the line catalogue is usable: a badge built without it reads
       out the internal LineCode instead of the line number. */
    if (!linesReady) return null;
    return buildLineGroups(stopRoutes, rawArrivals ?? [], linesMap);
  }, [showAllLines, stopRoutes, rawArrivals, linesMap, linesReady]);
  const stopLines: LineGroup[] | null = stopBuilt?.lines ?? null;
  useCatalogueHeal(stopBuilt?.unresolved);

  /* ── Map interactions ──────────────────────────────────────── */

  const onMapLongPress = useCallback((e: { nativeEvent: { coordinate: { latitude: number; longitude: number } } }) => {
    setStampName(''); setStampEmoji('📍');
    setStampModal({ lat: e.nativeEvent.coordinate.latitude, lng: e.nativeEvent.coordinate.longitude });
  }, []);

  const onRemoveStamp = useCallback((id: string) => setStamps(removeStamp(id)), []);

  /* ── The shared map surface ────────────────────────────────── */

  /* Everything that used to be a JSX child of this screen's own `<MapView>`.
     There is no `<MapView>` here any more — one lives behind the navigator for
     the life of the process (src/ui/MapHost.tsx) and this screen borrows it while
     it is focused, handing over exactly this element tree. The elements are still
     created here, by this render, closing over this screen's state; only the
     place they are mounted has moved. */
  const mapChildren = (
    <>
      {/* Route polyline */}
      {routePolyline.length > 1 && (
        <Polyline coordinates={routePolyline} strokeColor={primaryColor + 'AA'}
          strokeWidth={3.5} lineCap="round" lineJoin="round" zIndex={0} />
      )}

      {/* Walking route */}
      {walk.coords.length > 1 && (
        <Polyline coordinates={walk.coords} strokeColor="#4285F4"
          strokeWidth={4} lineDashPattern={[8, 6]} lineCap="round" lineJoin="round" />
      )}

      {/* Metro polylines */}
      {showMetro && metroLines}

      {/* Stop markers — bus icon with directional arrow */}
      {visibleStops.map((stop) => (
        <RouteStopMarker
          key={`st-${stop.code}`}
          code={stop.code}
          lat={stop.lat}
          lng={stop.lng}
          bearing={stop.bearing}
          selected={stop.code === (tracked ? trackTarget?.code : selectedStopCode)}
          color={primaryColor}
          onPress={onStopPress}
        />
      ))}

      {/* Buses — animated natively, no React state per frame */}
      <BusLayer
        buses={busMarkers}
        route={routeGeometry}
        imageUri={busMarkerUri}
        trackedImageUri={trackedMarkerUri}
        trackedId={tracked?.vehicle ?? null}
        oldIds={oldBusIds}
        onPress={onBusPress}
        color={primaryColor}
        durationMs={BUS_POLL_MS}
        stale={busStale}
        active={focused}
      />

      {/* Stamps */}
      {showStamps && <StampLayer stamps={stamps} onRemove={onRemoveStamp} />}

      {/* User location */}
      {userLoc && (
        <UserLocationMarker
          lat={userLoc.lat} lng={userLoc.lng}
          heading={userHeading} iconStyle={iconStyle}
        />
      )}
    </>
  );

  const sheetInset = useStopSheetInset(selectedStop != null || tracked != null);

  const onMapMoveStart = useCallback((byUser: boolean) => {
    onRegionChangeStart();
    if (byUser) setFollowing(false);
  }, [onRegionChangeStart]);

  /** The map's size on screen, for framing the followed bus. */
  const [mapSize, setMapSize] = useState<{ width: number; height: number } | null>(null);

  const { revealed, ready: mapReady, getMap, onFrame } = useMapSurface({
    label: 'line map',
    focused,
    initialRegion,
    children: mapChildren,
    // This screen's camera is 2D; a tilted basemap makes the route unreadable.
    pitchEnabled: false,
    onLongPress: onMapLongPress,
    onRegionChangeStart: onMapMoveStart,
    onRegionChangeComplete,
  });

  const onSlotFrame = useCallback((frame: MapFrame) => {
    onFrame(frame);
    setMapSize({ width: frame.width, height: frame.height });
  }, [onFrame]);

  // Fit map to route bounds — once per screen, on the first direction whose
  // stops actually arrive.
  //
  // Switching direction deliberately does NOT re-fit: the stop list is refetched
  // per RouteCode, so `parsedStops` changes identity and this effect runs again,
  // but by then the user has usually panned and zoomed somewhere of their own
  // choosing and yanking the camera back throws that away. The other direction
  // of a line covers nearly the same ground, so there is nothing to re-frame.
  // Latching on the route code instead of a plain boolean is what caused it.
  const hasFitted = useRef(false);
  useEffect(() => {
    // Both guards are load-bearing for "exactly once": the stops arrive
    // asynchronously (instantly from cache, seconds later from the network),
    // and latching on an empty list would lock out the only fit we get.
    if (!mapReady || !activeRouteCode || parsedStops.length < 2) return;
    if (hasFitted.current || tracked) return;
    /* Null unless this screen currently holds the surface. That guard is new and
       it is load-bearing: the map is shared now, so a blurred line map whose
       stops arrive late would otherwise reframe the camera out from under
       whichever screen is on top of it. */
    const map = getMap();
    // On Android fitToCoordinates is a no-op before the map is ready, and the
    // old code latched `hasFitted` *before* calling it — so a fast cached load
    // left the camera at initialRegion with the route off-screen, forever.
    if (!map) return;
    map.fitToCoordinates(
      parsedStops.map((p) => ({ latitude: p.lat, longitude: p.lng })),
      { edgePadding: FIT_PADDING, animated: true },
    );
    hasFitted.current = true;
    // activeRouteCode stays a dependency so a direction switched *before* the
    // first fit still gets one — that user has never been positioned at all.
  }, [mapReady, activeRouteCode, parsedStops, getMap, tracked]);

  /* Keep the followed bus, and the stop it is heading for, in view. After the
     reveal, not when the map is ready: the host sets this screen's first camera in
     between, and would undo it. */
  const busLat = track.bus?.lat;
  const busLng = track.bus?.lng;
  const targetLat = trackTarget?.lat;
  const targetLng = trackTarget?.lng;
  useEffect(() => {
    if (!following || !revealed || !mapSize || busLat == null || busLng == null) return;
    const map = getMap();
    if (!map) return;
    const to = targetLat != null && targetLng != null ? { lat: targetLat, lng: targetLng } : null;
    map.animateToRegion(
      followRegion({ lat: busLat, lng: busLng }, to, { ...mapSize, covered: sheetInset }), 700,
    );
    // Closing the tracker must not send the camera off to fit the whole line.
    hasFitted.current = true;
  }, [following, revealed, mapSize, sheetInset, busLat, busLng, targetLat, targetLng, getMap]);

  const recenter = useCallback(() => {
    const loc = userLocationRef.current;
    const map = getMap();
    if (loc && map) {
      // Looking at yourself is moving the map away from the bus.
      setFollowing(false);
      map.animateToRegion({
        latitude: loc.lat, longitude: loc.lng,
        latitudeDelta: 0.01, longitudeDelta: 0.01,
      }, 500);
    }
  }, [userLocationRef, getMap]);

  const selectRoute = useCallback((routeCode: string) => {
    setActiveRouteCode(routeCode);
    setShowRouteMenu(false);
    setTracked(null);
    closeStop();
  }, [closeStop]);

  const toggleAllLines = useCallback(() => setShowAllLines((v) => !v), []);

  const openLine = useCallback((line: StopSheetLine) => {
    const group = stopLines?.find((l) => l.lineCode === line.lineCode);
    if (!group || !selectedStopCode) return;
    router.push({
      pathname: '/map/[lineCode]',
      params: lineMapParams(group, linesMap, {
        stopCode: selectedStopCode,
        bus: group.arrivals[0] ?? null,
      }),
    });
  }, [stopLines, selectedStopCode, linesMap, router]);

  const toggles = useMemo<MapToggle[]>(() => [
    {
      key: 'schedule',
      icon: 'time-outline',
      label: 'Timetable',
      active: showSchedule,
      onPress: () => { const n = !showSchedule; setShowSchedule(n); setToggle('schedule', n); },
    },
    {
      key: 'metro',
      icon: 'train-outline',
      label: 'Metro lines',
      active: showMetro,
      onPress: () => { const n = !showMetro; setShowMetro(n); setToggle('metro', n); },
    },
    {
      key: 'stamps',
      icon: 'pin-outline',
      label: 'Map stamps',
      active: showStamps,
      onPress: () => { const n = !showStamps; setShowStamps(n); setToggle('stamps', n); },
    },
  ], [showSchedule, showMetro, showStamps]);

  /* ── Header ────────────────────────────────────────────────── */

  const activeRouteLabel = useMemo(() => {
    const r = allRoutes?.find((x) => x.RouteCode === activeRouteCode);
    return r ? (r.RouteDescrEng || r.RouteDescr) : '';
  }, [allRoutes, activeRouteCode]);
  const hasMultipleRoutes = (allRoutes?.length ?? 0) > 1;

  const toggleRouteMenu = useCallback(() => setShowRouteMenu((v) => !v), []);
  const toggleFav = useCallback(() => {
    setFav((prev) => {
      if (prev) { removeFavorite(lineCode); return false; }
      addFavorite({ lineCode, lineId: lineId ?? '', lineDescr: lineDescr ?? '', lineDescrEng: lineDescr ?? '' });
      return true;
    });
  }, [lineCode, lineId, lineDescr]);

  // A fresh options object makes expo-router call setOptions and re-render the
  // native header. Rebuilt per frame (which is what the inline object did) that
  // is a full native header pass 60 times a second.
  const headerOptions = useMemo(() => ({
    headerStyle: { backgroundColor: colors.bg },
    /* The screen's *content* has to be transparent or the shared map — which
       lives behind the navigator — is hidden by the navigator's own background
       before this screen's root view even gets a say. The root view below is what
       keeps the screen opaque until the push animation has finished. */
    contentStyle: MAP_SCREEN_CONTENT_STYLE,
    headerTitle: () => (
      // `disabled` is deliberately not used: our Pressable dims a disabled
      // target, and a single-direction line's header is not "unavailable".
      <Pressable
        style={s.headerTitleWrap}
        onPress={hasMultipleRoutes ? toggleRouteMenu : undefined}
        pressScale={hasMultipleRoutes ? 0.97 : 1}
        haptic={hasMultipleRoutes}
        accessibilityRole={hasMultipleRoutes ? 'button' : 'header'}
        accessibilityState={hasMultipleRoutes ? { expanded: showRouteMenu } : undefined}
        accessibilityLabel={hasMultipleRoutes
          ? `${spokenLine(lineId)}, ${activeRouteLabel}. Change direction`
          : `${spokenLine(lineId)}, ${activeRouteLabel}`}
      >
        <View style={s.headerTitleRow}>
          <Text style={s.headerLineId}>{lineBadge(lineId)}</Text>
          {hasMultipleRoutes && (
            <Ionicons name={showRouteMenu ? 'chevron-up' : 'chevron-down'}
              size={16} color={colors.textMuted} style={s.headerChevron} />
          )}
        </View>
        {activeRouteLabel ? <Text style={s.headerRouteDescr} numberOfLines={1}>{activeRouteLabel}</Text> : null}
      </Pressable>
    ),
    headerRight: () => (
      <Pressable
        onPress={toggleFav}
        style={s.headerFavBtn}
        accessibilityRole="button"
        accessibilityLabel={fav ? 'Remove this line from favourites' : 'Add this line to favourites'}
        accessibilityState={{ selected: fav }}
      >
        <Ionicons name={fav ? 'heart' : 'heart-outline'} size={24} color={fav ? '#B91C1C' : colors.textMuted} />
      </Pressable>
    ),
  }), [hasMultipleRoutes, showRouteMenu, activeRouteLabel, lineId, fav, toggleRouteMenu, toggleFav]);

  /* ── Status ────────────────────────────────────────────────── */

  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const errorMessage = useMemo(() => {
    if (routesError) return describeApiError(routesError, 'Loading directions');
    if (stopsError) return describeApiError(stopsError, 'Loading stops');
    if (shapeError) return describeApiError(shapeError, 'Loading the route shape');
    if (busError) return describeApiError(busError, 'Live bus positions');
    return null;
  }, [routesError, stopsError, shapeError, busError]);
  const visibleError = errorMessage && errorMessage !== dismissedError ? errorMessage : null;

  const retryAll = useCallback(() => {
    setDismissedError(null);
    setRetryNonce((n) => n + 1);
    refetchRoutes();
    refetchStops();
    refetchBuses();
  }, [refetchRoutes, refetchStops, refetchBuses]);

  const dismissError = useCallback(() => setDismissedError(errorMessage), [errorMessage]);

  // Stops, polyline and buses all arrive well after the route list, and the
  // old spinner disappeared as soon as the list did — leaving an empty dark
  // map with no feedback through the slowest part of the load.
  const loadingLabel = useMemo(() => {
    if (!allRoutes) return 'Loading directions…';
    if (!stops) return 'Loading stops…';
    if (shapeLoading) return 'Drawing the route…';
    if (!buses && focused && isOnline) return 'Locating buses…';
    // Last, because it is the shortest wait and everything above is a better
    // description of it. It only surfaces when the whole load came from cache
    // and the map is the only thing left — without it that case is a bare black
    // screen for the tail of the transition.
    if (!revealed) return 'Opening the map…';
    return null;
  }, [allRoutes, stops, shapeLoading, buses, focused, isOnline, revealed]);

  return (
    /* Opaque until the shared map is revealed through this screen, transparent
       after. Both halves matter. Opaque is what makes the push animation look
       exactly as it did — a dark panel sliding in over Home, with MapStatus on it
       — and it is also what hides the camera being handed over. Transparent is
       the reveal: the map is already drawn and already loaded, so there is
       nothing to wait for and no `loadingBackgroundColor` to see. */
    <View
      style={[ms.container, revealed && ms.containerClear]}
      /* `box-none` while the map shows through: this container has no visual of
          its own once transparent, but ReactViewGroup.onTouchEvent returns true
          for `auto` — "the root view always assumes any view that was tapped
          wants the touch" — so it consumed every gesture its controls did not
          take, and nothing ever reached the map hosted behind the navigator.
          `box-none` keeps the children (controls, sheets, status) receiving
          touches while the container itself declines them, letting Android fall
          through to the host. */
      pointerEvents={revealed ? 'box-none' : 'auto'}
    >
      <Stack.Screen options={headerOptions} />

      {/* The hole the map shows through, exactly where this screen's own
          `<MapView>` used to be laid out. It reports its rectangle to the host;
          it draws nothing itself. */}
      <MapSurfaceSlot style={ms.mapSlot} onFrame={onSlotFrame} />

      {/* Route direction dropdown */}
      {showRouteMenu && allRoutes && allRoutes.length > 1 && (
        <View style={s.routeMenu}>
          {allRoutes.map((r) => (
            <Pressable key={r.RouteCode}
              style={[s.routeMenuItem, activeRouteCode === r.RouteCode && s.routeMenuItemActive]}
              onPress={() => selectRoute(r.RouteCode)}
              accessibilityRole="radio"
              accessibilityState={{ selected: activeRouteCode === r.RouteCode }}
              accessibilityLabel={r.RouteDescrEng || r.RouteDescr}>
              <Text style={[s.routeMenuText, activeRouteCode === r.RouteCode && s.routeMenuTextActive]} numberOfLines={2}>
                {r.RouteDescrEng || r.RouteDescr}
              </Text>
              {activeRouteCode === r.RouteCode && <Ionicons name="checkmark" size={16} color={colors.primaryLight} />}
            </Pressable>
          ))}
        </View>
      )}

      <MapControls
        toggles={toggles}
        accentColor={primaryColor}
        onRecenter={recenter}
        bottomOffset={sheetInset}
      >
        <RefreshTimer
          dataUpdatedAt={busUpdatedAt}
          intervalMs={BUS_POLL_MS}
          fetching={busFetching}
          staleLabel={staleLabel}
        />
      </MapControls>

      {selectedStop && (
        <StopSheet
          stop={selectedStop}
          accentColor={primaryColor}
          onClose={closeStop}
          walkMin={walk.walkMin}
          saved={stopSaved}
          onToggleSaved={toggleStopSaved}
          arrivals={arrivals}
          arrivalsLoading={arrivalsLoading}
          onPressArrival={onPressArrival}
          nextDeparture={schedule.nextDeparture && schedule.nextIsTomorrow
            ? `${schedule.nextDeparture} tomorrow` : schedule.nextDeparture}
          lines={stopLines}
          linesLoading={loadingStopLines}
          onPressLine={openLine}
          linesExpanded={showAllLines}
          onToggleLines={toggleAllLines}
          alert={alertTarget}
        />
      )}

      {tracked && (
        <TrackSheet
          vehicle={tracked.vehicle}
          lineId={lineId || null}
          accentColor={primaryColor}
          state={track.state}
          online={isOnline}
          stops={parsedStops}
          next={track.next}
          etas={track.etas}
          target={track.target}
          targetPassed={track.targetPassed}
          ageSec={track.ageSec}
          oldAfterSec={OLD_FIX_SEC}
          following={following}
          onFollow={() => setFollowing(true)}
          onPickStop={onPickTarget}
          alert={trackAlert}
          onClose={stopTracking}
        />
      )}

      {/* Schedule overlay */}
      {showSchedule && (
        <View style={s.scheduleCard}>
          <View style={ms.arrivalHeader}>
            <Text style={[ms.arrivalName, { fontSize: font.size.micro }]} accessibilityRole="header">Schedule</Text>
            <Pressable
              onPress={() => setShowSchedule(false)}
              accessibilityRole="button"
              accessibilityLabel="Close the timetable">
              <Ionicons name="close" size={16} color={colors.textMuted} />
            </Pressable>
          </View>
          {loadingSchedule ? (
            <ActivityIndicator size="small" color={colors.primaryLight} style={{ marginTop: 4 }} />
          ) : schedule.times.length > 0 ? (
            <ScheduleGrid
              times={schedule.times}
              nextDeparture={schedule.nextIsTomorrow ? null : schedule.nextDeparture}
              accentColor={primaryColor}
            />
          ) : (
            <Text style={ms.arrivalEmpty}>No schedule available</Text>
          )}
        </View>
      )}

      <MapStatus
        blocking={!allRoutes && !routesError}
        loadingLabel={loadingLabel}
        hint={stopsHidden && stopsWithBearings.length > 0 ? 'Zoom in to see stops' : null}
        error={visibleError}
        onRetry={retryAll}
        onDismissError={dismissError}
      />

      <StampModal
        visible={!!stampModal}
        name={stampName} emoji={stampEmoji}
        accentColor={primaryColor}
        onChangeName={setStampName} onChangeEmoji={setStampEmoji}
        onCancel={() => setStampModal(null)}
        onSave={() => {
          if (!stampModal || !stampName.trim()) return;
          setStamps(addStamp({ name: stampName.trim(), emoji: stampEmoji, lat: stampModal.lat, lng: stampModal.lng }));
          setStampModal(null);
        }}
      />

      {/* Hidden SVG renderers for bus marker image capture */}
      <BusMarkerRenderer color={primaryColor} svgRef={busSvgRef} />
      <BusMarkerRenderer color={primaryColor} tracked svgRef={trackedSvgRef} />

      {/* Same idea for the stop markers, and a sibling of the map for the same
          reason: a hidden view inside <MapView> is dropped by addFeature, never
          drawn, and an SVG that is never drawn never resolves toDataURL. */}
      <StopMarkerCaptureHost color={primaryColor} />
    </View>
  );
}
