import type { Locator, Page } from '@playwright/test';

/**
 * Locator fallbacks. A test that clicks getByRole('button', { name: 'Save' }) breaks when the button is
 * renamed "Save changes" or turns into a link. When an ACTION (click, fill, select...) finds nothing at all,
 * this tries a few close alternatives and uses one only if it matches exactly one element. Every use is
 * reported, so the run shows "passed, but healed" and a person can repair the test. Checks (expect) are
 * never healed: a missing element in an assertion is exactly what a test exists to catch.
 */
export interface Heal {
  action: string;
  original: string;
  used: string;
}

type Kind = 'role' | 'text' | 'label' | 'placeholder';
type Mod = { type: 'first' | 'last' } | { type: 'nth'; n: number };
interface Spec { kind: Kind; args: unknown[]; mods: Mod[] }

const ACTIONS = ['click', 'dblclick', 'fill', 'check', 'uncheck', 'setChecked', 'selectOption', 'press', 'pressSequentially', 'type', 'hover', 'focus', 'clear', 'setInputFiles', 'tap'] as const;
const FILL_ROLES = new Set(['textbox', 'combobox', 'checkbox', 'radio', 'switch', 'spinbutton', 'searchbox', 'slider']);
const SIBLING_ROLES: Record<string, string[]> = {
  button: ['link', 'menuitem', 'tab'], link: ['button', 'menuitem', 'tab'], menuitem: ['link', 'button'], tab: ['button', 'link'],
  textbox: ['combobox', 'searchbox'], combobox: ['textbox', 'listbox'], checkbox: ['switch'], switch: ['checkbox'],
};

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A forgiving pattern for a name: case-insensitive, plural-blind, words may have others between them. */
export function looseName(name: string | RegExp | undefined): RegExp | undefined {
  if (name === undefined) return undefined;
  if (name instanceof RegExp) return new RegExp(name.source, name.flags.includes('i') ? name.flags : name.flags + 'i');
  const words = name.trim().split(/\s+/).filter((w) => w.length > 1).map((w) => (w.length > 4 ? w.replace(/(es|s)$/i, '') : w));
  if (!words.length) return undefined;
  return new RegExp(words.map(esc).join('.{0,30}'), 'i');
}

const show = (v: unknown): string => (v instanceof RegExp ? String(v) : JSON.stringify(v));
const describeCall = (fn: string, args: unknown[]): string => {
  const [first, opts] = args;
  const o = opts && typeof opts === 'object' && Object.keys(opts as object).length ? ', { ' + Object.entries(opts as object).map(([k, v]) => `${k}: ${show(v)}`).join(', ') + ' }' : '';
  return `${fn}(${show(first)}${o})`;
};
const callName: Record<Kind, string> = { role: 'getByRole', text: 'getByText', label: 'getByLabel', placeholder: 'getByPlaceholder' };

interface Candidate { desc: string; make: (page: Page) => Locator }

/** Close alternatives to a locator, best first. */
export function alternatives(spec: Spec): Candidate[] {
  const out: Candidate[] = [];
  const add = (fn: 'getByRole' | 'getByText' | 'getByLabel' | 'getByPlaceholder', args: unknown[]) => {
    const desc = describeCall(fn, args);
    if (!out.some((c) => c.desc === desc)) out.push({ desc, make: (p) => (p[fn] as (...a: unknown[]) => Locator)(...args) });
  };
  if (spec.kind === 'role') {
    const role = String(spec.args[0]);
    const opts = (spec.args[1] ?? {}) as { name?: string | RegExp };
    const name = looseName(opts.name);
    if (name) {
      add('getByRole', [role, { name }]);
      for (const r of SIBLING_ROLES[role] ?? []) add('getByRole', [r, { name }]);
      if (FILL_ROLES.has(role)) { add('getByLabel', [name]); add('getByPlaceholder', [name]); }
      add('getByText', [name]);
    }
  } else if (spec.kind === 'text') {
    const name = looseName(spec.args[0] as string | RegExp);
    if (name) {
      add('getByText', [name]);
      for (const r of ['button', 'link', 'tab', 'menuitem']) add('getByRole', [r, { name }]);
    }
  } else if (spec.kind === 'label') {
    const name = looseName(spec.args[0] as string | RegExp);
    if (name) {
      add('getByLabel', [name]); add('getByPlaceholder', [name]);
      for (const r of ['textbox', 'combobox', 'checkbox', 'searchbox']) add('getByRole', [r, { name }]);
    }
  } else {
    const name = looseName(spec.args[0] as string | RegExp);
    if (name) {
      add('getByPlaceholder', [name]); add('getByLabel', [name]);
      for (const r of ['textbox', 'searchbox', 'combobox']) add('getByRole', [r, { name }]);
    }
  }
  return out;
}

