/** What the page script reports about an element. */
export interface Target {
  role: string; name: string; label: string; placeholder: string; testId: string; css: string; tag: string; type: string; text: string;
}

export type StepKind = 'goto' | 'click' | 'fill' | 'select' | 'check' | 'press' | 'wait' | 'assert';

export interface RecStep {
  id: number;
  kind: StepKind;
  /** What the person sees in the list, e.g. Click "Login" button. */
  label: string;
  /** A second line, e.g. the address. */
  detail: string;
  /** The value typed or chosen. "***" when the field was sensitive. */
  value: string;
  masked: boolean;
  /** One line of Playwright code. */
  code: string;
  /** Milliseconds since the recording started (pauses not counted). */
  t: number;
  target?: Target;
  /** For assertions: what is checked. */
  assert?: { by: 'text' | 'url'; value: string };
}

const q = (s: string) => JSON.stringify(s);
const short = (s: string, n = 40) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** The most stable Playwright locator for an element, best first. */
export function locatorFor(t: Target): string {
  if (t.testId) return `page.getByTestId(${q(t.testId)})`;
  if ((t.role === 'textbox' || t.role === 'combobox' || t.role === 'checkbox' || t.role === 'radio') && t.label) return `page.getByLabel(${q(t.label)})`;
  if (t.role === 'textbox' && t.placeholder) return `page.getByPlaceholder(${q(t.placeholder)})`;
  if (t.role && t.name && !['textbox', 'combobox'].includes(t.role)) return `page.getByRole(${q(t.role)}, { name: ${q(t.name)} })`;
  if (t.text) return `page.getByText(${q(t.text)}).first()`;
  return `page.locator(${q(t.css || t.tag)})`;
}

/** How a person would name the element. */
export function nameFor(t: Target): string {
  const n = t.name || t.label || t.placeholder || t.text || t.testId;
  const what = t.role === 'textbox' ? 'field' : t.role === 'combobox' ? 'list' : t.role === 'link' ? 'link' : t.role === 'button' ? 'button' : t.role === 'checkbox' ? 'checkbox' : t.role === 'radio' ? 'option' : t.role || 'element';
  return n ? `"${short(n)}" ${what}` : `${t.tag} ${what}`;
}

/** A relative address when the page is on the application's own site, the full one otherwise. */
export function pathFor(url: string, origin: string): string {
  try {
    const u = new URL(url);
    return u.origin === origin ? (u.pathname + u.search + u.hash) || '/' : url;
  } catch {
    return url;
  }
}

export function makeStep(kind: StepKind, o: { target?: Target; value?: string; masked?: boolean; url?: string; origin?: string; key?: string; checked?: boolean; assert?: { by: 'text' | 'url'; value: string } }): Omit<RecStep, 'id' | 't'> {
  const t = o.target;
  const value = o.masked ? '***' : (o.value ?? '');
  switch (kind) {
    case 'goto': {
      const p = pathFor(o.url ?? '/', o.origin ?? '');
      return { kind, label: 'Navigate to URL', detail: o.url ?? '', value: '', masked: false, code: `await page.goto(${q(p)});` };
    }
    case 'click':
      return { kind, label: `Click ${nameFor(t!)}`, detail: '', value: '', masked: false, target: t, code: `await ${locatorFor(t!)}.click();` };
    case 'fill':
      return { kind, label: o.masked ? `Type "***" in ${nameFor(t!)}` : `Type "${short(value, 30)}"`, detail: o.masked ? 'Sensitive value masked' : `in ${nameFor(t!)}`, value, masked: Boolean(o.masked), target: t, code: `await ${locatorFor(t!)}.fill(${q(value)});` };
    case 'select':
      return { kind, label: `Select "${short(value, 30)}"`, detail: `in ${nameFor(t!)}`, value, masked: false, target: t, code: `await ${locatorFor(t!)}.selectOption({ label: ${q(value)} });` };
    case 'check':
      return { kind, label: `${o.checked ? 'Check' : 'Uncheck'} ${nameFor(t!)}`, detail: '', value: o.checked ? 'on' : 'off', masked: false, target: t, code: `await ${locatorFor(t!)}.${o.checked ? 'check' : 'uncheck'}();` };
    case 'press':
      return { kind, label: `Press ${o.key}`, detail: `in ${nameFor(t!)}`, value: '', masked: false, target: t, code: `await ${locatorFor(t!)}.press(${q(o.key ?? 'Enter')});` };
    case 'wait':
      return { kind, label: 'Wait for page to load', detail: o.url ?? '', value: '', masked: false, code: `await page.waitForLoadState();` };
    case 'assert': {
      const a = o.assert!;
      return a.by === 'url'
        ? { kind, label: `Verify the address contains "${short(a.value)}"`, detail: '', value: a.value, masked: false, assert: a, code: `await expect(page).toHaveURL(new RegExp(${q(a.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))}));` }
        : { kind, label: `Verify "${short(a.value)}" is displayed`, detail: '', value: a.value, masked: false, assert: a, code: `await expect(page.getByText(${q(a.value)}).first()).toBeVisible();` };
    }
  }
}

const sameTarget = (a?: Target, b?: Target) => Boolean(a && b && a.css === b.css && a.name === b.name && a.label === b.label);

/**
 * Adds a step, merging where a person would see one action: typing into the same field updates the
 * previous "Type" step instead of adding one per key.
 */
export function addStep(list: RecStep[], s: Omit<RecStep, 'id' | 't'>, t: number, nextId: () => number): RecStep {
  const last = list[list.length - 1];
  if (last && s.kind === 'fill' && last.kind === 'fill' && sameTarget(last.target, s.target)) {
    Object.assign(last, s, { id: last.id, t: last.t });
    return last;
  }
  if (last && s.kind === 'wait' && last.kind === 'wait') { last.detail = s.detail; return last; }
  if (last && s.kind === 'check' && last.kind === 'check' && sameTarget(last.target, s.target)) { Object.assign(last, s, { id: last.id, t }); return last; }
  const step: RecStep = { ...s, id: nextId(), t };
  list.push(step);
  return step;
}

/** The recorded flow as Playwright code: what the AI later turns into a test. Values are already masked. */
export function codeFor(steps: RecStep[]): string {
  return steps.map((s) => s.code).join('\n');
}

/** Rows for the test case's step table. */
export function stepRowsFor(steps: RecStep[], withData: boolean): { action: string; data: string; expected: string }[] {
  return steps.map((s) => ({
    action: s.kind === 'fill' ? `Type in ${s.target ? nameFor(s.target) : 'the field'}` : s.kind === 'goto' ? `Open ${s.detail || 'the page'}` : s.label,
    data: s.kind === 'fill' || s.kind === 'select' ? (s.masked ? '(masked)' : withData ? s.value : '') : '',
    expected: s.kind === 'wait' ? 'The page finishes loading' : s.kind === 'assert' ? s.label.replace(/^Verify /, '') : '',
  }));
}
