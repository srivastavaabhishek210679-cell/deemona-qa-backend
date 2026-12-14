import { z } from 'zod';

export type ScheduleKind = 'daily' | 'hourly';

export interface ScheduleSpec {
  kind: ScheduleKind;
  /** "HH:MM" on a 24-hour clock, in the schedule's time zone. For daily schedules. */
  timeOfDay?: string | null;
  /** 0 (Sunday) to 6 (Saturday). Empty means every day. */
  weekdays: number[];
  /** For hourly schedules: run every this many hours. */
  everyHours?: number | null;
  /** An IANA name such as Asia/Kolkata. */
  timezone: string;
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const scheduleInput = z
  .object({
    name: z.string().trim().min(1).max(60),
    kind: z.enum(['daily', 'hourly']),
    timeOfDay: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 02:30.').optional(),
    weekdays: z.array(z.number().int().min(0).max(6)).max(7).default([]),
    everyHours: z.number().int().min(1).max(24).optional(),
    timezone: z.string().min(1).max(64).refine(isValidTimezone, 'Unknown time zone.'),
    parallel: z.number().int().min(1).max(8).default(1),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'daily' && !v.timeOfDay) ctx.addIssue({ code: 'custom', path: ['timeOfDay'], message: 'Choose a time of day.' });
    if (v.kind === 'hourly' && !v.everyHours) ctx.addIssue({ code: 'custom', path: ['everyHours'], message: 'Choose how many hours apart.' });
  });

/** The clock time in a zone, as numbers. */
function localParts(ms: number, tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const g = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return { y: g('year'), m: g('month'), d: g('day'), h: g('hour'), mi: g('minute'), s: g('second') };
}

/** How far the zone is ahead of UTC at this moment, in minutes. */
function offsetMinutes(utcMs: number, tz: string): number {
  const p = localParts(utcMs, tz);
  return (Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(utcMs / 1000) * 1000) / 60000;
}

/** The moment a wall-clock time happens in a zone. */
function zonedToUtc(y: number, m: number, d: number, h: number, mi: number, tz: string): Date {
  const wall = Date.UTC(y, m - 1, d, h, mi);
  let guess = wall;
  for (let i = 0; i < 3; i++) guess = wall - offsetMinutes(guess, tz) * 60000;
  return new Date(guess);
}

/** The first run strictly after `from`. */
export function nextRunAt(s: ScheduleSpec, from: Date): Date {
  if (s.kind === 'hourly') {
    const hours = Math.max(1, s.everyHours ?? 1);
    return new Date(Math.floor(from.getTime() / 60000) * 60000 + hours * 3_600_000);
  }
  const [hh, mm] = (s.timeOfDay ?? '00:00').split(':').map(Number) as [number, number];
  const today = localParts(from.getTime(), s.timezone);
  for (let add = 0; add <= 8; add++) {
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d + add));
    if (s.weekdays.length && !s.weekdays.includes(day.getUTCDay())) continue;
    const at = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hh, mm, s.timezone);
    if (at.getTime() > from.getTime()) return at;
  }
  throw new Error('Could not work out the next run time.');
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Every day at 02:00", "Mon to Fri at 09:30", "Every 6 hours". */
export function describeSchedule(s: ScheduleSpec): string {
  if (s.kind === 'hourly') return s.everyHours === 1 ? 'Every hour' : `Every ${s.everyHours} hours`;
  const days = [...new Set(s.weekdays)].sort((a, b) => a - b);
  let when = 'Every day';
  if (days.length && days.length < 7) {
    const weekdays = days.length === 5 && days.join() === '1,2,3,4,5';
    when = weekdays ? 'Mon to Fri' : days.map((d) => DAY_NAMES[d]).join(', ');
  }
  return `${when} at ${s.timeOfDay}`;
}
