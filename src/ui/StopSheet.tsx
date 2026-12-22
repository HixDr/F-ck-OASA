/**
 * StopSheet — the one stop card.
 *
 * Live Map and Nearby Map each grew their own copy of "tap a stop, see what is
 * coming". They drifted: Live gained arrival alerts, an all-lines expander and
 * a next-departure row; Nearby never did, purely because it was written second.
 * This is the union of the two, so a capability added here shows up on both.
 */

import React, { useMemo } from 'react';
import { lineBadge, spokenLine } from '../utils/lineLabels';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { colors, font, fontScaleCap, onAccent, radius, spacing } from '../theme';
import BottomSheet, { sheetHeight } from './BottomSheet';
import Pressable from './Pressable';
import { useArrivalAlert } from './useArrivalAlert';

/**
 * Fractions of the available height the sheet settles on.
 *
 * Exported because the map's own controls have to know how much of the bottom
 * of the screen the sheet claims — see `useStopSheetInset`.
 */
export const STOP_SHEET_SNAPS = [0.3, 0.7];

/** Height the collapsed sheet occupies, or 0 when closed. */
export function useStopSheetInset(open: boolean): number {
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  if (!open) return 0;
  return sheetHeight(STOP_SHEET_SNAPS[0], height, insets);
}

/**
 * A line calling at the stop.
 *
 * Structurally `mapUtils.LineGroup`, restated rather than imported: `src/ui`
 * is shared chrome and should not depend on a feature module.
 */
export interface StopSheetLine {
  lineCode: string;
  /** null when the catalogue cannot name the line. */
  lineId: string | null;
  lineDescrEng: string;
  /** Minutes to the next bus on this line, null when nothing is reported. */
  nextMin: number | null;
  /** Urgency color for `nextMin`. */
  color: string;
}

export interface StopSheetStop {
  code: string;
  name: string;
  lat: number;
  lng: number;
}

/** One bus on its way to the stop. */
export interface StopSheetArrival {
  min: number;
  color: string;
  vehicle: string;
  routeCode: string;
}

interface Props {
  stop: StopSheetStop;
  /** The user's accent color. */
  accentColor: string;
  onClose: () => void;

  /** Walking minutes from the user, null while unknown or unavailable. */
  walkMin: number | null;

  saved: boolean;
  onToggleSaved: () => void;

  /**
   * Arrivals for the single line the screen is tracking, already sorted and
   * colored. Omit on screens that are not scoped to one line.
   */
  arrivals?: StopSheetArrival[] | null;
  arrivalsLoading?: boolean;
  /** Follow that bus. */
  onPressArrival?: (arrival: StopSheetArrival) => void;

  /** Next scheduled departure, "HH:MM". Needs a timetable for one known line. */
  nextDeparture?: string | null;

  lines: StopSheetLine[] | null;
  linesLoading?: boolean;
  onPressLine: (line: StopSheetLine) => void;
  /**
   * Present ⇒ the line list hides behind an "All lines" toggle and the caller
   * owns the open/closed state (Live defers fetching the routes until then).
   * Absent ⇒ the list is always shown.
   */
  linesExpanded?: boolean;
  onToggleLines?: () => void;

  /**
   * What an arrival alert at this stop would watch. `lineId` is spoken in the
   * notification ("🚌 550 arriving!"). Omit to hide the bell.
   */
  alert?: { lineId: string | null; routeCodes: string[] } | null;
}

