import { z } from 'zod';

export type ScheduleKind = 'daily' | 'hourly' | 'weekly' | 'monthly' | 'custom' | 'on_demand';
export type TriggerKind = 'time' | 'ci' | 'release' | 'manual';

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
  /** Monthly: the day of the month (1 to 31; a shorter month uses its last day). */
  dayOfMonth?: number | null;
  /** Custom: run every this many days, counted from the start date. */
  everyDays?: number | null;
  /** "YYYY-MM-DD" in the schedule's time zone: nothing runs before this day. */
  startDate?: string | null;
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const NOTIFY_DEFAULT = { success: false, failure: true, missed: true, repeated: true, repeatedAfter: 3, teamId: null as string | null };
export const notifySchema = z.object({
  success: z.boolean().default(NOTIFY_DEFAULT.success), failure: z.boolean().default(NOTIFY_DEFAULT.failure), missed: z.boolean().default(NOTIFY_DEFAULT.missed),
  repeated: z.boolean().default(NOTIFY_DEFAULT.repeated), repeatedAfter: z.number().int().min(2).max(10).default(NOTIFY_DEFAULT.repeatedAfter), teamId: z.string().uuid().nullable().default(null),
}).strict();
export type Notify = z.infer<typeof notifySchema>;
export const DEFAULT_NOTIFY: Notify = { ...NOTIFY_DEFAULT };

export const scheduleFields = z
  .object({
    name: z.string().trim().min(1).max(60),
    trigger: z.enum(['time', 'ci', 'release', 'manual']).default('time'),
    kind: z.enum(['daily', 'hourly', 'weekly', 'monthly', 'custom', 'on_demand']).default('daily'),
    timeOfDay: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 02:30.').optional(),
    weekdays: z.array(z.number().int().min(0).max(6)).max(7).default([]),
    everyHours: z.number().int().min(1).max(24).optional(),
    dayOfMonth: z.number().int().min(1).max(31).optional(),
    everyDays: z.number().int().min(2).max(90).optional(),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-20.').optional(),
    timezone: z.string().min(1).max(64).refine(isValidTimezone, 'Unknown time zone.'),
    parallel: z.number().int().min(1).max(8).default(1),
    suite: z.string().trim().min(1).max(80).default('all'),
    environmentId: z.string().uuid().nullable().optional(),
    retries: z.number().int().min(0).max(2).default(0),
    captureEvidence: z.boolean().default(true),
    video: z.boolean().default(false),
    generateReport: z.boolean().default(true),
    browser: z.enum(['chromium', 'firefox', 'webkit']).nullable().optional(),
    device: z.enum(['desktop', 'android', 'ios']).nullable().optional(),
    notify: notifySchema.prefault({}),
    allowProduction: z.boolean().default(false),
    /** Typed by the person to allow production: the application's name. */
    confirmProduction: z.string().max(120).optional(),
    draft: z.boolean().default(false),
  });

type Checked = { trigger: TriggerKind; kind: ScheduleKind; timeOfDay?: string; weekdays: number[]; everyHours?: number; dayOfMonth?: number; everyDays?: number; startDate?: string };
/** What must be filled in for the chosen way of scheduling. */
export function checkSchedule(v: Checked, ctx: { addIssue: (i: { code: 'custom'; path: string[]; message: string }) => void }): void {
  {
    if (v.startDate && Number.isNaN(Date.parse(v.startDate + 'T00:00:00Z'))) ctx.addIssue({ code: 'custom', path: ['startDate'], message: 'That date does not exist.' });
    if (v.trigger !== 'time') return;
    if (v.kind === 'on_demand') ctx.addIssue({ code: 'custom', path: ['kind'], message: 'Choose how often it runs.' });
    if (v.kind !== 'hourly' && v.kind !== 'on_demand' && !v.timeOfDay) ctx.addIssue({ code: 'custom', path: ['timeOfDay'], message: 'Choose a time of day.' });
    if (v.kind === 'hourly' && !v.everyHours) ctx.addIssue({ code: 'custom', path: ['everyHours'], message: 'Choose how many hours apart.' });
    if (v.kind === 'weekly' && !v.weekdays.length) ctx.addIssue({ code: 'custom', path: ['weekdays'], message: 'Choose at least one day of the week.' });
    if (v.kind === 'monthly' && !v.dayOfMonth) ctx.addIssue({ code: 'custom', path: ['dayOfMonth'], message: 'Choose the day of the month.' });
    if (v.kind === 'custom' && !v.everyDays) ctx.addIssue({ code: 'custom', path: ['everyDays'], message: 'Choose how many days apart.' });
  }
}
export const scheduleInput = scheduleFields.superRefine((v, ctx) => checkSchedule(v as Checked, ctx as never));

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

