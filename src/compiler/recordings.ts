import type { Db } from '../db/index.js';

export interface Recording {
  scenarioId: string;
  steps: string;
  mustProve: string;
  loginLabel: string;
}

/**
 * Turns the file written by "playwright codegen" into just the recorded steps:
 * no imports, no test() wrapper, absolute addresses made relative, typed passwords hidden.
 */
export function extractRecordedSteps(generated: string, baseUrl: string): string {
  // Playwright's recorder writes either a test() wrapper or a plain script. Take the page steps from either.
  const start = generated.search(/async\s*\(\s*\{[^}]*\}\s*\)\s*=>\s*\{/);
  let body: string;
  if (start >= 0) {
    const open = generated.indexOf('{', generated.indexOf('=>', start));
    const close = generated.lastIndexOf('});');
    body = generated.slice(open + 1, close > open ? close : undefined);
  } else {
    body = generated
      .split(/\r?\n/)
      .filter((l) => /^\s*await\s+page\d*\./.test(l))
      .join('\n');
  }

  const origin = new URL(baseUrl).origin;
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.replace(/^ {2,4}/, '').replace(/\s+$/, ''))
    .filter((l) => l.trim() !== '')
    // Scrolling with the keyboard is noise: it adds nothing to a test and makes it fragile.
    .filter((l) => !/\.press\((['"`])(ArrowUp|ArrowDown|PageUp|PageDown|Home|End)\1\)/.test(l))
    .map((l) => l.split(origin).join(''))
    // A goto of the site root becomes a relative one; "" would be an empty address.
    .map((l) => l.replace(/page\.goto\((['"`])\1\)/, 'page.goto($1/$1)'))
    // Never keep a typed password, whatever the field is called.
    .map((l) => (/password/i.test(l) ? l.replace(/\.fill\((['"`]).*\1\)/, ".fill('***')") : l));
  const steps = lines.filter((l, i) => i === 0 || l !== lines[i - 1]).join('\n');
  if (!/await\s+page\./.test(steps)) throw new Error('The recording does not contain any steps. Did you click anything in the recorder window?');
  return steps;
}

export class RecordingStore {
  constructor(private readonly db: Db, private readonly tenantId: string) {}

  async save(applicationId: string, r: Recording): Promise<void> {
    await this.db.query(
      `INSERT INTO recordings (tenant_id, application_id, scenario_external_id, steps, must_prove, login_label)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (application_id, scenario_external_id) DO UPDATE SET
         steps = EXCLUDED.steps, must_prove = EXCLUDED.must_prove, login_label = EXCLUDED.login_label, created_at = now()`,
      [this.tenantId, applicationId, r.scenarioId, r.steps, r.mustProve, r.loginLabel],
    );
  }

  async all(applicationId: string): Promise<Map<string, Recording>> {
    const { rows } = await this.db.query(
      `SELECT * FROM recordings WHERE tenant_id = $1 AND application_id = $2`,
      [this.tenantId, applicationId],
    );
    return new Map(
      rows.map((r: any) => [
        r.scenario_external_id as string,
        { scenarioId: r.scenario_external_id, steps: r.steps, mustProve: r.must_prove, loginLabel: r.login_label },
      ]),
    );
  }
}
