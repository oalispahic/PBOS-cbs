// Small helpers shared by every page: DOM building, API calls, formatting,
// and the ISO 8583 exchange viewer.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const api = {
  async get(path) {
    const r = await fetch(`/api${path}`);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error ?? `${r.status} ${r.statusText}`);
    return body;
  },
  async post(path, data = {}) {
    const r = await fetch(`/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok && !body.steps && !body.log) throw new Error(body.error ?? `${r.status} ${r.statusText}`);
    return body;
  },
};

let SPEC = null;
export async function loadSpec() {
  SPEC = await api.get('/bank/spec');
  return SPEC;
}
export const spec = () => SPEC;
export const fieldName = (n) => SPEC?.fields?.[n]?.name ?? `Field ${n}`;
export const rcText = (rc) => SPEC?.codes?.responseCodes?.[rc]?.text ?? (rc ? 'Unknown code' : 'No response');
export const mtiText = (mti) => SPEC?.codes?.mti?.[mti] ?? '';

export function money(minor, { sign = false } = {}) {
  if (minor === null || minor === undefined || minor === '') return '';
  const n = Number(minor);
  const s = (Math.abs(n) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (n < 0) return `-${s}`;
  return sign && n > 0 ? `+${s}` : s;
}

export function moneyCell(minor, opts) {
  const n = Number(minor);
  return h('span', { class: `num ${n < 0 ? 'neg' : n > 0 && opts?.sign ? 'pos' : ''}` }, money(minor, opts));
}

export function when(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

const STATUS_TONE = {
  UP: 'ok', ACTIVE: 'ok', POSTED: 'ok', OPEN: 'ok', OK: 'ok', done: 'ok', answered: 'ok',
  DOWN: 'bad', REJECTED: 'bad', BLOCKED: 'bad', LOST: 'bad', STOLEN: 'bad', CLOSED: 'muted', BREAK: 'bad', gave_up: 'bad',
  cbs_timeout: 'bad', cbs_down: 'bad', format_error: 'bad', declined_by_gateway: 'warn',
  DEGRADED: 'warn', REVERSED: 'warn', EXPIRED: 'warn', DORMANT: 'warn', pending: 'warn', DECOMMISSIONED: 'muted',
};
export function pill(text, tone) {
  return h('span', { class: `pill ${tone ?? STATUS_TONE[text] ?? 'muted'}` }, text);
}
export function rcPill(rc) {
  if (!rc) return pill('no answer', 'bad');
  return h('span', { class: `pill ${rc === '00' ? 'ok' : ['91', '96'].includes(rc) ? 'bad' : 'warn'}`, title: rcText(rc) }, `${rc} ${rcText(rc)}`);
}

export function table(columns, rows, { empty = 'Nothing here yet.', onRow, rowClass } = {}) {
  if (!rows?.length) return h('div', { class: 'empty' }, empty);
  return h('div', { class: 'table-wrap' },
    h('table', {},
      h('thead', {}, h('tr', {}, columns.map((c) => h('th', { class: c.align === 'right' ? 'right' : '' }, c.label)))),
      h('tbody', {}, rows.map((r) => h('tr', {
        class: [onRow ? 'clickable' : '', rowClass?.(r) ?? ''].join(' '),
        onclick: onRow ? () => onRow(r) : undefined,
      }, columns.map((c) => h('td', { class: c.align === 'right' ? 'right' : '' }, c.render ? c.render(r) : r[c.key])))))));
}

export function panel(title, body, { actions, subtitle } = {}) {
  return h('section', { class: 'panel' },
    h('header', {}, h('div', {}, h('h2', {}, title), subtitle ? h('p', { class: 'sub' }, subtitle) : null), actions ? h('div', { class: 'actions' }, actions) : null),
    h('div', { class: 'panel-body' }, body));
}

/** A short "why it works like this" note: this app is also a textbook. */
export function explain(...text) {
  return h('aside', { class: 'explain' }, h('span', { class: 'explain-icon' }, 'i'), h('div', {}, ...text));
}

export function stat(label, value, hint) {
  return h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, label), h('div', { class: 'stat-value' }, value), hint ? h('div', { class: 'stat-hint' }, hint) : null);
}

export function button(label, onclick, kind = '') {
  return h('button', { class: `btn ${kind}`, onclick }, label);
}

export function busy(btn, promise) {
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Working...';
  return promise.finally(() => { btn.disabled = false; btn.textContent = label; });
}

export function toast(message, tone = 'ok') {
  const t = h('div', { class: `toast ${tone}` }, message);
  document.body.append(t);
  setTimeout(() => t.remove(), 4000);
}

/** Field-by-field table: request and response side by side, with names. */
function fieldsTable(req, resp) {
  const nums = [...new Set([...Object.keys(req?.fields ?? {}), ...Object.keys(resp?.fields ?? {})])].map(Number).sort((a, b) => a - b);
  return h('div', { class: 'table-wrap' }, h('table', { class: 'fields' },
    h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Field'), h('th', {}, `Request ${req?.mti ?? ''}`), h('th', {}, `Response ${resp?.mti ?? ''}`))),
    h('tbody', {},
      nums.map((n) => {
        const a = req?.fields?.[n];
        const b = resp?.fields?.[n];
        return h('tr', { class: n === 39 ? 'hl' : '' },
          h('td', { class: 'mono' }, n), h('td', {}, fieldName(n)),
          h('td', { class: 'mono' }, a ?? ''), h('td', { class: `mono ${a !== undefined && b !== undefined && a !== b ? 'changed' : ''}` }, b ?? ''));
      }))));
}

/** The raw bytes on the wire, split into MTI / bitmap / data so they can be read. */
function wireView(raw) {
  if (!raw) return h('div', { class: 'empty' }, 'No bytes.');
  const hasSecondary = parseInt(raw[4], 16) >= 8;
  const bitmapLen = hasSecondary ? 32 : 16;
  return h('div', { class: 'wire' },
    h('span', { class: 'seg mti', title: 'MTI' }, raw.slice(0, 4)),
    h('span', { class: 'seg bitmap', title: hasSecondary ? 'primary + secondary bitmap' : 'primary bitmap' }, raw.slice(4, 4 + bitmapLen)),
    h('span', { class: 'seg data', title: 'data elements' }, raw.slice(4 + bitmapLen)));
}

function hopsView(hops) {
  if (!hops?.length) return h('div', { class: 'empty' }, 'No gateway hops (this message went straight to the CBS).');
  return h('ol', { class: 'hops' }, hops.map((x) => h('li', {}, h('span', { class: 'hop-t mono' }, `+${x.atMs} ms`), h('span', { class: 'hop-name' }, x.hop), h('span', { class: 'hop-detail' }, x.detail))));
}

function traceView(lines) {
  if (!lines?.length) return h('div', { class: 'empty' }, 'The CBS recorded no trace for this message.');
  return h('pre', { class: 'trace' }, lines.map((l) => h('div', { class: /^DECLINE|ERROR|UNAVAILABLE/.test(l) ? 'bad' : /^COMMIT|ECHO ok/.test(l) ? 'ok' : /^WARN|FORCED|DUPLICATE/.test(l) ? 'warn' : '' }, l)));
}

/** Everything about one request/response, in tabs. */
export function exchangeView(r, { title } = {}) {
  const tabs = [
    ['Fields', () => fieldsTable(r.request, r.response)],
    ['CBS trace', () => traceView(r.cbsTrace)],
    ['Gateway hops', () => hopsView(r.gatewayHops)],
    ['Wire', () => h('div', {}, h('p', { class: 'sub' }, 'Request bytes (after the 2-byte length header):'), wireView(r.rawRequest), h('p', { class: 'sub' }, 'Response bytes:'), wireView(r.rawResponse))],
  ];
  const body = h('div', { class: 'tab-body' });
  const bar = h('div', { class: 'tabs' });
  const show = (i) => {
    [...bar.children].forEach((b, j) => b.classList.toggle('active', i === j));
    body.replaceChildren(tabs[i][1]());
  };
  tabs.forEach(([label], i) => bar.append(h('button', { onclick: () => show(i) }, label)));
  const box = h('div', { class: `exchange ${r.ok ? 'is-ok' : 'is-bad'}` },
    h('div', { class: 'exchange-head' },
      title ? h('strong', {}, title) : null,
      h('span', { class: 'mono' }, `${r.request?.mti} ${mtiText(r.request?.mti)}`),
      rcPill(r.responseCode),
      r.latencyMs ? h('span', { class: 'muted' }, `${r.latencyMs} ms round trip`) : null,
      r.cbsElapsedUs !== null && r.cbsElapsedUs !== undefined ? h('span', { class: 'muted' }, `${(r.cbsElapsedUs / 1000).toFixed(1)} ms inside CBS`) : null,
      r.transactionId ? h('a', { href: `#/tx/${r.transactionId}` }, `tx ${r.transactionId}`) : null,
      r.error ? h('span', { class: 'bad-text' }, r.error) : null),
    bar, body);
  show(r.cbsTrace?.length ? 1 : 0);
  return box;
}

export function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('small', {}, hint) : null);
}
export function input(name, attrs = {}) {
  return h('input', { name, autocomplete: 'off', ...attrs });
}
export function select(name, options, attrs = {}) {
  return h('select', { name, ...attrs }, options.map((o) => (typeof o === 'string' ? h('option', { value: o }, o) : h('option', { value: o.value }, o.label))));
}
export function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}
