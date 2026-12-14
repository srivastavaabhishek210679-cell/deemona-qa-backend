import type { Browser, Locator, Page } from '@playwright/test';
import type { Db } from '../db/index.js';

export interface VisualOptions {
  /** Compare just this element instead of the page. */
  target?: Locator;
  /** Things that change between runs (dates, ids, live totals). They are painted over before the capture. */
  mask?: Locator[];
  fullPage?: boolean;
  /** Share of pixels allowed to differ, 0 to 1. Default 0.001 (a tenth of a percent): small enough to notice a changed sentence. */
  maxDiffRatio?: number;
}

export interface VisualStore {
  baseline(scenarioId: string, name: string): Promise<Buffer | null>;
  /** Keeps a capture for a person to look at: the first one, or one that differs from the baseline. */
  saveCandidate(scenarioId: string, name: string, c: { image: Buffer; diff?: Buffer; ratio?: number }): Promise<void>;
  /** The capture matched the baseline, so nothing is waiting any more. */
  clearCandidate(scenarioId: string, name: string): Promise<void>;
}

export class MemoryVisualStore implements VisualStore {
  readonly baselines = new Map<string, Buffer>();
  readonly candidates = new Map<string, { image: Buffer; diff?: Buffer; ratio?: number }>();
  private key = (s: string, n: string) => `${s}\u0000${n}`;
  async baseline(s: string, n: string) { return this.baselines.get(this.key(s, n)) ?? null; }
  async saveCandidate(s: string, n: string, c: { image: Buffer; diff?: Buffer; ratio?: number }) { this.candidates.set(this.key(s, n), c); }
  async clearCandidate(s: string, n: string) { this.candidates.delete(this.key(s, n)); }
}

export interface VisualEntry { name: string; hasBaseline: boolean; hasCandidate: boolean; hasDiff: boolean; ratio: number | null; updatedAt: string }

const buf = (v: unknown): Buffer | null => (v == null ? null : Buffer.from(v as Uint8Array));

/** Reference screenshots kept in the database, per workspace and application. */
export class DbVisualStore implements VisualStore {
  constructor(private readonly db: Db, private readonly tenantId: string, private readonly applicationId: string) {}

  async baseline(scenarioId: string, name: string) {
    const { rows } = await this.db.query('SELECT baseline FROM visual_baselines WHERE application_id = $1 AND scenario_external_id = $2 AND name = $3 AND tenant_id = $4', [this.applicationId, scenarioId, name, this.tenantId]);
    return buf(rows[0]?.baseline);
  }

  async saveCandidate(scenarioId: string, name: string, c: { image: Buffer; diff?: Buffer; ratio?: number }) {
    await this.db.query(
      `INSERT INTO visual_baselines (tenant_id, application_id, scenario_external_id, name, candidate, diff, diff_ratio)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (application_id, scenario_external_id, name) DO UPDATE SET
         candidate = EXCLUDED.candidate, diff = EXCLUDED.diff, diff_ratio = EXCLUDED.diff_ratio, updated_at = now()`,
      [this.tenantId, this.applicationId, scenarioId, name, c.image, c.diff ?? null, c.ratio ?? null],
    );
  }

  async clearCandidate(scenarioId: string, name: string) {
    await this.db.query(
      `UPDATE visual_baselines SET candidate = NULL, diff = NULL, diff_ratio = NULL
        WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND name = $4 AND candidate IS NOT NULL`,
      [this.tenantId, this.applicationId, scenarioId, name],
    );
  }

  async list(scenarioId: string): Promise<VisualEntry[]> {
    const { rows } = await this.db.query(
      `SELECT name, baseline IS NOT NULL AS has_baseline, candidate IS NOT NULL AS has_candidate, diff IS NOT NULL AS has_diff, diff_ratio, updated_at
         FROM visual_baselines WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 ORDER BY name`,
      [this.tenantId, this.applicationId, scenarioId],
    );
    return rows.map((r: any) => ({ name: r.name, hasBaseline: r.has_baseline, hasCandidate: r.has_candidate, hasDiff: r.has_diff, ratio: r.diff_ratio, updatedAt: new Date(r.updated_at).toISOString() }));
  }

  async image(scenarioId: string, name: string, which: 'baseline' | 'candidate' | 'diff'): Promise<Buffer | null> {
    const col = which === 'baseline' ? 'baseline' : which === 'candidate' ? 'candidate' : 'diff';
    const { rows } = await this.db.query(`SELECT ${col} AS img FROM visual_baselines WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND name = $4`, [this.tenantId, this.applicationId, scenarioId, name]);
    return buf(rows[0]?.img);
  }