export default function StopSheet({
  stop,
  accentColor,
  onClose,
  walkMin,
  saved,
  onToggleSaved,
  arrivals,
  arrivalsLoading = false,
  onPressArrival,
  nextDeparture,
  lines,
  linesLoading = false,
  onPressLine,
  linesExpanded,
  onToggleLines,
  alert,
}: Props) {
  const onAccentColor = onAccent(accentColor);
  const insets = useSafeAreaInsets();

  /* ── Arrival alert ─────────────────────────────────────────── */

  const bell = useArrivalAlert(
    alert ? { ...alert, stopCode: stop.code, stopName: stop.name } : null,
    accentColor,
  );

  /* ── Lines ─────────────────────────────────────────────────── */

  const collapsible = typeof onToggleLines === 'function';
  const showLines = !collapsible || linesExpanded === true;

  const linesBody = useMemo(() => {
    if (!showLines) return null;
    if (linesLoading) {
      return <ActivityIndicator size="small" color={colors.primaryLight} style={s.spinner} />;
    }
    if (!lines || lines.length === 0) {
      return <Text style={s.empty}>No lines found</Text>;
    }
    return lines.map((line) => (
      <Pressable
        key={line.lineCode}
        style={s.lineRow}
        onPress={() => onPressLine(line)}
        accessibilityRole="button"
        accessibilityLabel={
          `${spokenLine(line.lineId)}, ${line.lineDescrEng}, `
          + (line.nextMin == null
            ? 'no arrival information'
            : line.nextMin <= 0
              ? 'arriving now'
              : `${line.nextMin} minute${line.nextMin === 1 ? '' : 's'}`)
        }
        accessibilityHint="Opens the live map for this line"
      >
        <View style={[s.lineBadge, { backgroundColor: accentColor }]}>
          <Text style={[s.lineBadgeText, { color: onAccentColor }]} maxFontSizeMultiplier={fontScaleCap.badge}>{lineBadge(line.lineId)}</Text>
        </View>
        <Text style={s.lineDescr} numberOfLines={1}>{line.lineDescrEng}</Text>
        {line.nextMin != null ? (
          <View style={[s.lineEta, { backgroundColor: line.color }]}>
            {/* "5′" is announced as "5 feet"; the prime was already removed
                from the favourites card for the same reason. */}
            <Text style={[s.lineEtaText, { color: onAccent(line.color) }]}>
              {line.nextMin} min
            </Text>
          </View>
        ) : (
          <Text style={s.lineNone}>—</Text>
        )}
        <Ionicons name="chevron-forward" size={14} color={colors.textMuted} style={s.chevron} />
      </Pressable>
    ));
  }, [showLines, linesLoading, lines, onPressLine, accentColor, onAccentColor]);

  /* ── Render ────────────────────────────────────────────────── */

  return (
    <BottomSheet
      snapPoints={STOP_SHEET_SNAPS}
      initialSnap={0}
      onDismiss={onClose}
      style={s.sheet}
    >
      <View style={s.header}>
        <Text style={s.name} numberOfLines={2} accessibilityRole="header">{stop.name}</Text>
        <View style={s.headerBtns}>
          <Pressable
            onPress={onToggleSaved}
            accessibilityRole="button"
            accessibilityLabel={saved ? 'Remove this stop from saved stops' : 'Save this stop'}
            accessibilityState={{ selected: saved }}
          >
            <Ionicons
              name={saved ? 'bookmark' : 'bookmark-outline'}
              size={18}
              color={saved ? accentColor : colors.textMuted}
            />
          </Pressable>
          {alert && (
            <Pressable
              onPress={bell.toggle}
              disabled={!bell.enabled}
              accessibilityRole="button"
              accessibilityLabel={bell.armed ? 'Cancel the arrival alert for this stop' : 'Set an arrival alert for this stop'}
              accessibilityState={{ selected: bell.armed, disabled: !bell.enabled }}
            >
              <Ionicons
                name={bell.armed ? 'notifications' : 'notifications-outline'}
                size={18}
                color={bell.armed ? colors.warning : colors.textMuted}
              />
            </Pressable>
          )}
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Close stop details"
          >
            <Ionicons name="close" size={20} color={colors.textMuted} />
          </Pressable>
        </View>
      </View>

      {walkMin !== null && (
        <View style={s.walkRow}>
          <Ionicons name="walk" size={14} color={WALK_BLUE} />
          <Text style={s.walkText}>{walkMin} min walk</Text>
        </View>
      )}

      {bell.picker}

      {/* One scroller for the whole body: the sheet's own height is the thing
          the user resizes, so nested independently-scrolling regions inside it
          just create two ways to be lost. */}
      <ScrollView
        style={s.body}
        contentContainerStyle={[s.bodyContent, { paddingBottom: spacing.lg + insets.bottom }]}
        showsVerticalScrollIndicator={false}
      >
        {arrivals !== undefined && (
          arrivalsLoading ? (
            <ActivityIndicator size="small" color={colors.primaryLight} style={s.spinner} />
          ) : arrivals && arrivals.length > 0 ? (
            <View style={s.arrivalRow}>
              {arrivals.map((a, i) => (
                <Pressable
                  key={i}
                  style={[s.arrivalBadge, { backgroundColor: a.color }]}
                  onPress={() => onPressArrival?.(a)}
                  hitSlop={ARRIVAL_HIT_SLOP}
                  accessibilityRole="button"
                  accessibilityLabel={`Bus in ${a.min} minute${a.min === 1 ? '' : 's'}`}
                  accessibilityHint="Follows this bus on the map"
                >
                  <Ionicons name="locate" size={12} color={onAccent(a.color)} />
                  <Text style={[s.arrivalMin, { color: onAccent(a.color) }]} maxFontSizeMultiplier={fontScaleCap.figure}>{a.min} min</Text>
                </Pressable>
              ))}
              <Text style={s.trackHint}>Tap a time to follow that bus</Text>
            </View>
          ) : (
            <Text style={s.empty}>No arrivals right now</Text>
          )
        )}

        {nextDeparture ? (
          <View style={s.nextDepRow}>
            <Ionicons name="time-outline" size={12} color={colors.textMuted} />
            <Text style={s.nextDepLabel}>Next: {nextDeparture}</Text>
          </View>
        ) : null}

        {collapsible && (
          <Pressable
            style={s.allLinesBtn}
            onPress={onToggleLines}
            accessibilityRole="button"
            accessibilityLabel={showLines ? 'Hide the other lines at this stop' : 'Show all lines at this stop'}
            accessibilityState={{ expanded: showLines }}
          >
            <Ionicons name={showLines ? 'chevron-up' : 'bus-outline'} size={14} color={accentColor} />
            <Text style={[s.allLinesText, { color: accentColor }]}>
              {showLines ? 'Hide lines' : 'All lines'}
            </Text>
          </Pressable>
        )}

        {linesBody}
      </ScrollView>
    </BottomSheet>
  );
}

