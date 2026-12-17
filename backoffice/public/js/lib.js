// Building blocks for the MAREX/BO Unix workstation look: raised panels with
// header strips, sunken fields (yellow = mandatory, grey = read-only),
// tables, LEDs, notes, tabs, dialogs and the ISO 8583 exchange viewer.
// Every page is made of these, so the look lives in one place.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' && (tag === 'input' || tag === 'textarea' || tag === 'select')) el.value = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  if (tag === 'select' && attrs?.value !== undefined) el.value = attrs.value;
  return el;
}

/** Hooks the window shell fills in: status bar message, last CBS time. */
export const ui = {
  status: (_msg, _tone) => {},
  lastCall: null,
};

async function call(method, path, data) {
  const t0 = performance.now();
  const r = await fetch(`/api${path}`, method === 'GET' ? {} : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data ?? {}) });
  const body = await r.json().catch(() => ({}));
  if (method !== 'GET') ui.lastCall = { ms: Math.round(performance.now() - t0), cbsUs: body?.cbsElapsedUs ?? null };
  return { r, body };
}
export const api = {
  async get(path) {
    const { r, body } = await call('GET', path);
    if (!r.ok) throw new Error(body.error ?? `${r.status} ${r.statusText}`);
    return body;
  },
  async post(path, data = {}) {
    const { r, body } = await call('POST', path, data);
    if (!r.ok && !body.steps && !body.log) throw new Error(body.error ?? `${r.status} ${r.statusText}`);
    return body;
  },
};

// ---------------------------------------------------------------------------
// The ISO 8583 dialect, for names
// ---------------------------------------------------------------------------

let SPEC = null;
export async function loadSpec() {
  SPEC = await api.get('/bank/spec');
  return SPEC;
}
export const spec = () => SPEC;
export const fieldName = (n) => SPEC?.fields?.[n]?.name ?? `Field ${n}`;
export const rcText = (rc) => SPEC?.codes?.responseCodes?.[rc]?.text ?? (rc ? 'Unknown code' : 'No response');
export const mtiText = (mti) => SPEC?.codes?.mti?.[mti] ?? '';

// ---------------------------------------------------------------------------
// Formats: money with two decimals, dates as 16 DEC 2026
// ---------------------------------------------------------------------------

const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const p2 = (n) => String(n).padStart(2, '0');

export function money(minor, { sign = false } = {}) {
  if (minor === null || minor === undefined || minor === '') return '';
  const n = Number(minor);
  const s = (Math.abs(n) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (n < 0) return `-${s}`;
  return sign && n > 0 ? `+${s}` : s;
}
/** Money for a cell: monospace, negative in red. */
export function amt(minor, opts) {
  return h('span', { class: `mono ${Number(minor) < 0 ? 'neg' : ''}` }, money(minor, opts));
}
/** 17 DEC 15:45:47 */
export function when(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${p2(d.getDate())} ${MON[d.getMonth()]} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}
/** 16 DEC 2026, from a Date, a timestamp or 'YYYY-MM-DD' */
export function day(v) {
  if (!v) return '';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const [y, m, d] = v.split('-');
    return `${d} ${MON[Number(m) - 1]} ${y}`;
  }
  const d = new Date(v);
  return `${p2(d.getDate())} ${MON[d.getMonth()]} ${d.getFullYear()}`;
}
export function clock(d = new Date()) {
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}
export function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

// ---------------------------------------------------------------------------
// Status words: no pills, just ink (green ok, red bad, brown warning)
// ---------------------------------------------------------------------------

const TONE = {
  UP: 'ok', ACTIVE: 'ok', POSTED: 'ok', OPEN: 'ok', OK: 'ok', CONNECTED: 'ok', APPROVED: 'ok', BALANCED: 'ok', YES: 'ok', MATCHES: 'ok', done: 'ok', answered: 'ok',
  DOWN: 'bad', REJECTED: 'bad', BLOCKED: 'bad', LOST: 'bad', STOLEN: 'bad', BREAK: 'bad', BROKEN: 'bad', STOPPED: 'bad', REVOKED: 'bad', DISABLED: 'bad', gave_up: 'bad', cbs_timeout: 'bad', cbs_down: 'bad', format_error: 'bad',
  DEGRADED: 'warn', REVERSED: 'warn', EXPIRED: 'warn', DORMANT: 'warn', OFFLINE: 'warn', pending: 'warn', declined_by_gateway: 'warn', NEW: 'warn',
};
export function word(text, tone) {
  return h('span', { class: tone ?? TONE[text] ?? '' }, text);
}
export function rcWord(rc) {
  if (!rc) return h('span', { class: 'bad' }, 'NO ANSWER');
  return h('span', { class: rc === '00' ? 'ok' : 'bad', title: rcText(rc) }, `${rc} ${rcText(rc).toUpperCase()}`);
}
export function led(status) {
  const s = String(status ?? 'UNKNOWN').toUpperCase();
  return h('span', { class: `led ${s.toLowerCase()}` }, s);
}