const pad = (n: number) => String(n).padStart(2, '0');
const parseYmd = (d: string) => { const [y, m, dd] = d.split('-').map(Number) as [number, number, number]; return { y, m, d: dd }; };
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The first run strictly after `from`. Throws for schedules that only run when triggered. */
export function nextRunAt(s: ScheduleSpec, from: Date): Date {
  if (s.kind === 'on_demand') throw new Error('This schedule only runs when it is triggered.');
  const [hh, mm] = (s.timeOfDay ?? '00:00').split(':').map(Number) as [number, number];
  // Nothing runs before the start date (in the schedule's own zone).
  let startAt: Date | null = null;
  if (s.startDate) { const d = parseYmd(s.startDate); startAt = zonedToUtc(d.y, d.m, d.d, s.kind === 'hourly' ? hh : 0, s.kind === 'hourly' ? mm : 0, s.timezone); }
  if (s.kind === 'hourly') {
    if (startAt && startAt.getTime() > from.getTime()) return startAt;
    const hours = Math.max(1, s.everyHours ?? 1);
    return new Date(Math.floor(from.getTime() / 60000) * 60000 + hours * 3_600_000);
  }
  const base = startAt && startAt.getTime() - 1 > from.getTime() ? new Date(startAt.getTime() - 1) : from;
  const today = localParts(base.getTime(), s.timezone);
  const anchor = s.startDate ? parseYmd(s.startDate) : null;
  const limit = s.kind === 'monthly' ? 400 : s.kind === 'custom' ? (s.everyDays ?? 1) + 2 : 8;
  for (let add = 0; add <= limit; add++) {
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d + add));
    const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate();
    if (s.kind === 'weekly' || s.kind === 'daily') { if (s.weekdays.length && !s.weekdays.includes(day.getUTCDay())) continue; }
    if (s.kind === 'monthly' && d !== Math.min(s.dayOfMonth ?? 1, daysInMonth(y, m))) continue;
    if (s.kind === 'custom') {
      const a = anchor ?? { y: today.y, m: today.m, d: today.d };
      const diff = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000);
      if (diff < 0 || diff % Math.max(1, s.everyDays ?? 1) !== 0) continue;
    }
    const at = zonedToUtc(y, m, d, hh, mm, s.timezone);
    if (at.getTime() > base.getTime()) return at;
  }
  throw new Error('Could not work out the next run time.');
}

/** Every run of a time-based schedule from `from` (exclusive) up to `to`, for the calendar. */
export function occurrences(s: ScheduleSpec, from: Date, to: Date, cap = 400): Date[] {
  if (s.kind === 'on_demand') return [];
  const out: Date[] = [];
  let cur = from;
  while (out.length < cap) {
    let n: Date;
    try { n = nextRunAt(s, cur); } catch { break; }
    if (n.getTime() > to.getTime()) break;
    out.push(n);
    cur = n;
  }
  return out;
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ordinal = (n: number) => n + (['th', 'st', 'nd', 'rd'][(n % 100 >> 3) ^ 1 && n % 10 < 4 ? n % 10 : 0] ?? 'th');

/** "Every day at 02:00", "Mon to Fri at 09:30", "Every 6 hours", "Monthly on the 1st at 02:00". */
export function describeSchedule(s: ScheduleSpec, trigger: TriggerKind = 'time'): string {
  if (trigger === 'ci') return 'When CI triggers it';
  if (trigger === 'release') return 'On each release';
  if (trigger === 'manual' || s.kind === 'on_demand') return 'On demand';
  if (s.kind === 'hourly') return s.everyHours === 1 ? 'Every hour' : `Every ${s.everyHours} hours`;
  if (s.kind === 'monthly') return `Monthly on the ${ordinal(s.dayOfMonth ?? 1)} at ${s.timeOfDay}`;
  if (s.kind === 'custom') return `Every ${s.everyDays} days at ${s.timeOfDay}`;
  const days = [...new Set(s.weekdays)].sort((a, b) => a - b);
  let when = s.kind === 'weekly' ? 'Weekly' : 'Every day';
  if (days.length && days.length < 7) {
    const weekdays = days.length === 5 && days.join() === '1,2,3,4,5';
    when = weekdays ? 'Mon to Fri' : (s.kind === 'weekly' && days.length === 1 ? 'Every ' + ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][days[0]!] : days.map((d) => DAY_NAMES[d]).join(', '));
  }
  return `${when} at ${s.timeOfDay}`;
}

/** The current date in a zone as "YYYY-MM-DD". */
export function todayIn(tz: string, now = new Date()): string {
  const p = localParts(now.getTime(), tz);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}
