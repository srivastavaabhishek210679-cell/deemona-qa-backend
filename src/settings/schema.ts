import { z } from 'zod';
import type { Role } from '../registry/service.js';
import { PRIORITIES, TEST_TYPES } from '../docs/types.js';

/**
 * Workspace settings, by section. Each section has safe defaults, so a workspace that never opened
 * Settings behaves exactly as before.
 */
const tz = z.string().trim().min(1).max(60).refine((v) => { try { new Intl.DateTimeFormat('en', { timeZone: v }); return true; } catch { return false; } }, 'Unknown time zone');

export const sectionSchemas = {
  organization: z.object({
    legalName: z.string().trim().max(160).default(''),
    website: z.string().trim().max(200).default(''),
    address: z.string().trim().max(300).default(''),
    timezone: tz.default('Asia/Kolkata'),
    language: z.enum(['en-IN', 'en-US', 'en-GB']).default('en-IN'),
    dateFormat: z.enum(['dd-mmm-yyyy', 'dd/mm/yyyy', 'mm/dd/yyyy', 'yyyy-mm-dd']).default('dd-mmm-yyyy'),
    numberFormat: z.enum(['indian', 'international', 'european']).default('indian'),
  }).strict(),
  ai: z.object({
    /** One of the models the server allows (QA_AI_MODELS). Empty means the server's default. */
    model: z.string().trim().max(80).default(''),
    generation: z.boolean().default(true),
    failureAnalysis: z.boolean().default(true),
    /** Recorder insights and the report advice. */
    assistant: z.boolean().default(true),
    useOrgPrompt: z.boolean().default(false),
    orgPrompt: z.string().trim().max(2000).default(''),
    activityLog: z.boolean().default(true),
    defaultTypes: z.array(z.enum(TEST_TYPES)).min(1).max(7).default(['functional', 'ui', 'api', 'regression']),
    maxCasesPerRequest: z.number().int().min(1).max(60).default(40),
  }).strict(),
  execution: z.object({
    timeoutSeconds: z.number().int().min(30).max(900).default(120),
    parallel: z.number().int().min(1).max(8).default(1),
    browsers: z.array(z.enum(['chromium', 'firefox', 'webkit'])).min(1).max(3).default(['chromium']),
    defaultBrowser: z.enum(['chromium', 'firefox', 'webkit']).default('chromium'),
    devices: z.array(z.enum(['desktop', 'android', 'ios'])).min(1).max(3).default(['desktop']),
    defaultDevice: z.enum(['desktop', 'android', 'ios']).default('desktop'),
    video: z.boolean().default(false),
  }).strict().refine((e) => e.browsers.includes(e.defaultBrowser), { message: 'The default browser must be one of the allowed browsers.', path: ['defaultBrowser'] })
    .refine((e) => e.devices.includes(e.defaultDevice), { message: 'The default device must be one of the allowed devices.', path: ['defaultDevice'] }),
  retention: z.object({
    /** Screenshots, videos and traces. 0 keeps them forever. */
    evidenceDays: z.number().int().min(0).max(3650).refine((n) => n === 0 || n >= 7, 'Keep evidence at least 7 days, or 0 for always.').default(90),
    /** Whole runs with their results. 0 keeps them forever. */
    runDays: z.number().int().min(0).max(3650).refine((n) => n === 0 || n >= 30, 'Keep runs at least 30 days, or 0 for always.').default(0),
  }).strict(),
  workflow: z.object({
    /** Someone who wrote or changed a case cannot approve its test. */
    fourEyes: z.boolean().default(false),
  }).strict(),
  project: z.object({
    casePrefix: z.string().trim().toUpperCase().regex(/^[A-Z]{2,8}$/, 'Use 2 to 8 capital letters, e.g. TC').default('TC'),
    defaultPriority: z.enum(PRIORITIES).default('medium'),
    defaultType: z.enum(TEST_TYPES).default('functional'),
  }).strict(),
  customFields: z.object({
    fields: z.array(z.object({
      key: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/, 'A field key uses lower-case letters, digits and _'),
      label: z.string().trim().min(1).max(40),
      type: z.enum(['text', 'number', 'select', 'date', 'checkbox']),
      options: z.array(z.string().trim().min(1).max(40)).max(30).default([]),
      required: z.boolean().default(false),
    }).strict()).max(20).default([])
      .refine((f) => new Set(f.map((x) => x.key)).size === f.length, 'Two fields have the same key.')
      .refine((f) => f.every((x) => x.type !== 'select' || x.options.length >= 2), 'A list field needs at least two options.'),
  }).strict(),
} as const;

export type Section = keyof typeof sectionSchemas;
export const SECTIONS = Object.keys(sectionSchemas) as Section[];
export type SectionValue<S extends Section> = z.infer<(typeof sectionSchemas)[S]>;

const MANAGE: Role[] = ['owner', 'admin'];
const LEADS: Role[] = ['owner', 'admin', 'qa_manager'];
/** Who may change each part of Settings. Everyone may read; secrets are never returned. */
export const EDITORS: Record<Section | 'environments' | 'notifications' | 'integrations', Role[]> = {
  organization: MANAGE, ai: MANAGE, retention: MANAGE, workflow: MANAGE, environments: MANAGE, integrations: MANAGE,
  execution: LEADS, project: LEADS, customFields: LEADS, notifications: LEADS,
};

export const defaults = <S extends Section>(s: S): SectionValue<S> => sectionSchemas[s].parse({}) as SectionValue<S>;

/** Checks custom-field values on a case against the workspace's field list. Unknown keys are dropped. */
export function cleanCustomValues(fields: SectionValue<'customFields'>['fields'], values: Record<string, unknown>, partial = false): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const f of fields) {
    if (!(f.key in values)) { if (f.required && !partial) throw new Error(`${f.label} is required.`); continue; }
    const v = values[f.key];
    if (v === null || v === '' || v === undefined) { if (f.required) throw new Error(`${f.label} is required.`); out[f.key] = null; continue; }
    if (f.type === 'number') { const n = Number(v); if (!Number.isFinite(n)) throw new Error(`${f.label} must be a number.`); out[f.key] = n; }
    else if (f.type === 'checkbox') out[f.key] = v === true || v === 'true';
    else if (f.type === 'date') { const s = String(v); if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`${f.label} must be a date.`); out[f.key] = s; }
    else if (f.type === 'select') { const s = String(v); if (!f.options.includes(s)) throw new Error(`${f.label}: choose one of the options.`); out[f.key] = s; }
    else out[f.key] = String(v).slice(0, 300);
  }
  return out;
}
