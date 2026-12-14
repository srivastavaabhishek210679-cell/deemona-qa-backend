/**
 * Runs inside every page the live recorder opens. It reports what the person does (clicks, typing,
 * choices) to the recorder through the "__qaRec" binding, and it hides sensitive fields on screen.
 *
 * Sensitive values never leave the page: for a password, one-time code, PIN, API key, token or card
 * field the script sends "***" instead of the value, and the field is drawn as dots so the value is
 * not in the live preview or in any screenshot either.
 */
export const PAGE_SCRIPT = String.raw`(() => {
  if (window.__qaRecInstalled) return;
  window.__qaRecInstalled = true;
  const SENS = /pass(word|code|phrase)?|pwd|otp|one.?time|\bpin\b|secret|token|api.?key|apikey|cvv|cvc|card.?(no|num)|cc.?num|aadhaa?r|\bssn\b|security.?code|verification.?code/i;
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const labelOf = (el) => {
    try {
      if (el.labels && el.labels.length) return clean(el.labels[0].innerText);
      const by = el.getAttribute && el.getAttribute('aria-labelledby');
      if (by) { const t = by.split(/\s+/).map((i) => document.getElementById(i)).filter(Boolean).map((n) => n.innerText).join(' '); if (clean(t)) return clean(t); }
    } catch (e) { /* ignore */ }
    return '';
  };
  const isField = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  const sensitive = (el) => {
    if (!el || !el.getAttribute) return false;
    if (el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'password') return true;
    const ac = String(el.getAttribute('autocomplete') || '');
    if (/one-time-code|cc-|current-password|new-password/.test(ac)) return true;
    return SENS.test([el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), labelOf(el), el.getAttribute('data-testid')].join(' '));
  };
  // Draw sensitive text fields as dots, in the preview and in screenshots.
  const style = document.createElement('style');
  style.textContent = '[data-qa-mask]{-webkit-text-security:disc !important;}';
  const mark = () => {
    try {
      if (!style.isConnected && document.head) document.head.appendChild(style);
      document.querySelectorAll('input:not([type=password]):not([data-qa-mask]), textarea:not([data-qa-mask])').forEach((el) => { if (sensitive(el)) el.setAttribute('data-qa-mask', ''); });
    } catch (e) { /* ignore */ }
  };
  document.addEventListener('DOMContentLoaded', mark);
  setInterval(mark, 700);
  if (window.top !== window) return; // only the main page is recorded

  const roleOf = (el) => {
    const r = el.getAttribute('role');
    if (r) return r;
    const t = el.tagName;
    const type = String(el.type || '').toLowerCase();
    if (t === 'BUTTON' || (t === 'INPUT' && ['submit', 'button', 'reset'].includes(type))) return 'button';
    if (t === 'A' && el.hasAttribute('href')) return 'link';
    if (t === 'INPUT' && type === 'checkbox') return 'checkbox';
    if (t === 'INPUT' && type === 'radio') return 'radio';
    if (t === 'SELECT') return 'combobox';
    if (t === 'TEXTAREA' || (t === 'INPUT' && !['hidden', 'file', 'image', 'range', 'color'].includes(type))) return 'textbox';
    return '';
  };
  const nameOf = (el, role) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    if (role === 'textbox' || role === 'checkbox' || role === 'radio' || role === 'combobox') return labelOf(el);
    if (el.tagName === 'INPUT') return clean(el.value);
    const txt = clean(el.innerText);
    if (txt) return txt;
    const img = el.querySelector && el.querySelector('img[alt]');
    return clean((img && img.alt) || el.getAttribute('title'));
  };
  const cssOf = (el) => {
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && !/\d{3,}/.test(el.id) && document.querySelectorAll('#' + el.id).length === 1) return '#' + el.id;
    const parts = [];
    let n = el;
    for (let i = 0; n && n.nodeType === 1 && i < 4; i++) {
      let p = n.tagName.toLowerCase();
      const nm = n.getAttribute('name');
      if (nm && /^[\w.-]+$/.test(nm)) { p += '[name="' + nm + '"]'; parts.unshift(p); break; }
      const par = n.parentElement;
      if (par) { const same = Array.from(par.children).filter((c) => c.tagName === n.tagName); if (same.length > 1) p += ':nth-of-type(' + (same.indexOf(n) + 1) + ')'; }
      parts.unshift(p);
      n = par;
    }
    return parts.join(' > ');
  };
  const describe = (el) => {
    const role = roleOf(el);
    return {
      role, name: nameOf(el, role), label: labelOf(el), placeholder: clean(el.getAttribute('placeholder')),
      testId: clean(el.getAttribute('data-testid') || el.getAttribute('data-test-id')), css: cssOf(el),
      tag: el.tagName.toLowerCase(), type: String(el.type || '').toLowerCase(), text: role ? '' : clean(el.innerText).slice(0, 60),
    };
  };
  const send = (ev) => { try { window.__qaRec(ev); } catch (e) { /* recorder gone */ } };
  const CLICKABLE = 'button, a[href], input, select, textarea, label, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=tab], [role=menuitem], [role=option], [role=switch], [onclick], [tabindex]';

  document.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    let el = e.target && e.target.closest ? e.target.closest(CLICKABLE) : null;
    if (!el) el = e.target;
    if (!el || el.nodeType !== 1 || el === document.body || el === document.documentElement) return;
    if (el.tagName === 'LABEL' && el.control) return; // the click on the field itself follows
    if (el.tagName === 'SELECT' || el.tagName === 'OPTION') return; // recorded as a choice instead
    const role = roleOf(el);
    if (role === 'checkbox' || role === 'radio' || role === 'switch') {
      // A native checkbox is already toggled when its click event runs; an ARIA one updates afterwards.
      if (el.checked !== undefined) send({ kind: 'check', target: describe(el), checked: !!el.checked });
      else setTimeout(() => send({ kind: 'check', target: describe(el), checked: el.getAttribute('aria-checked') === 'true' }), 0);
      return;
    }
    send({ kind: 'click', target: describe(el) });
  }, true);

  document.addEventListener('input', (e) => {
    const el = e.target;
    if (!e.isTrusted || !isField(el) || el.tagName === 'SELECT') return;
    const type = String(el.type || '').toLowerCase();
    if (['checkbox', 'radio', 'file', 'range', 'color'].includes(type)) return;
    const s = sensitive(el);
    send({ kind: 'fill', target: describe(el), value: s ? '***' : String(el.isContentEditable ? el.innerText : el.value).slice(0, 500), masked: s });
  }, true);

  document.addEventListener('change', (e) => {
    const el = e.target;
    if (!e.isTrusted || !el || el.tagName !== 'SELECT') return;
    const opt = el.selectedOptions && el.selectedOptions[0];
    send({ kind: 'select', target: describe(el), value: clean(opt ? opt.text : el.value) });
  }, true);

  document.addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.key !== 'Enter' || !isField(e.target) || e.target.tagName === 'TEXTAREA') return;
    send({ kind: 'press', target: describe(e.target), key: 'Enter' });
  }, true);
})();`;
