/**
 * The habit's current state, described once for every caller.
 *
 * Both ingest and the dashboard need the same three things — progress, a
 * sentence describing it, and the streak — so they compute it here rather than
 * drifting apart. A quota reads in sessions and days left instead of a
 * shortfall, which is the only branch in the whole shape.
 */

import {
  buildProgressMessage,
  buildQuotaMessage,
  computeProgress,
  computeQuotaPace,
  isCurrentPeriod,
} from '@nfc-tags/core';
import type { LocalDate, Progress, QuotaPace } from '@nfc-tags/core';
import type { Db } from '../db/client.js';
import type { HabitRow, UserRow } from '../db/schema.js';
import { toCoreHabit, toCoreWindow } from './mappers.js';
import { coreHabitOn } from '../services/habitVersions.js';
import { findWindows } from '../services/windows.js';
import { localDayRange, loggedTotal, rangeOf } from '../services/logged.js';
import { computeStreak } from '../services/streak.js';

export interface HabitState {
  progress: Progress;
  message: string;
  streakDays: number;
  quota: QuotaPace | null;
  windows: ReturnType<typeof toCoreWindow>[];
}

export function describeHabit(
  db: Db,
  user: UserRow,
  habit: HabitRow,
  localDate: LocalDate,
  now: number,
  options: { overLimit?: boolean } = {},
): HabitState {
  const coreHabit = coreHabitOn(db, habit, localDate);
  const rows = findWindows(db, habit, localDate);
  const windows = rows.map(toCoreWindow);

  const progress = computeProgress({
    habit: coreHabit,
    windows,
    now,
    // What was recorded, not what the plan could absorb. Every caller of this
    // function gets it, so the dashboard, a tap's reply and the calendar can
    // never disagree about what "done" means.
    loggedTotal: loggedTotal(
      db,
      user,
      habit,
      localDate,
      rangeOf(rows, localDayRange(user, localDate)),
    ),
  });

  const window = windows.find((candidate) => isCurrentPeriod(coreHabit, candidate, localDate));
  const quota =
    coreHabit.schedule.kind === 'quota' && window
      ? computeQuotaPace({ habit: coreHabit, window, today: localDate })
      : null;

  const message =
    quota && coreHabit.schedule.kind === 'quota'
      ? buildQuotaMessage({ pace: quota, period: coreHabit.schedule.period })
      : buildProgressMessage({ progress, overLimit: options.overLimit ?? false });

  return {
    progress,
    message,
    streakDays: computeStreak(db, habit, localDate),
    quota,
    windows,
  };
}