const applyMods = (loc: Locator, mods: Mod[]): Locator => mods.reduce((l, m) => (m.type === 'nth' ? l.nth(m.n) : m.type === 'first' ? l.first() : l.last()), loc);
const modText = (mods: Mod[]): string => mods.map((m) => (m.type === 'nth' ? `.nth(${m.n})` : `.${m.type}()`)).join('');
const describeSpec = (s: Spec): string => describeCall(callName[s.kind], s.args) + modText(s.mods);

/** Finds a single element close to what the test asked for, or undefined. */
async function findAlternative(page: Page, spec: Spec): Promise<{ desc: string; locator: Locator } | undefined> {
  const cands = alternatives(spec);
  for (let pass = 0; pass < 2; pass++) {
    if (pass === 1) await page.waitForTimeout(3000);
    for (const c of cands) {
      const base = c.make(page);
      const n = await base.count().catch(() => 0);
      if (spec.mods.length ? n >= 1 : n === 1) {
        const loc = applyMods(base, spec.mods);
        if (await loc.isVisible().catch(() => false)) return { desc: c.desc + modText(spec.mods), locator: loc };
      }
    }
  }
  return undefined;
}

/** Patches the page so its locators heal actions. Returns nothing: heals are reported through onHeal. */
export function installHealing(page: Page, onHeal: (h: Heal) => void, opts: { presentWaitMs?: number } = {}): void {
  const presentWait = opts.presentWaitMs ?? 10_000;
  const wrap = (loc: Locator, spec: Spec): Locator => {
    const self = loc as unknown as Record<string, (...a: unknown[]) => unknown>;
    const first = loc.first.bind(loc), last = loc.last.bind(loc), nth = loc.nth.bind(loc);
    self.first = () => wrap(first(), { ...spec, mods: [...spec.mods, { type: 'first' }] });
    self.last = () => wrap(last(), { ...spec, mods: [...spec.mods, { type: 'last' }] });
    self.nth = (n: unknown) => wrap(nth(n as number), { ...spec, mods: [...spec.mods, { type: 'nth', n: n as number }] });
    for (const action of ACTIONS) {
      const orig = self[action]?.bind(loc);
      if (!orig) continue;
      self[action] = async (...a: unknown[]) => {
        const there = await loc.first().waitFor({ state: 'attached', timeout: presentWait }).then(() => true, () => false);
        if (there) return orig(...a);
        const alt = await findAlternative(page, spec).catch(() => undefined);
        if (!alt) return orig(...a); // nothing close either: fail with Playwright's own message
        onHeal({ action, original: describeSpec(spec), used: alt.desc });
        return (alt.locator as unknown as Record<string, (...x: unknown[]) => unknown>)[action]!(...a);
      };
    }
    return loc;
  };
  const p = page as unknown as Record<string, (...a: unknown[]) => Locator>;
  const kinds: [string, Kind][] = [['getByRole', 'role'], ['getByText', 'text'], ['getByLabel', 'label'], ['getByPlaceholder', 'placeholder']];
  for (const [fn, kind] of kinds) {
    const orig = p[fn]!.bind(page);
    p[fn] = (...args: unknown[]) => wrap(orig(...args), { kind, args, mods: [] });
  }
}

export const healNote = (heals: Heal[]): string =>
  `Healed ${heals.length} locator${heals.length === 1 ? '' : 's'}: ` +
  heals.slice(0, 5).map((h) => `${h.original} was not found, so ${h.action} used ${h.used}`).join('; ') + (heals.length > 5 ? '; …' : '');
