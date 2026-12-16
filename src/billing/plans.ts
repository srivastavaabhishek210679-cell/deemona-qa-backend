/** Proposed plan catalogue. These are concept prices, not final commercial terms: change them here. */
export const PLAN_KEYS = ['starter', 'professional', 'business', 'enterprise'] as const;
export type PlanKey = (typeof PLAN_KEYS)[number];
export const GST_PERCENT = 18;
/** Paying for a year costs this many months. */
export const ANNUAL_MONTHS = 10;

export interface Limits { executions: number | null; ai: number | null; parallel: number | null; apps: number | null; users: number | null }
export interface Plan { key: PlanKey; name: string; monthly: number | null; limits: Limits; features: string[]; tagline: string }

export const PLANS: Plan[] = [
  { key: 'starter', name: 'Starter', monthly: 4999, tagline: 'For a small team starting to automate', limits: { executions: 2000, ai: 100, parallel: 1, apps: 10, users: 10 },
    features: ['Up to 2,000 test executions / month', 'AI generation (100 / month)', 'Up to 1 parallel run', 'Up to 10 applications', 'Up to 10 users', 'Email support'] },
  { key: 'professional', name: 'Professional', monthly: 19999, tagline: 'For growing QA teams', limits: { executions: 10000, ai: 500, parallel: 4, apps: 50, users: 50 },
    features: ['Up to 10,000 test executions / month', 'AI generation (500 / month)', 'Up to 4 parallel runs', 'Up to 50 applications', 'Up to 50 users', 'Integrations with Jira, GitHub, Jenkins, Slack', 'Reports and analytics (advanced)'] },
  { key: 'business', name: 'Business', monthly: 39999, tagline: 'For several teams and many applications', limits: { executions: 50000, ai: 2000, parallel: 8, apps: 200, users: 200 },
    features: ['Up to 50,000 test executions / month', 'AI generation (2,000 / month)', 'Up to 8 parallel runs', 'Up to 200 applications', 'Up to 200 users', 'Single sign-on and audit export', 'Priority support'] },
  { key: 'enterprise', name: 'Enterprise', monthly: null, tagline: 'Custom capacity, security and support', limits: { executions: null, ai: null, parallel: null, apps: null, users: null },
    features: ['Higher, custom limits', 'Dedicated support and SLA', 'On-premise or private-cloud option', 'Advanced security and compliance'] },
];
export const planOf = (k: string): Plan => PLANS.find((p) => p.key === k) ?? PLANS[0]!;

export const ADDON_KINDS = ['executions', 'ai', 'parallel', 'users'] as const;
export type AddonKind = (typeof ADDON_KINDS)[number];
/** One unit of an add-on: how much it adds and what it costs per month. */
export const ADDONS: Record<AddonKind, { label: string; unit: number; unitLabel: string; monthly: number; limit: keyof Limits }> = {
  executions: { label: 'Additional execution capacity', unit: 5000, unitLabel: '5,000 executions / month', monthly: 2999, limit: 'executions' },
  ai: { label: 'Additional AI generation credits', unit: 250, unitLabel: '250 AI generations / month', monthly: 1499, limit: 'ai' },
  parallel: { label: 'Higher parallel execution limit', unit: 2, unitLabel: '2 more parallel runs', monthly: 1999, limit: 'parallel' },
  users: { label: 'Additional user licences', unit: 5, unitLabel: '5 more users', monthly: 999, limit: 'users' },
};

export const METRICS = ['executions', 'ai', 'parallel', 'apps', 'users'] as const;
export type Metric = (typeof METRICS)[number];
export const METRIC_LABEL: Record<Metric, string> = { executions: 'Test executions', ai: 'AI test generations', parallel: 'Parallel runs', apps: 'Applications', users: 'Active users' };

export const planPrice = (p: Plan, cycle: 'monthly' | 'annual'): number | null => (p.monthly == null ? null : cycle === 'annual' ? p.monthly * ANNUAL_MONTHS : p.monthly);
export const gstOn = (amount: number) => Math.round((amount * GST_PERCENT) / 100);