  /** The person accepts the new look: it becomes the baseline. False if nothing was waiting. */
  async approve(scenarioId: string, name: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `UPDATE visual_baselines SET baseline = candidate, candidate = NULL, diff = NULL, diff_ratio = NULL, updated_at = now()
        WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND name = $4 AND candidate IS NOT NULL RETURNING name`,
      [this.tenantId, this.applicationId, scenarioId, name],
    );
    return rows.length > 0;
  }

  /** The person says the new look is wrong: forget it and keep the old baseline. */
  async dismiss(scenarioId: string, name: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `UPDATE visual_baselines SET candidate = NULL, diff = NULL, diff_ratio = NULL
        WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND name = $4 AND candidate IS NOT NULL RETURNING name`,
      [this.tenantId, this.applicationId, scenarioId, name],
    );
    return rows.length > 0;
  }
}

// Runs inside a blank browser page so no image library is needed: the browser decodes both pictures.
// A plain string on purpose (see explore.ts): the tool runner would add helpers that do not exist in the page.
const COMPARE_JS = `(async ({ a, b, tolerance }) => {
  const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('bad image')); i.src = 'data:image/png;base64,' + src; });
  const [x, y] = await Promise.all([load(a), load(b)]);
  if (x.naturalWidth !== y.naturalWidth || x.naturalHeight !== y.naturalHeight) {
    return { sizeChanged: true, ratio: 1, width: [x.naturalWidth, y.naturalWidth], height: [x.naturalHeight, y.naturalHeight] };
  }
  const w = x.naturalWidth, h = x.naturalHeight;
  const data = (img) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); g.drawImage(img, 0, 0); return g.getImageData(0, 0, w, h); };
  const A = data(x), B = data(y);
  const out = document.createElement('canvas'); out.width = w; out.height = h;
  const og = out.getContext('2d'); const O = og.createImageData(w, h);
  let diff = 0;
  const limit = tolerance * 441.67;
  for (let i = 0; i < A.data.length; i += 4) {
    const d = Math.hypot(A.data[i] - B.data[i], A.data[i + 1] - B.data[i + 1], A.data[i + 2] - B.data[i + 2], (A.data[i + 3] - B.data[i + 3]) * 0.5);
    if (d > limit) { diff++; O.data[i] = 255; O.data[i + 1] = 0; O.data[i + 2] = 60; O.data[i + 3] = 255; }
    else { const g = Math.round((A.data[i] + A.data[i + 1] + A.data[i + 2]) / 3 * 0.25 + 190); O.data[i] = g; O.data[i + 1] = g; O.data[i + 2] = g; O.data[i + 3] = 255; }
  }
  og.putImageData(O, 0, 0);
  return { sizeChanged: false, ratio: diff / (w * h), diff: out.toDataURL('image/png').split(',')[1] };
})`;

export interface Comparison { sizeChanged: boolean; ratio: number; diff?: Buffer; detail?: string }

/** Compares two PNG screenshots in a throwaway browser page. Pixels differ when their colours are further apart than tolerance (0 to 1). */
export async function compareImages(browser: Browser, a: Buffer, b: Buffer, tolerance = 0.1): Promise<Comparison> {
  const page = await browser.newPage();
  try {
    const r = (await page.evaluate(`${COMPARE_JS}(${JSON.stringify({ a: a.toString('base64'), b: b.toString('base64'), tolerance })})`)) as { sizeChanged: boolean; ratio: number; diff?: string; width?: number[]; height?: number[] };
    return {
      sizeChanged: r.sizeChanged, ratio: r.ratio,
      diff: r.diff ? Buffer.from(r.diff, 'base64') : undefined,
      detail: r.sizeChanged ? `the picture is now ${r.width![1]}x${r.height![1]} pixels, it was ${r.width![0]}x${r.height![0]}` : undefined,
    };
  } finally {
    await page.close();
  }
}

/** Takes a screenshot, waiting until two captures in a row are identical so a half-drawn page is not recorded. */
export async function stableShot(page: Page, o: VisualOptions): Promise<Buffer> {
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
  const shoot = () => (o.target
    ? o.target.screenshot({ animations: 'disabled', caret: 'hide', mask: o.mask })
    : page.screenshot({ fullPage: o.fullPage ?? false, animations: 'disabled', caret: 'hide', mask: o.mask }));
  let last = await shoot();
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(250);
    const next = await shoot();
    if (next.equals(last)) return next;
    last = next;
  }
  return last;
}

export const VISUAL_NAME = /^[a-z0-9][a-z0-9 _.-]{0,59}$/i;