// ---------------------------------------------------------------------------
// Panels, notes, tables
// ---------------------------------------------------------------------------

export function panel(title, body, { actions, sub, cls, id } = {}) {
  return h('section', { class: `pnl ${cls ?? ''}`, id },
    h('h2', { class: 'ph' }, h('span', {}, title), sub ? h('span', { class: 'sub' }, sub) : null),
    h('div', { class: 'pb' }, body, actions ? h('div', { class: 'bar end' }, actions) : null));
}

/** A short "why it works like this" note. Notes, never popups. */
export function note(...children) {
  return h('div', { class: 'note' }, ...children);
}
export const explain = note;

/**
 * cols: [{ label, key | render, n (right-aligned), mono, width }]
 * opts: { empty, onRow, isSel(row), bad(row), foot: [cells] }
 */
export function table(cols, rows, { empty = 'Nothing here yet.', onRow, isSel, bad, foot } = {}) {
  if (!rows?.length) return h('div', { class: 'empty' }, empty);
  const cell = (c, r) => {
    const v = c.render ? c.render(r) : r[c.key];
    return h('td', { class: [c.n ? 'n' : '', c.mono ? 'mono' : '', c.wrap ? 'wrap' : ''].join(' ') }, v ?? '');
  };
  return h('div', { class: 'twrap' },
    h('table', { class: 't' },
      h('thead', {}, h('tr', {}, cols.map((c) => h('th', { scope: 'col', class: c.n ? 'n' : '', style: c.width ? { width: c.width } : undefined }, c.label)))),
      h('tbody', {}, rows.map((r) => {
        const tr = h('tr', { class: [onRow ? 'click' : '', isSel?.(r) ? 'sel' : '', bad?.(r) ? 'bad' : ''].join(' ') }, cols.map((c) => cell(c, r)));
        if (onRow) tr.addEventListener('click', (e) => { if (!e.target.closest('a,button')) onRow(r, tr); });
        return tr;
      })),
      foot ? h('tfoot', {}, h('tr', {}, foot.map((f, i) => h(i === 0 ? 'th' : 'td', { scope: i === 0 ? 'row' : undefined, class: cols[i]?.n ? 'n' : '' }, f ?? '')))) : null));
}

/** Marks the clicked row selected (and only it). */
export function selectRow(tr) {
  tr.parentElement.querySelectorAll('tr.sel').forEach((x) => x.classList.remove('sel'));
  tr.classList.add('sel');
}

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

/** A read-only value in a grey sunken box. */
export function ro(value, { mono, right, tone, width } = {}) {
  return h('div', { class: `in ro ${mono ? 'mono' : ''} ${right ? 'right' : ''} ${tone ?? ''}`, style: width ? { width } : undefined }, value ?? '');
}
/** Label / value grid. pairs: [[label, value], ...]; cols 1, 2 or 3 pairs per row. */
export function kv(pairs, { cols = 1 } = {}) {
  return h('div', { class: `kv ${cols === 2 ? 'two' : cols === 3 ? 'three' : ''}` },
    pairs.filter(Boolean).map(([k, v]) => [h('span', {}, k), h('div', { class: 'val' }, v)]));
}
export function input(name, attrs = {}) {
  const { required, cls, ...rest } = attrs;
  return h('input', { name, id: rest.id ?? `f-${name}`, autocomplete: 'off', required, class: `in ${required ? 'req' : ''} ${cls ?? ''}`, ...rest });
}
export function select(name, options, attrs = {}) {
  const { required, cls, ...rest } = attrs;
  return h('select', { name, id: rest.id ?? `f-${name}`, required, class: `in ${required ? 'req' : ''} ${cls ?? ''}`, ...rest },
    options.map((o) => (typeof o === 'string' ? h('option', { value: o }, o) : h('option', { value: o.value }, o.label))));
}
/**
 * The T24-style data-entry grid: numbered input fields, read-only rows
 * without a number. rows: [{ label, control, hint }] (control may be an
 * array; a row whose control is not an input/select gets no number).
 */
