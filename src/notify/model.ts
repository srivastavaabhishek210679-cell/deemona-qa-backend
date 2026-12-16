import type { Role } from '../registry/service.js';

export const LEVELS = ['success', 'info', 'failure', 'warning', 'action'] as const;
export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export const RULE_KINDS = ['run_failed', 'high_failure_rate', 'run_delay', 'new_defect', 'env_unavailable', 'scheduled_missed'] as const;
export const CHANNELS = ['email', 'slack', 'teams', 'webhook', 'sms'] as const;
export const CATEGORIES = ['run', 'failures', 'defects', 'scheduled', 'environment'] as const;
export type Level = (typeof LEVELS)[number];
export type Severity = (typeof SEVERITIES)[number];
export type RuleKind = (typeof RULE_KINDS)[number];
export type Channel = (typeof CHANNELS)[number];
export type Category = (typeof CATEGORIES)[number];
export type ChannelFlags = Record<Channel | 'inapp', boolean>;
export type Mode = 'immediate' | 'group' | 'digest';

export const SEVERITY_RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2, critical: 3 };
export const higher = (a: Severity, b: Severity): Severity => (SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b);

/** Which preference switch a kind of notification belongs to. */
export const KIND_CATEGORY: Record<string, Category> = {
  run_started: 'run', run_completed: 'run',
  run_failed: 'failures', high_failure_rate: 'failures', run_recovered: 'failures', run_delay: 'failures',
  defect_created: 'defects', defect_updated: 'defects',
  scheduled_started: 'scheduled', scheduled_completed: 'scheduled', scheduled_missed: 'scheduled', schedule_repeated: 'scheduled',
  env_unavailable: 'environment', env_recovered: 'environment', approval: 'environment', weekly_summary: 'environment', system: 'environment', usage_threshold: 'environment',
};
export const categoryOf = (kind: string): Category => KIND_CATEGORY[kind] ?? 'environment';

export interface RuleDef { kind: RuleKind; name: string; severity: Severity; params: Record<string, number | string> }
export const DEFAULT_RULES: RuleDef[] = [
  { kind: 'run_failed', name: 'Test Run Failed', severity: 'high', params: { minFailures: 1 } },
  { kind: 'high_failure_rate', name: 'High Failure Rate', severity: 'medium', params: { thresholdPct: 10, minCases: 5 } },
  { kind: 'run_delay', name: 'Test Run Delay', severity: 'medium', params: { maxMinutes: 30 } },
  { kind: 'new_defect', name: 'New Defect Created', severity: 'low', params: { minSeverity: 'low' } },
  { kind: 'env_unavailable', name: 'Environment Down', severity: 'high', params: { failuresBeforeAlert: 2, intervalMinutes: 15 } },
  { kind: 'scheduled_missed', name: 'Scheduled Run Missed', severity: 'medium', params: {} },
];
export const DEFAULT_CHANNELS: ChannelFlags = { email: true, slack: true, teams: true, webhook: false, sms: false, inapp: true };

export interface RuleRow {
  id: string; tenantId: string; kind: RuleKind; name: string; params: Record<string, any>; severity: Severity; enabled: boolean;
  channels: ChannelFlags; appIds: string[] | null; createdBy: string; updatedBy: string; createdAt: string; updatedAt: string;
}

/** The condition a rule watches for, in words. */
export function conditionText(r: Pick<RuleRow, 'kind' | 'params'>): string {
  const p = r.params;
  switch (r.kind) {
    case 'run_failed': return Number(p.minFailures ?? 1) <= 1 ? 'Any test failed' : `${p.minFailures} or more tests failed`;
    case 'high_failure_rate': return `Failure rate > ${p.thresholdPct ?? 10}%` + (Number(p.minCases ?? 0) > 1 ? ` (runs of ${p.minCases}+ cases)` : '');
    case 'run_delay': return `Run not completed within ${p.maxMinutes ?? 30} min`;
    case 'new_defect': return p.minSeverity && p.minSeverity !== 'low' ? `Defect created, ${p.minSeverity} or worse` : 'Defect created from test failure';
    case 'env_unavailable': return `Health check fails ${p.failuresBeforeAlert ?? 2} times in a row`;
    case 'scheduled_missed': return 'Scheduled run not triggered';
  }
}

export interface RoutingRule { mode: Mode; windowMinutes?: number }
export interface NotificationSettings {
  routing: Record<Severity, RoutingRule>;
  dedupeMinutes: number;
  digest: { time: string; timezone: string };
  weekly: { enabled: boolean; day: number; time: string; timezone: string };
}
export const DEFAULT_SETTINGS: NotificationSettings = {
  routing: { critical: { mode: 'immediate' }, high: { mode: 'immediate' }, medium: { mode: 'group', windowMinutes: 15 }, low: { mode: 'digest' } },
  dedupeMinutes: 30,
  digest: { time: '08:00', timezone: 'Asia/Kolkata' },
  weekly: { enabled: true, day: 1, time: '09:00', timezone: 'Asia/Kolkata' },
};

export interface Prefs { categories: Record<Category, boolean>; email: boolean; digest: boolean }
export const DEFAULT_PREFS: Prefs = { categories: { run: true, failures: true, defects: true, scheduled: true, environment: false }, email: false, digest: false };
export function normalisePrefs(raw: unknown): Prefs {
  const out: Prefs = JSON.parse(JSON.stringify(DEFAULT_PREFS));
  const r = (raw ?? {}) as any;
  for (const c of CATEGORIES) if (typeof r.categories?.[c] === 'boolean') out.categories[c] = r.categories[c];
  if (typeof r.email === 'boolean') out.email = r.email;
  if (typeof r.digest === 'boolean') out.digest = r.digest;
  return out;
}
export function normaliseSettings(raw: { routing?: any; dedupe_minutes?: number; digest?: any; weekly?: any } | null): NotificationSettings {
  const out: NotificationSettings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  if (!raw) return out;
  for (const s of ['critical', 'high', 'medium', 'low'] as const) {
    const m = raw.routing?.[s];
    if (m && ['immediate', 'group', 'digest'].includes(m.mode)) out.routing[s] = { mode: m.mode, ...(m.mode === 'group' ? { windowMinutes: Math.min(240, Math.max(1, Number(m.windowMinutes) || 15)) } : {}) };
  }
  out.routing.critical = { mode: 'immediate' }; // a critical alert is never held back
  if (Number.isFinite(raw.dedupe_minutes)) out.dedupeMinutes = Number(raw.dedupe_minutes);
  if (raw.digest?.time) out.digest = { time: String(raw.digest.time), timezone: String(raw.digest.timezone || out.digest.timezone) };
  if (raw.weekly) out.weekly = { enabled: raw.weekly.enabled !== false, day: Number(raw.weekly.day ?? 1), time: String(raw.weekly.time || '09:00'), timezone: String(raw.weekly.timezone || out.weekly.timezone) };
  return out;
}

export interface FeedItem {
  id: string; kind: string; level: Level; severity: Severity; title: string; body: string; applicationId: string | null; applicationName: string;
  runId: string | null; ref: string; link: string; at: string; firstAt: string; occurrences: number; resolved: boolean; read: boolean; category: Category;
}
export interface Viewer { userId: string; email: string; role: Role }
