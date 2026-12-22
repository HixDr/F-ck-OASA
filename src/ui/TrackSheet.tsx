/**
 * TrackSheet — one bus, followed.
 *
 * Answers the two questions a rider has about a particular bus, with one control:
 * tap a stop and it counts down to it. Waiting there, that is "when is it here";
 * sitting on it, that is "when do I get off". The bell does the watching.
 */

import React, { memo, useCallback, useMemo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { arrival, colors, font, fontScaleCap, HIT_SIZE, onAccent, radius, spacing } from '../theme';
import { lineBadge, spokenLine } from '../utils/lineLabels';
import BottomSheet from './BottomSheet';
import Pressable from './Pressable';
import { STOP_SHEET_SNAPS } from './StopSheet';
import { useArrivalAlert, type AlertTarget } from './useArrivalAlert';

interface Eta { min: number; measured: boolean }

interface Props {
  /** The feed's number for the bus, painted on it. */
  vehicle: string;
  lineId: string | null;
  accentColor: string;
  state: 'locating' | 'running' | 'waiting' | 'gone';
  online: boolean;
  /** Every stop of the route, in travel order. */
  stops: ReadonlyArray<{ code: string; name: string }>;
  /** Index of the next stop, null until the bus has been placed. */
  next: number | null;
  etas: ReadonlyArray<Eta | null>;
  target: { code: string; name: string; index: number; eta: Eta | null; stopsLeft: number } | null;
  targetPassed: boolean;
  /** Age of the bus's position. */
  ageSec: number | null;
  /** Past this many seconds the position is worth a warning. */
  oldAfterSec: number;
  following: boolean;
  onFollow: () => void;
  onPickStop: (code: string | null) => void;
  /** What the bell would watch, null until a stop ahead is picked. */
  alert: AlertTarget | null;
  onClose: () => void;
}

/** "~" marks a time read off the line between two measured stops. */
function etaText(eta: Eta): string {
  if (eta.min <= 0) return 'now';
  return `${eta.measured ? '' : '~'}${eta.min} min`;
}

function spokenEta(eta: Eta | null): string {
  if (!eta) return 'no time known';
  if (eta.min <= 0) return 'arriving now';
  return `${eta.measured ? '' : 'about '}${eta.min} minute${eta.min === 1 ? '' : 's'}`;
}

function ageText(sec: number): string {
  return sec < 90 ? `${sec} s ago` : `${Math.round(sec / 60)} min ago`;
}

/* ── One stop ahead ──────────────────────────────────────────── */

interface RowProps {
  code: string;
  name: string;
  etaMin: number | null;
  etaMeasured: boolean;
  isNext: boolean;
  isTarget: boolean;
  accentColor: string;
  onPress: (code: string) => void;
}

const StopRow = memo(function StopRow({
  code, name, etaMin, etaMeasured, isNext, isTarget, accentColor, onPress,
}: RowProps) {
  const eta = etaMin == null ? null : { min: etaMin, measured: etaMeasured };
  return (
    <Pressable
      style={s.row}
      onPress={() => onPress(code)}
      accessibilityRole="radio"
      accessibilityState={{ selected: isTarget }}
      accessibilityLabel={`${name}, ${spokenEta(eta)}${isNext ? ', next stop' : ''}`}
      accessibilityHint={isTarget ? 'Stops counting down to this stop' : 'Counts down to this stop'}
    >
      <View style={s.rail}>
        <View style={s.railLine} />
        <View
          style={[
            s.railDot,
            isNext && { borderColor: accentColor },
            isTarget && { borderColor: accentColor, backgroundColor: accentColor },
          ]}
        />
      </View>
      <Text style={[s.rowName, (isNext || isTarget) && s.rowNameStrong]} numberOfLines={1}>{name}</Text>
      <Text style={[s.rowEta, isTarget && s.rowNameStrong]}>{eta ? etaText(eta) : '—'}</Text>
    </Pressable>
  );
});

/* ── The sheet ───────────────────────────────────────────────── */

export default function TrackSheet({
  vehicle, lineId, accentColor, state, online, stops, next, etas, target, targetPassed,
  ageSec, oldAfterSec, following, onFollow, onPickStop, alert, onClose,
}: Props) {
  const insets = useSafeAreaInsets();
  const bell = useArrivalAlert(alert, accentColor);
  const targetCode = target?.code ?? null;

  const pick = useCallback(
    (code: string) => onPickStop(code === targetCode ? null : code),
    [onPickStop, targetCode],
  );

  const ahead = useMemo(
    () => (next == null ? [] : stops.map((stop, index) => ({ stop, index })).slice(next)),
    [stops, next],
  );

  /** The stop the big figure is about. */
  const focus = target && !targetPassed
    ? { name: target.name, eta: target.eta }
    : next != null && next < stops.length
      ? { name: stops[next].name, eta: etas[next] ?? null }
      : null;

  const note = !online ? 'No connection. Following a bus needs live data.'
    : state === 'gone' ? 'This bus left the map. It probably finished its trip.'
    : state === 'waiting' ? 'No arrival times for this bus yet. It is probably waiting to start.'
    : state === 'locating' ? 'Finding this bus…'
    : targetPassed && target ? `It has passed ${target.name}. Pick another stop.`
    : target ? `${target.stopsLeft} stop${target.stopsLeft === 1 ? '' : 's'} left`
    : 'Next stop. Tap your stop below to count down to it.';

  const old = ageSec != null && ageSec > oldAfterSec;

  return (
    <BottomSheet snapPoints={STOP_SHEET_SNAPS} initialSnap={0} onDismiss={onClose} style={s.sheet}>
      <View style={s.header}>
        <View style={[s.badge, { backgroundColor: accentColor }]}>
          <Text style={[s.badgeText, { color: onAccent(accentColor) }]} maxFontSizeMultiplier={fontScaleCap.badge}>
            {lineBadge(lineId)}
          </Text>
        </View>
        <View style={s.headerText}>
          <Text style={s.vehicle} accessibilityRole="header" accessibilityLabel={`Following ${spokenLine(lineId)}, bus ${vehicle}`}>
            Bus {vehicle}
          </Text>
          {ageSec != null && (
            <Text style={[s.age, old && { color: colors.warning }]}>Seen {ageText(ageSec)}</Text>
          )}
        </View>
        <Pressable
          style={s.iconBtn}
          onPress={onFollow}
          accessibilityRole="button"
          accessibilityLabel="Keep the map on this bus"
          accessibilityState={{ selected: following }}
        >
          <Ionicons name={following ? 'navigate' : 'navigate-outline'} size={20} color={following ? accentColor : colors.textMuted} />
        </Pressable>
        <Pressable
          style={s.iconBtn}
          onPress={bell.toggle}
          disabled={!bell.enabled}
          accessibilityRole="button"
          accessibilityLabel={bell.armed ? 'Cancel the alert for this bus' : 'Alert me before this bus reaches my stop'}
          accessibilityState={{ selected: bell.armed, disabled: !bell.enabled }}
        >
          <Ionicons name={bell.armed ? 'notifications' : 'notifications-outline'} size={20} color={bell.armed ? colors.warning : colors.textMuted} />
        </Pressable>
        <Pressable style={s.iconBtn} onPress={onClose} accessibilityRole="button" accessibilityLabel="Stop following this bus">
          <Ionicons name="close" size={22} color={colors.textMuted} />
        </Pressable>
      </View>

      <View style={s.summary} accessible accessibilityLiveRegion="polite" accessibilityLabel={
        state === 'running' && focus ? `${focus.name}, ${spokenEta(focus.eta)}. ${note}` : note
      }>
        {state === 'running' && focus && (
          <View style={s.focusRow}>
            <Text style={s.focusName} numberOfLines={1}>{focus.name}</Text>
            {focus.eta && (
              <Text style={[s.figure, { color: focus.eta.min <= 2 ? arrival.imminent : focus.eta.min <= 5 ? arrival.soon : arrival.later }]} maxFontSizeMultiplier={fontScaleCap.figure}>
                {etaText(focus.eta)}
              </Text>
            )}
          </View>
        )}
        <Text style={s.note}>{note}</Text>
      </View>

      {bell.picker}

      <ScrollView style={s.body} contentContainerStyle={{ paddingBottom: spacing.lg + insets.bottom }} showsVerticalScrollIndicator={false}>
        {state === 'running' && ahead.map(({ stop, index }) => (
          <StopRow
            // A circular line calls at its terminal twice.
            key={`${stop.code}-${index}`}
            code={stop.code}
            name={stop.name}
            etaMin={etas[index]?.min ?? null}
            etaMeasured={etas[index]?.measured ?? false}
            isNext={index === next}
            isTarget={index === target?.index}
            accentColor={accentColor}
            onPress={pick}
          />
        ))}
      </ScrollView>
    </BottomSheet>
  );
}

const s = StyleSheet.create({
  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  header: { flexDirection: 'row', alignItems: 'center', paddingLeft: spacing.md, paddingRight: spacing.xs },
  badge: {
    borderRadius: radius.sm, paddingHorizontal: spacing.sm, paddingVertical: spacing.xxs,
    minWidth: 44, alignItems: 'center', marginRight: spacing.sm,
  },
  badgeText: { fontSize: font.size.body, fontWeight: '700' },
  headerText: { flex: 1 },
  vehicle: { color: colors.text, fontSize: font.size.body, fontWeight: '700', ...font.num },
  age: { color: colors.textMuted, fontSize: font.size.micro, ...font.num },
  iconBtn: { width: HIT_SIZE, height: HIT_SIZE, alignItems: 'center', justifyContent: 'center' },
  summary: { paddingHorizontal: spacing.md, marginTop: spacing.xs },
  focusRow: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm },
  focusName: { flex: 1, color: colors.text, fontSize: font.size.title, fontWeight: '700' },
  figure: { fontSize: font.size.xxl, fontWeight: '800', ...font.num },
  note: { color: colors.textMuted, fontSize: font.size.label, marginTop: spacing.xxs, ...font.num },
  body: { flex: 1, marginTop: spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: HIT_SIZE, paddingRight: spacing.md },
  rail: { width: 44, alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center' },
  railLine: { position: 'absolute', top: 0, bottom: 0, width: 2, backgroundColor: colors.border },
  railDot: {
    width: 12, height: 12, borderRadius: 6,
    backgroundColor: colors.surface, borderWidth: 2, borderColor: colors.textMuted,
  },
  rowName: { flex: 1, color: colors.textMuted, fontSize: font.size.body, marginRight: spacing.sm },
  rowNameStrong: { color: colors.text, fontWeight: '700' },
  rowEta: { color: colors.textMuted, fontSize: font.size.label, ...font.num },
});