/** Google's walking-directions blue — matches the dashed route drawn on the map. */
const WALK_BLUE = '#4285F4';

/** The badges are ~22dp tall; this brings the target up to a fingertip. */
const ARRIVAL_HIT_SLOP = { top: 11, bottom: 11, left: 4, right: 4 };

const NUM = font.num;

const s = StyleSheet.create({
  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  name: { flex: 1, color: colors.text, fontSize: font.size.title, fontWeight: '700' },
  headerBtns: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  walkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    marginTop: spacing.xs,
  },
  walkText: { color: WALK_BLUE, fontSize: font.size.label, fontWeight: '600', ...NUM },
  body: { flex: 1, marginTop: spacing.sm },
  bodyContent: { paddingHorizontal: spacing.md },
  spinner: { marginTop: spacing.sm, alignSelf: 'flex-start' },
  empty: { color: colors.textMuted, fontSize: font.size.label, marginTop: spacing.xs },
  arrivalRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm },
  trackHint: { color: colors.textMuted, fontSize: font.size.micro },
  arrivalBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
    borderRadius: radius.sm,
  },
  arrivalMin: { fontSize: font.size.label, fontWeight: '700', ...NUM },
  nextDepRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginTop: spacing.sm,
  },
  nextDepLabel: { color: colors.textMuted, fontSize: font.size.micro, fontWeight: '600', ...NUM },
  allLinesBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    marginTop: spacing.sm,
    paddingVertical: spacing.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  allLinesText: { fontSize: font.size.label, fontWeight: '600' },
  lineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  lineBadge: {
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
    marginRight: spacing.sm,
    minWidth: 44,
    alignItems: 'center',
  },
  lineBadgeText: { fontSize: font.size.label, fontWeight: '700' },
  lineDescr: { flex: 1, color: colors.textMuted, fontSize: font.size.label, marginRight: spacing.sm },
  lineEta: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
    borderRadius: radius.sm,
  },
  lineEtaText: { fontSize: font.size.micro, fontWeight: '700', ...NUM },
  lineNone: { color: colors.textMuted, fontSize: font.size.label, fontWeight: '600' },
  chevron: { marginLeft: spacing.xs },
});