export function formGrid(rows) {
  let n = 0;
  return h('div', { class: 'form' }, rows.filter(Boolean).map((r) => {
    const ctl = [r.control].flat();
    const field = ctl.find((c) => c instanceof HTMLElement && (/^(INPUT|SELECT|TEXTAREA)$/.test(c.tagName) || c.input));
    const num = field && !field.readOnly ? String(++n) : '';
    return [
      h('span', { class: 'fno' }, num),
      field ? h('label', { for: (field.input ?? field).id }, r.label) : h('span', {}, r.label),
      h('div', { class: 'ctl' }, ctl, r.hint ? h('span', {}, r.hint) : null),
    ];
  }));
}
/**
 * A searchable picker (combobox) in place of a long dropdown: type a name,
 * a CIF, account digits or the last digits of a card and pick from the
 * matches. Every word typed must appear somewhere in the item. Arrow keys
 * move, Enter picks, Esc closes. The picked value goes into a hidden input
 * named `name`, so forms read it like a select.
 *   items: [{ value, label, hint?, search? }]
 */
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export function picker(name, items, { required, placeholder = 'Type a name, CIF or number…', value, width, onPick } = {}) {
  let list = items;
  let shown = [];
  let active = -1;
  const id = `f-${name}`;
  const text = h('input', { id, class: `in ${required ? 'req' : ''}`, autocomplete: 'off', spellcheck: 'false', placeholder, role: 'combobox', 'aria-expanded': 'false', 'aria-controls': `${id}-list`, 'aria-autocomplete': 'list', style: { width: '100%' } });
  const hidden = h('input', { type: 'hidden', name, id: `${id}-v`, required });
  hidden._visible = text;
  const ul = h('ul', { class: 'pick-list', id: `${id}-list`, role: 'listbox', hidden: true });
  const wrap = h('div', { class: 'pick', style: { width: width ?? '360px', maxWidth: '100%' } }, text, hidden, ul);

  function pick(item) {
    hidden.value = item ? item.value : '';
    text.value = item ? item.label : '';
    text.classList.remove('bad');
    close();
    hidden.dispatchEvent(new Event('change', { bubbles: true }));
    onPick?.(item);
  }
  function close() { ul.hidden = true; text.setAttribute('aria-expanded', 'false'); active = -1; }
  function match(q) {
    const words = fold(q).split(/\s+/).filter(Boolean);
    return list.filter((it) => { const hay = fold(`${it.label} ${it.hint ?? ''} ${it.search ?? ''}`); return words.every((w) => hay.includes(w)); });
  }
  function open(q) {
    shown = match(q).slice(0, 60);
    active = shown.length ? 0 : -1;
    ul.replaceChildren(...(shown.length ? shown.map((it, i) => h('li', { role: 'option', id: `${id}-o${i}`, class: i === active ? 'on' : '', onmousedown: (e) => { e.preventDefault(); pick(it); } },
      h('span', {}, it.label), it.hint ? h('span', { class: 'hint' }, it.hint) : null)) : [h('li', { class: 'none' }, 'No match')]));
    ul.hidden = false;
    text.setAttribute('aria-expanded', 'true');
  }
  function move(d) {
    if (ul.hidden) return open(text.value);
    const lis = ul.querySelectorAll('li[role=option]');
    if (!lis.length) return;
    active = (active + d + lis.length) % lis.length;
    lis.forEach((li, i) => li.classList.toggle('on', i === active));
    lis[active].scrollIntoView({ block: 'nearest' });
    text.setAttribute('aria-activedescendant', lis[active].id);
  }
  text.addEventListener('input', () => { hidden.value = ''; open(text.value); });
  text.addEventListener('focus', () => { text.select(); open(hidden.value ? '' : text.value); });
  text.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter' && !ul.hidden) { e.preventDefault(); if (shown[active]) pick(shown[active]); }
    else if (e.key === 'Escape') close();
  });
  text.addEventListener('blur', () => {
    setTimeout(() => {
      close();
      if (hidden.value) { const cur = list.find((it) => it.value === hidden.value); if (cur) text.value = cur.label; return; }
      const m = text.value.trim() ? match(text.value) : [];
      if (m.length === 1) pick(m[0]);
    }, 120);
  });
  wrap.setItems = (next) => { list = next; if (hidden.value && !list.some((it) => it.value === hidden.value)) pick(null); };
  wrap.set = (v) => pick(list.find((it) => String(it.value) === String(v)) ?? null);
  wrap.input = text;
  wrap.field = hidden;   // (not "hidden": that is the DOM property that hides the element)
  Object.defineProperty(wrap, 'value', { get: () => hidden.value, set: (v) => wrap.set(v) });
  if (value !== undefined && value !== null && value !== '') wrap.set(value);
  return wrap;
}

