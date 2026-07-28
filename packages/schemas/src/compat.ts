/**
 * Compile-time proof that the validation layer and the engine agree.
 *
 * These types produce no runtime code. They exist so that changing a schema
 * without changing the engine (or the reverse) fails `tsc` instead of failing
 * at 9pm when a reminder does not fire.
 *
 * The wire format is deliberately *not* asserted against the engine: the API
 * carries timestamps as ISO strings while the engine works in epoch millis.
 */

import type {
  EventSource as CoreEventSource,
  Habit as CoreHabit,
  HabitType as CoreHabitType,
  Schedule as CoreSchedule,
  WindowStatus as CoreWindowStatus,
} from '@nfc-tags/core';
import type { z } from 'zod';
import type { eventSourceSchema, habitTypeSchema, windowStatusSchema } from './habit.js';
import type { HabitDefinition, Schedule } from './habit.js';

type Assert<T extends true> = T;

/** Non-distributing, so unions are compared as wholes. */
type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

type Extends<A, B> = A extends B ? true : false;

export type _HabitTypesMatch = Assert<Exactly<z.infer<typeof habitTypeSchema>, CoreHabitType>>;
export type _EventSourcesMatch = Assert<Exactly<z.infer<typeof eventSourceSchema>, CoreEventSource>>;
export type _WindowStatusesMatch = Assert<
  Exactly<z.infer<typeof windowStatusSchema>, CoreWindowStatus>
>;

/** Every validated schedule must be one the engine knows how to generate. */
export type _SchedulesMatch = Assert<Exactly<Schedule, CoreSchedule>>;

/** A validated habit definition must be usable by the engine once given an id. */
export type _HabitDefinitionIsUsable = Assert<Extends<HabitDefinition, Omit<CoreHabit, 'id'>>>;
