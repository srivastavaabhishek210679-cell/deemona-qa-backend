import { z } from 'zod';

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

const schema = z.object({
  PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(4100)),
  DATABASE_URL: z.preprocess(emptyToUndefined, z.string().optional()),
  QA_MASTER_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  ANTHROPIC_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  QA_AI_MODEL: z.preprocess(emptyToUndefined, z.string().default('claude-haiku-4-5')),
  /** Other models a workspace may choose in Settings, comma-separated. The default model is always allowed. */
  QA_AI_MODELS: z.preprocess(emptyToUndefined, z.string().optional()),
  /** A Jira OAuth 2.0 (3LO) app, for connecting Jira without an API token. Callback: <QA_PUBLIC_URL>/api/integrations/oauth/jira/callback */
  QA_JIRA_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  QA_JIRA_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  RESEND_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  QA_INBOX_DOMAIN: z.preprocess(emptyToUndefined, z.string().optional()),
  QA_CHROME_PATH: z.preprocess(emptyToUndefined, z.string().optional()),
  QA_NO_SANDBOX: z.preprocess(emptyToUndefined, z.string().optional()),
  /** The address people type to reach the dashboard (used in emailed links). https enables Secure cookies. */
  QA_PUBLIC_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  /** Sender of account emails, e.g. "Deemona QA <qa@yourdomain.com>". Needs a domain verified in Resend. */
  QA_MAIL_FROM: z.preprocess(emptyToUndefined, z.string().optional()),
  /** "true" lets anyone create a new workspace from the sign-in page. Leave off for invite-only. */
  QA_ALLOW_REGISTRATION: z.preprocess(emptyToUndefined, z.string().optional()),
  /** Extra host names (with port) the dashboard accepts, comma separated. The host of QA_PUBLIC_URL is always accepted. */
  QA_ALLOWED_HOSTS: z.preprocess(emptyToUndefined, z.string().optional()),
  /** Interface to listen on. Default 127.0.0.1 (this computer only); use 0.0.0.0 on a host like Render. */
  QA_HOST: z.preprocess(emptyToUndefined, z.string().optional()),
  /** Most browsers one run may use at once (the Run button offers 1 up to this). */
  QA_MAX_PARALLEL: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(8).default(4)),
  /** Set to 1 when behind a proxy such as Render's, so the real visitor address is used for rate limits. */
  QA_TRUST_PROXY: z.preprocess(emptyToUndefined, z.string().optional()),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  return parsed.data;
}

/** Fail fast, with a clear message, when a required secret is missing. */
export function requireMasterKey(cfg: Config): string {
  if (!cfg.QA_MASTER_KEY) {
    throw new Error(
      'QA_MASTER_KEY is not set. Generate one with: ' +
        `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" and add it to .env`,
    );
  }
  return cfg.QA_MASTER_KEY;
}