export function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}
/** Required fields left empty, marked red. Returns their labels. */
export function validate(form) {
  const missing = [];
  for (const el of form.querySelectorAll('[required]')) {
    const bad = !String(el.value ?? '').trim();
    (el._visible ?? el).classList.toggle('bad', bad);
    if (bad) missing.push(form.querySelector(`label[for="${el.id}"]`)?.textContent ?? el.name);
  }
  return missing;
}

// ---------------------------------------------------------------------------
// Buttons, status, dialogs
// ---------------------------------------------------------------------------

export function button(label, onclick, kind = '') {
  return h('button', { class: `btn ${kind}`, type: 'button', onclick }, label);
}
export function busy(btn, promise) {
  if (!btn) return promise;
  btn.disabled = true;
  ui.status('Working...');
  return promise.finally(() => { btn.disabled = false; });
}
/** No toasts in this look: messages go to the status bar. */
export function toast(message, tone = 'ok') {
  ui.status(message, tone);
}

const ICON = {
  stop: '<svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true"><circle cx="15" cy="15" r="13" fill="#8C1C2B" stroke="#2A3450" stroke-width="2"/><path d="M10 10l10 10M20 10L10 20" stroke="#FFF" stroke-width="3"/></svg>',
  warn: '<svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true"><path d="M15 3L28 26H2z" fill="#EADFB4" stroke="#2A3450" stroke-width="2"/><path d="M15 11v8M15 21v2" stroke="#2A3450" stroke-width="3"/></svg>',
  info: '<svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true"><circle cx="15" cy="15" r="13" fill="#D6D8E1" stroke="#2A3450" stroke-width="2"/><path d="M15 13v9M15 8v2" stroke="#2A3450" stroke-width="3"/></svg>',
};
/** A modal Motif dialog. Resolves true for the first (yes) button. */
export function dialog({ title, head, text, yes = 'OK', no, icon = 'info', danger = false }) {
  return new Promise((resolve) => {
    const iconEl = h('span');
    iconEl.innerHTML = ICON[icon] ?? '';
    const close = (v) => { ov.remove(); document.removeEventListener('keydown', onKey, true); resolve(v); };
    const yesBtn = h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'button', onclick: () => close(true) }, yes);
    const noBtn = no ? h('button', { class: `btn ${danger ? 'primary' : ''}`, type: 'button', onclick: () => close(false) }, no) : null;
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(false); } };
    const ov = h('div', { class: 'overlay' },
      h('div', { class: 'dlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('div', { class: 'dh' }, title),
        h('div', { class: 'db' }, iconEl, h('div', { class: 'txt' }, head ? h('b', {}, head) : null, text ? h('span', {}, text) : null)),
        h('div', { class: 'df' }, danger ? [yesBtn, noBtn] : [noBtn, yesBtn])));
    document.addEventListener('keydown', onKey, true);
    document.body.append(ov);
    (danger && noBtn ? noBtn : yesBtn).focus();
  });
}
export const confirmDialog = (o) => dialog({ icon: 'warn', yes: 'Yes', no: 'No', ...o });

/** Tabs over one raised panel. list: [[label, () => content]] */
export function tabs(list, initial = 0) {
  const bar = h('div', { class: 'tabs', role: 'tablist' });
  const body = h('div', { class: 'tabpanel', role: 'tabpanel' });
  const show = (i) => {
    [...bar.children].forEach((b, j) => { b.classList.toggle('on', i === j); b.setAttribute('aria-selected', String(i === j)); });
    body.replaceChildren(list[i][1]());
  };
  list.forEach(([label], i) => bar.append(h('button', { class: 'tab', role: 'tab', type: 'button', onclick: () => show(i) }, label)));
  show(Math.min(initial, list.length - 1));
  return h('div', {}, bar, body);
}

// ---------------------------------------------------------------------------
// The exchange viewer: one request and its answer, explained
// ---------------------------------------------------------------------------

