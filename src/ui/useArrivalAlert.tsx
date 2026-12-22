/**
 * Arming an arrival alert from a bottom sheet.
 *
 * The stop sheet and the bus tracker offer the same bell: a threshold picker, an
 * in-flight state, a failure reason that stays on screen, and a notice when the
 * one app-wide alert moved. One copy, because the two map cards each had their
 * own once and drifted apart.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Alert } from 'react-native';
import AlertPickerModal from '../components/AlertPickerModal';
import {
  startAlertWatch, stopAlertWatch, subscribeAlertConfig, type AlertConfig,
} from '../services/notifications';
import { lineBadge } from '../utils/lineLabels';

/** What the bell would watch. */
export type AlertTarget = Pick<
  AlertConfig, 'stopCode' | 'stopName' | 'lineId' | 'routeCodes' | 'track'
>;

export interface ArrivalAlert {
  /** The armed alert is this one. */
  armed: boolean;
  /** Tapping the bell can do something. */
  enabled: boolean;
  /** The bell: stops the alert when armed, else opens the picker. */
  toggle: () => void;
  /** Render anywhere in the sheet. */
  picker: React.ReactElement | null;
}

export function useArrivalAlert(target: AlertTarget | null, accentColor: string): ArrivalAlert {
  const [current, setCurrent] = useState<AlertConfig | null>(null);
  useEffect(() => subscribeAlertConfig(setCurrent), []);

  const [open, setOpen] = useState(false);
  const [threshold, setThreshold] = useState('5');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // The sheet is reused rather than remounted when its subject changes, so a
  // half-finished dialog would otherwise carry over onto the new one.
  const vehicle = target?.track?.vehicle;
  useEffect(() => {
    setOpen(false);
    setError(null);
  }, [target?.stopCode, vehicle]);

  const armed = !!target && current?.stopCode === target.stopCode
    && (!vehicle || current.track?.vehicle === vehicle);
  // An alert scoped to no routes can never match anything, and the routes for
  // a stop may still be in flight.
  const enabled = armed || (!!target && target.routeCodes.length > 0);

  const toggle = useCallback(() => {
    if (armed) {
      stopAlertWatch();
      setOpen(false);
      return;
    }
    setOpen((v) => !v);
  }, [armed]);

  const confirm = useCallback(async () => {
    const min = Number.parseInt(threshold, 10);
    if (!target || !Number.isFinite(min) || min <= 0) return;
    setBusy(true);
    setError(null);
    const res = await startAlertWatch({ ...target, thresholdMin: min, color: accentColor });
    setBusy(false);
    if (!res.ok) {
      // Keep the dialog open with the reason. Firing and forgetting made a
      // notifications denial look exactly like success.
      setError(res.message);
      return;
    }
    setOpen(false);
    // Only one alert can be armed at a time; arming this one cancelled the
    // other, and saying nothing about it is silent data loss.
    if (res.replaced) {
      Alert.alert(
        'Alert moved',
        `Your alert for ${lineBadge(res.replaced.lineId)} at ${res.replaced.stopName} was cancelled.`,
      );
    }
  }, [target, threshold, accentColor]);

  const cancel = useCallback(() => { setOpen(false); setError(null); }, []);

  const picker = target ? (
    <AlertPickerModal
      visible={open}
      subtitle={`${vehicle ? 'This ' : ''}${lineBadge(target.lineId)} at ${target.stopName}`}
      threshold={threshold}
      onChangeThreshold={setThreshold}
      accentColor={accentColor}
      errorMessage={error}
      busy={busy}
      onCancel={cancel}
      onConfirm={confirm}
    />
  ) : null;

  return { armed, enabled, toggle, picker };
}
