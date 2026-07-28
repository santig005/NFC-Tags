import type { Habit, HabitWindow, LocalDate, WindowPlan } from '../types.js';

export const TZ_NO_DST = 'America/Bogota';
export const TZ_WITH_DST = 'America/New_York';

export const hydration: Habit = {
  id: 'habit-hydration',
  key: 'hydration',
  type: 'count',
  unit: 'ml',
  target_value: 2500,
  step_value: 500,
  schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: true },
  dedupe_seconds: 90,
};

export const windDown: Habit = {
  id: 'habit-wind-down',
  key: 'wind-down',
  type: 'deadline',
  schedule: { kind: 'deadline', opens_at: '20:00', due_at: '21:30' },
};

export const medication: Habit = {
  id: 'habit-medication',
  key: 'medication',
  type: 'fixed_times',
  unit: 'dose',
  step_value: 1,
  schedule: { kind: 'fixed_times', times: ['08:00', '20:00'], grace_minutes: 60 },
};

export const caffeine: Habit = {
  id: 'habit-caffeine',
  key: 'caffeine',
  type: 'limit',
  unit: 'cups',
  step_value: 1,
  schedule: { kind: 'limit', max_value: 2, window: 'day' },
};

export const bedsheets: Habit = {
  id: 'habit-bedsheets',
  key: 'bedsheets',
  type: 'periodic',
  step_value: 1,
  schedule: { kind: 'periodic', every_days: 7, preferred_time: '10:00' },
};

/** Materialises generated plans into windows with default state. */
export function materialise(
  plans: WindowPlan[],
  habit: Habit,
  localDate: LocalDate,
): HabitWindow[] {
  return plans.map((plan) => ({
    ...plan,
    id: `${habit.id}-${localDate}-${plan.index}`,
    habit_id: habit.id,
    local_date: localDate,
    filled_value: 0,
    status: 'pending',
    satisfied_at: null,
    reminders_sent: 0,
  }));
}