export function fieldsTable(req, resp) {
  const nums = [...new Set([...Object.keys(req?.fields ?? {}), ...Object.keys(resp?.fields ?? {})])].map(Number).sort((a, b) => a - b);
  return table([
    { label: 'DE', mono: true, render: (n) => n },
    { label: 'Name', render: (n) => fieldName(n) },
    { label: `Request ${req?.mti ?? ''}`, mono: true, render: (n) => req?.fields?.[n] ?? '' },
    { label: `Response ${resp?.mti ?? ''}`, mono: true, render: (n) => resp?.fields?.[n] ?? '' },
  ], nums, { empty: 'No fields.', isSel: (n) => n === 39 });
}
export function traceView(lines) {
  if (!lines?.length) return h('div', { class: 'empty' }, 'The CBS recorded no trace for this message.');
  return h('pre', { class: 'trace' }, lines.map((l) => {
    const cls = /^DECLINE|ERROR|UNAVAILABLE|BREAK/.test(l) ? 'bad' : /^COMMIT|ECHO ok|BANK INSTALLED/.test(l) ? 'ok' : /^WARN|FORCED|DUPLICATE/.test(l) ? 'warn' : '';
    return cls ? h('b', { class: cls }, l) : `${l}\n`;
  }));
}
export function wireView(raw) {
  if (!raw) return h('div', { class: 'empty' }, 'No bytes.');
  if (raw.startsWith('(')) return h('div', { class: 'empty' }, raw);
  const sec = parseInt(raw[4], 16) >= 8;
  const n = sec ? 32 : 16;
  return h('div', { class: 'wire' }, h('span', { class: 'mti', title: 'MTI' }, raw.slice(0, 4)), h('span', { class: 'bitmap', title: 'bitmap' }, raw.slice(4, 4 + n)), raw.slice(4 + n));
}
export function hopsView(hops) {
  if (!hops?.length) return h('div', { class: 'empty' }, 'No gateway hops: this message went straight to the CBS.');
  return h('ol', { class: 'hops' }, hops.map((x) => h('li', {}, h('span', { class: 't0' }, `+${x.atMs} ms`), h('span', { class: 'hop' }, x.hop), x.detail)));
}

/** Everything about one request/response, as a panel. */
export function exchangeView(r, { title = 'Last exchange' } = {}) {
  const f = r.response?.fields ?? {};
  return panel(title, [
    kv([
      ['Request', ro(`${r.request?.mti ?? ''} ${mtiText(r.request?.mti)}`, { mono: true })],
      ['Response', ro(r.response ? `${r.response.mti} · RC ${r.responseCode} ${r.responseText ?? ''}` : `NO ANSWER ${r.error ?? ''}`, { mono: true, tone: r.ok ? 'ok' : 'bad' })],
      ['Round trip', ro(r.latencyMs ? `${r.latencyMs} ms` : '', { mono: true })],
      ['Inside CBS', ro(r.cbsElapsedUs !== null && r.cbsElapsedUs !== undefined ? `${(r.cbsElapsedUs / 1000).toFixed(1)} ms` : '', { mono: true })],
      ['RRN', ro(r.request?.fields?.['37'] ?? '', { mono: true })],
      ['Auth (DE 38)', ro(f['38'] ?? '', { mono: true })],
    ], { cols: 2 }),
    tabs([
      ['Fields', () => fieldsTable(r.request, r.response)],
      ['CBS trace', () => traceView(r.cbsTrace)],
      ['Gateway hops', () => hopsView(r.gatewayHops)],
      ['Wire', () => h('div', { class: 'pb', style: { padding: 0 } }, h('span', {}, 'Request bytes, after the 2-byte length header:'), wireView(r.rawRequest), h('span', {}, 'Response bytes:'), wireView(r.rawResponse))],
    ], r.cbsTrace?.length ? 1 : 0),
    r.transactionId ? h('div', { class: 'bar end' }, h('a', { class: 'btn', href: `#/tx/${r.transactionId}` }, `Transaction ${r.transactionId}…`)) : null,
  ], { sub: r.ok ? 'APPROVED' : r.responseCode ? `DECLINED ${r.responseCode}` : 'NO ANSWER' });
}

/** After an operation: status bar message and, for a decline, a dialog. */
export async function report(r, what) {
  if (r.ok) {
    toast(`${what}: 00 approved`, 'ok');
    return;
  }
  const reason = (r.cbsTrace ?? []).find((l) => /^DECLINE|SYSTEM ERROR/.test(l));
  toast(`${what}: ${r.responseCode || 'no answer'} ${r.responseText ?? ''}`, 'bad');
  await dialog({
    title: `CBS — ${r.responseCode ? 'Declined' : 'No answer'}`, icon: 'stop',
    head: r.responseCode ? `RC ${r.responseCode} — ${rcText(r.responseCode)}` : 'No answer from the CBS',
    text: reason ? reason.replace(/^DECLINE \d\d: /, '') : (r.error ?? 'Nothing was posted.'),
  });
}
