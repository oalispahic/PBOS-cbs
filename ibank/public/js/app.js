// PBOS app: the customer side of the friend bank. Plain JS, no framework.
//
//   splash -> (this device enrolled? PIN pad : activation) -> app
//   app    -> Home, Card, Activity; sheets for details (a drawer on desktop)
//   /pay/@tag?amount=&note=  (a pay link, a QR code, an NFC sticker)
//          -> the same app, with Send pre-filled once the customer is in
//
// Every call goes to /api on the same origin. The session lives in an
// HttpOnly cookie; when the server says it ended (5 minutes idle, 30
// minutes at most), the app shows the PIN pad again.

import { TAG_RE, normTag, buildPayLink, parsePayLink, minorToAmount } from './paylink.js';

const $ = (sel, el = document) => el.querySelector(sel);

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') Object.assign(el.style, v);
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// Icons from the design (24px grid, stroke).
const P = {
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  up: '<path d="M7 17L17 7M9 7h8v8"/>', down: '<path d="M17 7L7 17M15 17H7V9"/>', plus: '<path d="M12 5v14M5 12h14"/>',
  chev: '<path d="M9 6l6 6-6 6"/>',
  nfc: '<path d="M8.5 8.5a5 5 0 0 1 0 7M12 6a8.5 8.5 0 0 1 0 12M15.5 3.5a12 12 0 0 1 0 17"/>',
  flake: '<path d="M12 2v20M3.3 7l17.4 10M3.3 17L20.7 7"/><path d="M9.5 3.5L12 6l2.5-2.5M9.5 20.5L12 18l2.5 2.5"/>',
  ban: '<circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>',
  bank: '<path d="M3 10l9-6 9 6M5 10v8M19 10v8M9 10v8M15 10v8M3 20h18"/>',
  cal: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
  home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  card: '<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="3.5" cy="6" r="1"/><circle cx="3.5" cy="12" r="1"/><circle cx="3.5" cy="18" r="1"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>', warn: '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  del: '<path d="M21 5H9l-6 7 6 7h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1z"/><path d="M17 9l-5 5M12 9l5 5"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  phone: '<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/>',
  back: '<path d="M15 6l-6 6 6 6"/>',
  at: '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.9 7.9"/>',
  qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v-3"/>',
  scan: '<path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2M7 12h10"/>',
  share: '<path d="M12 3v13M7 8l5-5 5 5"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 17l-5-5-9 8"/>',
};
const icon = (name, size = 20) => h('span', { class: 'icn', style: { display: 'inline-grid' }, 'aria-hidden': 'true', html: `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${P[name]}</svg>` });

// ---------------------------------------------------------------------------
// State, API, formats
// ---------------------------------------------------------------------------

const S = { device: null, home: null, activity: null, tab: 'home', cardIx: 0, filter: 'all', search: '', locked: true,
  pending: null,   // a pay link the app was opened with, waiting for login
  onClose: null }; // run when the open sheet closes or is replaced (the scanner stops the camera)
let idleTimer = null;

class SessionEnded extends Error {}
async function api(path, body) {
  const r = await fetch(`/api${path}`, body === undefined ? { credentials: 'same-origin' } : {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-pbos-app': '1' }, body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && data.code === 'SESSION') throw new SessionEnded(data.error);
  if (!r.ok) throw Object.assign(new Error(data.error ?? `Error ${r.status}`), { data, status: r.status });
  return data;
}

const money = (minor) => (Math.abs(Number(minor)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = (minor) => `${Number(minor) < 0 ? '−' : '+'}${money(minor)}`;
const iban = (n) => String(n ?? '').replace(/(.{4})/g, '$1 ').trim();
const timeOf = (ts) => new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const y = new Date(); y.setDate(today.getDate() - 1);
  const same = (a, b) => a.toDateString() === b.toDateString();
  const long = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
  return same(d, today) ? `Today · ${long}` : same(d, y) ? `Yesterday · ${long}` : d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
}
function when(ts) {
  const d = new Date(ts);
  return d.toDateString() === new Date().toDateString() ? timeOf(ts) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
const greeting = () => { const hr = new Date().getHours(); return hr < 5 ? 'Good night' : hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening'; };
const initials = (t) => String(t ?? '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';

function toast(text, ok = true) {
  const t = $('#toast');
  t.replaceChildren(icon(ok ? 'check' : 'warn', 18), h('span', {}, text));
  t.classList.add('show');
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

function applyTheme(dark) {
  document.body.classList.toggle('dark', dark);
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#000000' : '#F4F4F1');
}
const isDark = () => document.body.classList.contains('dark');
function toggleTheme() {
  applyTheme(!isDark());
  localStorage.setItem('pbos-theme', isDark() ? 'dark' : 'light');
  render();
}
const themeBtn = (extra = {}) => h('button', { class: 'ib', 'aria-label': isDark() ? 'Switch to light mode' : 'Switch to dark mode', onclick: toggleTheme, ...extra }, h('span', { class: 'themeic' }, icon(isDark() ? 'moon' : 'sun')));

// ---------------------------------------------------------------------------
// Gates: splash, PIN pad, activation
// ---------------------------------------------------------------------------

function gate(el) {
  $('#gate').replaceChildren(el);
  $('#gate').hidden = false;
}
function closeGate() {
  $('#gate').hidden = true;
  $('#gate').replaceChildren();
}

function splash(bankCode) {
  gate(h('section', { class: 'gate splash', 'aria-label': 'PBOS is starting' },
    h('div', { class: 'p7', 'aria-hidden': 'true' }, 'P7'),
    h('div', { class: 'spl-in' }, h('div', { class: 'h', style: { fontSize: '78px', fontWeight: '800', lineHeight: '1', letterSpacing: '-.03em' } }, 'PBOS'), h('div', { style: { fontWeight: '600', marginTop: '10px' } }, 'friend bank, open source')),
    h('div', { style: { position: 'absolute', left: '0', right: '0', bottom: '64px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px' } },
      h('div', { class: 'bar' }, h('span', { class: 'barfill' })),
      h('div', { style: { fontSize: '13px', fontWeight: '600' } }, `Connecting to bank ${bankCode ?? ''}…`))));
}

/** A PIN pad. onDone(pin) returns a promise; a rejected one shakes the dots. */
function pinPad({ title, message, avatar, onDone, footer, length }) {
  let pin = '';
  let busy = false;
  const msg = h('div', { class: 'mut', 'aria-live': 'polite' }, message);
  const dots = h('div', { class: 'dots', role: 'status', 'aria-label': 'PIN entry' });
  const draw = (cls = '') => dots.replaceChildren(...Array.from({ length }, (_, i) => h('span', { class: `dot ${i < pin.length ? (cls || 'on') : ''}` })));
  draw();
  async function press(d) {
    if (busy) return;
    if (d === 'del') pin = pin.slice(0, -1);
    else if (pin.length < length) pin += d;
    draw();
    if (pin.length === length) {
      busy = true;
      msg.replaceChildren(h('span', { class: 'spin', style: { display: 'inline-block', verticalAlign: '-3px' } }));
      try {
        await onDone(pin);
        draw('ok');
      } catch (err) {
        draw('bad');
        dots.classList.add('shake');
        setTimeout(() => { dots.classList.remove('shake'); pin = ''; draw(); }, 450);
        msg.textContent = err.message;
        msg.className = 'err';
      } finally {
        busy = false;
      }
    }
  }
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((k) => h('button', { class: 'key', onclick: () => press(k) }, k));
  const onKey = (e) => {
    if (!document.body.contains(dots)) { document.removeEventListener('keydown', onKey); return; }
    if (/^\d$/.test(e.key)) press(e.key);
    else if (e.key === 'Backspace') press('del');
  };
  document.addEventListener('keydown', onKey);
  return h('section', { class: 'gate', 'aria-label': title },
    h('div', { class: 'topbar', style: { padding: 'calc(18px + env(safe-area-inset-top)) 20px 0' } }, h('span', { class: 'h', style: { fontWeight: '800', fontSize: '24px' } }, 'PBOS'), themeBtn()),
    h('div', { style: { flex: '1', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '12px', padding: '0 20px', textAlign: 'center' } },
      avatar ? h('span', { class: 'av h', style: { width: '72px', height: '72px', fontSize: '24px', background: 'var(--accent)', color: 'var(--accent-ink)' } }, avatar) : null,
      h('h1', { class: 'h', style: { fontSize: '28px', marginTop: '4px' } }, title), msg, dots),
    h('div', { class: 'keypad' }, keys,
      h('span'), h('button', { class: 'key', onclick: () => press('0') }, '0'),
      h('button', { class: 'key ghost', 'aria-label': 'Delete last digit', onclick: () => press('del') }, icon('del', 26))),
    footer ?? h('div', { style: { height: '24px' } }));
}

function showLogin(note) {
  S.locked = true;
  const d = S.device;
  gate(pinPad({
    title: `Welcome back, ${d.firstName}`, avatar: d.initials, length: d.pinLength,
    message: note ?? (S.pending ? `Enter your PIN to pay @${S.pending.tag}` : 'Enter your PIN'),
    onDone: async (pin) => {
      try {
        await api('/login', { pin });
      } catch (err) {
        if (err.data?.code === 'LOCKED' || err.data?.code === 'REVOKED' || err.data?.code === 'EXPIRED') {
          setTimeout(() => showActivation(err.message), 900);
        }
        throw err;
      }
      await enterApp();
    },
    footer: h('div', { style: { display: 'flex', justifyContent: 'space-between', padding: '4px 28px calc(24px + env(safe-area-inset-bottom))' } },
      h('button', { class: 'lnk', onclick: () => info('Forgot your PIN?', 'For your safety the bank can’t tell you your PIN. Ask the bank for a new activation code, then set up this device again with a new PIN.', 'Set up again', () => showActivation()) }, 'Forgot PIN?'),
      h('button', { class: 'lnk', onclick: () => info(`Not ${d.firstName}?`, 'This removes the PBOS login from this device. The owner can set it up again with a new activation code from the bank.', 'Remove from this device', async () => { await api('/device/forget', {}); S.device = { ...S.device, enrolled: false }; showActivation(); }) }, `Not ${d.firstName}?`)),
  }));
}

function showActivation(note) {
  S.locked = true;
  const err = h('div', { class: 'err', role: 'alert' }, note ?? '');
  const cif = h('input', { id: 'a-cif', inputmode: 'numeric', autocomplete: 'off', placeholder: '00000001', maxlength: '8' });
  const code = h('input', { id: 'a-code', autocomplete: 'one-time-code', placeholder: 'ABCD-EFGH', maxlength: '9', style: { textTransform: 'uppercase', letterSpacing: '.08em' } });
  const form = h('form', { style: { display: 'flex', flexDirection: 'column', gap: '16px', width: '100%', maxWidth: '380px' }, onsubmit: (e) => {
    e.preventDefault();
    if (!/^\d{1,8}$/.test(cif.value.trim()) || code.value.replace(/[^a-z0-9]/gi, '').length !== 8) { err.textContent = 'Enter your customer number and the 8-character code.'; return; }
    choosePin(cif.value.trim(), code.value);
  } },
    h('label', { class: 'fld', for: 'a-cif' }, 'Customer number (CIF)', h('div', { class: 'fin' }, cif)),
    h('label', { class: 'fld', for: 'a-code' }, 'Activation code', h('div', { class: 'fin' }, code)),
    err,
    h('button', { class: 'pill pri', type: 'submit', style: { width: '100%' } }, 'Continue'));
  gate(h('section', { class: 'gate', 'aria-label': 'Set up PBOS' },
    h('div', { class: 'topbar', style: { padding: 'calc(18px + env(safe-area-inset-top)) 20px 0' } }, h('span', { class: 'h', style: { fontWeight: '800', fontSize: '24px' } }, 'PBOS'), themeBtn()),
    h('div', { style: { flex: '1', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '14px', padding: '0 20px' } },
      h('span', { class: 'av', style: { width: '64px', height: '64px', background: 'var(--accent)', color: 'var(--accent-ink)' } }, icon('phone', 28)),
      h('h1', { class: 'h', style: { fontSize: '28px', textAlign: 'center' } }, 'Set up PBOS on this device'),
      h('p', { class: 'mut', style: { margin: '0 0 8px', textAlign: 'center', maxWidth: '380px' } }, 'The bank gave you an activation code. It works once, for 24 hours. Then you choose a PIN that only works on this device.'),
      S.pending ? pendingNote() : null,
      form)));
  setTimeout(() => cif.focus(), 50);
}

// Opened from a pay link in a browser that isn't set up. On an iPhone that's
// the usual case: links (and NFC stickers) open in Safari, never in the app on
// the home screen, and the two don't share a login.
function pendingNote() {
  const p = S.pending;
  return h('div', { class: 'box', style: { border: '1px solid var(--line)', padding: '14px 16px', maxWidth: '380px', width: '100%', display: 'flex', gap: '12px', alignItems: 'flex-start' } },
    h('span', { class: 'lic', style: { width: '36px', height: '36px', borderRadius: '50%', background: 'var(--soft)', display: 'grid', placeItems: 'center', flex: 'none' } }, icon('qr', 18)),
    h('span', { style: { fontSize: '14px' } },
      h('b', {}, `A link to pay @${p.tag}${p.amountMinor ? ` ${money(p.amountMinor)} BAM` : ''}. `),
      'Is PBOS on your home screen? Open it there and tap Scan. Or set up this browser below.'));
}

function choosePin(cif, code) {
  const len = S.device?.pinLength ?? 4;
  gate(pinPad({
    title: 'Choose a PIN', length: len, message: `${len} digits. Not your birthday, not 1234.`,
    onDone: async (first) => {
      gate(pinPad({
        title: 'Repeat your PIN', length: len, message: 'Once more, to be sure',
        onDone: async (second) => {
          if (second !== first) { setTimeout(() => choosePin(cif, code), 900); throw new Error('The PINs didn’t match. Start again.'); }
          try {
            await api('/activate', { cif, code, pin: first, deviceName: deviceName() });
          } catch (err) {
            setTimeout(() => showActivation(err.message), 900);
            throw err;
          }
          S.device = await api('/device');
          await enterApp();
          toast('This device is set up');
        },
      }));
    },
  }));
}
function deviceName() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Linux';
  const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /Firefox\//.test(ua) ? 'Firefox' : 'Browser';
  const pwa = matchMedia('(display-mode: standalone)').matches ? ' app' : '';
  return `${os} · ${br}${pwa}`;
}

function info(title, text, action, run) {
  openSheet(h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    h('h2', { class: 'h', style: { fontSize: '24px' } }, title),
    h('p', { class: 'mut', style: { margin: '0' } }, text),
    h('div', { style: { display: 'flex', gap: '10px' } },
      h('button', { class: 'pill sec', style: { flex: '1' }, onclick: closeSheet }, 'Close'),
      action ? h('button', { class: 'pill ink', style: { flex: '1' }, onclick: async () => { closeSheet(); await run(); } }, action) : null)), title);
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

async function enterApp() {
  await load();
  S.locked = false;
  closeGate();
  render();
  armIdle();
  if (S.pending) { const p = S.pending; S.pending = null; openSend(p); }
}
async function load() {
  S.home = await api('/home');
  S.activity = null;
}
async function refresh() {
  try {
    await load();
    if (S.tab === 'activity') S.activity = await api('/activity?limit=200');
    render();
  } catch (err) { handle(err); }
}
function handle(err) {
  if (err instanceof SessionEnded) return lock('Your session ended. Enter your PIN.');
  toast(err.message, false);
}
async function lock(note) {
  if (S.locked) return;
  S.locked = true;
  clearTimeout(idleTimer);
  closeSheet();
  await api('/logout', {}).catch(() => {});
  showLogin(note);
}
function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => lock('Locked after 5 minutes without activity'), 5 * 60_000);
}
['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => { if (!S.locked) armIdle(); }, { passive: true }));
// Installed as an app: lock as soon as it goes to the background, like bank apps do.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now();
  else if (!S.locked && matchMedia('(display-mode: standalone)').matches && Date.now() - hiddenAt > 15_000) lock('Locked while PBOS was in the background');
});

// ---------------------------------------------------------------------------
// Sheets (a bottom sheet on the phone, a drawer on desktop)
// ---------------------------------------------------------------------------

function runOnClose() { const f = S.onClose; S.onClose = null; f?.(); }
function openSheet(content, label) {
  runOnClose();
  const sh = $('#sheet');
  sh.setAttribute('aria-label', label ?? 'Details');
  sh.replaceChildren(h('div', { class: 'grab' }), h('div', { style: { display: 'flex', justifyContent: 'flex-end', marginBottom: '-30px' } }, h('button', { class: 'ib', 'aria-label': 'Close', onclick: closeSheet }, icon('x'))), content);
  sh.classList.add('open');
  sh.setAttribute('aria-hidden', 'false');
  $('#scrim').classList.add('open');
  setTimeout(() => sh.querySelector('button:not([aria-label=Close]), input')?.focus(), 350);
}
function closeSheet(instant) {
  runOnClose();
  // instant: when a PIN screen takes over, the sheet must not slide over it
  if (instant === true) {
    for (const el of [$('#sheet'), $('#scrim')]) {
      el.style.transition = 'none';
      requestAnimationFrame(() => requestAnimationFrame(() => { el.style.transition = ''; }));
    }
  }
  $('#sheet').classList.remove('open');
  $('#sheet').setAttribute('aria-hidden', 'true');
  $('#scrim').classList.remove('open');
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function avatarFor(t) {
  if (t.declined) return { bg: 'var(--bad-bg)', fg: 'var(--bad-fg)', ini: icon('ban', 18) };
  if (t.kind === 'card') return { bg: 'var(--deep)', fg: 'var(--accent)', ini: initials(t.title) };
  if (t.kind === 'cash') return { bg: 'var(--soft)', fg: 'var(--ink)', ini: icon('bank', 18) };
  if (t.kind === 'refund') return { bg: 'var(--ok-bg)', fg: 'var(--ok-fg)', ini: icon('refresh', 18) };
  return { bg: 'var(--accent)', fg: 'var(--accent-ink)', ini: initials(t.title) };
}
function txRow(t) {
  const a = avatarFor(t);
  const cls = t.declined || t.reversed ? 'amt void' : t.amount > 0 ? 'amt in' : 'amt';
  return h('button', { class: 'row', onclick: () => openTx(t.txId) },
    h('span', { class: 'av', style: { background: a.bg, color: a.fg } }, a.ini),
    h('span', { style: { flex: '1', minWidth: '0' } }, h('span', { class: 'rt' }, t.title), h('span', { class: `rs ${t.declined ? 'bad' : ''}` }, t.sub)),
    h('span', { style: { textAlign: 'right', flex: 'none' } }, h('span', { class: cls, style: { display: 'block' } }, signed(t.amount)), h('span', { class: 'rs' }, when(t.when))));
}
function statusChip(card) {
  if (!card) return null;
  if (card.cancelled) return h('span', { class: 'chip c-dead' }, card.status === 'EXPIRED' ? 'Expired' : 'Cancelled');
  if (card.bankBlocked) return h('span', { class: 'chip c-bad' }, 'Blocked by bank');
  if (card.frozen) return h('span', { class: 'chip c-frz' }, icon('flake', 14), 'Frozen');
  return h('span', { class: 'chip c-ok' }, 'Active');
}
const currentCard = () => S.home.cards[S.cardIx] ?? S.home.cards[0];

function cardFace(card) {
  return h('div', { class: 'cardwrap' }, h('div', { class: `cardin ${card.frozen ? 'frozen' : ''} ${card.cancelled ? 'dead' : ''}` },
    h('div', { class: 'face' },
      h('div', { class: 'p7', 'aria-hidden': 'true' }, 'P7'),
      h('div', { class: 'in' },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } }, h('span', { class: 'h', style: { fontWeight: '800', fontSize: '22px', letterSpacing: '.02em' } }, 'PBOS'), icon('nfc', 26)),
        h('div', { class: 'chipic', 'aria-hidden': 'true' }),
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' } },
          h('div', {}, h('div', { class: 'mono', style: { fontSize: '18px', letterSpacing: '.12em' } }, `•• ${card.last4}`), h('div', { style: { fontSize: '12px', letterSpacing: '.1em', marginTop: '4px', color: 'var(--card-sub)' } }, card.holder)),
          h('span', { style: { fontSize: '12px', fontWeight: '700', letterSpacing: '.14em' } }, 'DEBIT'))),
      h('div', { class: 'frost' }, h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px' } }, h('span', { class: 'flake', style: { display: 'grid' } }, icon('flake', 42)), h('b', { style: { fontSize: '18px' } }, card.bankBlocked ? 'Blocked' : 'Frozen'))),
      h('div', { class: 'deadov' }, h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px' } }, icon('ban', 40), h('b', { style: { fontSize: '18px' } }, 'Cancelled'))))));
}

async function cardAction(card, what, body) {
  try {
    await api(`/cards/${card.id}/${what}`, body ?? {});
    await load();
    render();
    toast(what === 'freeze' ? 'Card frozen. Taps will be declined.' : what === 'unfreeze' ? 'Card unfrozen. Ready to tap.' : 'Card cancelled');
    return true;
  } catch (err) {
    handle(err);
    return false;
  }
}
function toggleFreeze(card) {
  if (card.bankBlocked) return info('Blocked by the bank', 'The bank blocked this card, so only the bank can unblock it. Get in touch with them.');
  return cardAction(card, card.frozen ? 'unfreeze' : 'freeze');
}

async function copy(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast(text); }
}

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

function homeScreen() {
  const d = S.home;
  const card = currentCard();
  const main = d.accounts[0];
  return h('div', { class: 'stack' },
    h('div', { class: 'topbar' },
      h('div', { class: 'hello' },
        h('button', { class: 'av h', 'aria-label': 'Profile and devices', onclick: openProfile, style: { background: 'var(--deep)', color: 'var(--accent)' } }, d.customer.initials),
        h('div', {}, h('div', { class: 'mut', style: { fontSize: '13px' } }, greeting()), h('div', { style: { fontWeight: '700', fontSize: '17px' } }, d.customer.firstName))),
      h('div', { style: { display: 'flex', gap: '8px' } }, themeBtn(), h('button', { class: 'ib', 'aria-label': 'Lock', onclick: () => lock('Locked') }, icon('lock')))),
    h('div', { class: 'homegrid' },
      h('div', { class: 'stack' },
        h('div', {},
          h('div', { class: 'mut', style: { fontWeight: '500' } }, 'Total balance'),
          h('div', { class: 'h bal' }, money(d.total), ' ', h('small', {}, d.bank?.base_currency ?? 'BAM'), d.total < 0 ? h('span', { class: 'chip c-bad', style: { marginLeft: '10px', verticalAlign: 'middle' } }, 'You owe') : null),
          h('div', { class: 'actions' },
            h('button', { class: 'pill pri', onclick: () => openSend() }, icon('up', 18), 'Send'),
            h('button', { class: 'pill sec', onclick: () => openReceive() }, icon('qr', 18), 'Get paid'),
            h('button', { class: 'pill sec', onclick: () => openScan() }, icon('scan', 18), 'Scan'),
            card ? h('button', { class: 'pill sec', onclick: () => toggleFreeze(card), disabled: card.cancelled }, icon('flake', 18), card.frozen ? 'Unfreeze card' : 'Freeze card') : null,
            main ? h('button', { class: 'pill sec', onclick: () => openAccount(main) }, icon('bank', 18), 'Account details') : null,
            h('button', { class: 'pill sec', onclick: () => go('activity') }, icon('list', 18), 'Activity'))),
        d.tag ? null : h('div', { class: 'box nudge' },
          h('span', { class: 'av h', style: { background: 'var(--accent)', color: 'var(--accent-ink)' } }, icon('at', 20)),
          h('span', { style: { flex: '1', minWidth: '0' } }, h('span', { class: 'rt' }, 'Get your PBOS tag'), h('span', { class: 'rs' }, 'Friends pay you by @name. They see your name, never your account number.')),
          h('button', { class: 'pill ink', style: { minHeight: '40px', padding: '8px 14px' }, onclick: () => openTag() }, 'Choose')),
        h('div', {},
          h('h2', { class: 'h', style: { fontSize: '20px', marginBottom: '12px' } }, 'Accounts'),
          h('div', { class: 'accts' }, d.accounts.map((a) => h('button', { class: 'box acct', style: { border: '0', textAlign: 'left' }, onclick: () => openAccount(a) },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } }, h('span', { class: 'av h', style: { width: '40px', height: '40px', background: 'var(--accent)', color: 'var(--accent-ink)' } }, 'KM'), h('span', { class: 'mut mono', style: { fontSize: '13px' } }, `••${a.number.slice(-4)}`)),
            h('div', {}, h('div', { class: 'mut', style: { fontSize: '14px' } }, `${a.currency} · ${a.title.replace(/^Current Account .*/i, 'Main account')}`), h('div', { class: 'h', style: { fontSize: '26px', fontWeight: '800' } }, `${a.balance < 0 ? '−' : ''}${money(a.balance)}`)))))),
        card ? h('button', { class: 'box', onclick: () => go('card'), style: { display: 'flex', alignItems: 'center', gap: '14px', padding: '14px 16px', border: '0', textAlign: 'left', width: '100%' } },
          h('span', { class: 'mini', 'aria-hidden': 'true' }),
          h('span', { style: { flex: '1', minWidth: '0' } }, h('span', { class: 'rt' }, `Card •• ${card.last4}`), h('span', { class: 'rs' }, card.cancelled ? 'No longer works' : 'Freeze, see details or cancel')),
          statusChip(card), icon('chev', 18)) : null),
      h('div', {},
        h('div', { class: 'sec-h' }, h('h2', { class: 'h' }, 'Recent activity'), h('button', { class: 'lnk', style: { padding: '10px 0' }, onclick: () => go('activity') }, 'See all')),
        h('div', { class: 'box list' }, d.recent.length ? d.recent.map(txRow) : h('div', { class: 'empty' }, 'Nothing yet. Tap your card at the dinner table.')))));
}

function cardScreen() {
  const cards = S.home.cards;
  if (!cards.length) return h('div', { class: 'stack' }, h('h1', { class: 'h', style: { fontSize: '30px' } }, 'Card'), h('div', { class: 'box empty' }, 'You don’t have a card yet. Ask the bank to issue one.'));
  const card = currentCard();
  return h('div', { class: 'stack', style: { gap: '22px' } },
    h('div', { class: 'topbar' }, h('h1', { class: 'h', style: { fontSize: '30px' } }, 'Card'), statusChip(card)),
    cards.length > 1 ? h('div', { class: 'filters' }, cards.map((k, i) => h('button', { class: `fchip ${i === S.cardIx ? 'on' : ''}`, onclick: () => { S.cardIx = i; render(); } }, `•• ${k.last4}`))) : null,
    cardFace(card),
    h('div', { class: 'cardacts' },
      h('button', { class: `rb ${card.frozen ? 'on' : ''}`, 'aria-pressed': String(card.frozen), onclick: () => toggleFreeze(card), disabled: card.cancelled }, h('span', { class: 'ic' }, icon('flake', 22)), card.frozen ? (card.bankBlocked ? 'Blocked' : 'Unfreeze') : 'Freeze'),
      h('button', { class: 'rb', onclick: () => copy(card.account, 'Account number'), disabled: card.cancelled }, h('span', { class: 'ic' }, icon('copy', 22)), 'Copy account'),
      h('button', { class: 'rb', onclick: () => go('activity') }, h('span', { class: 'ic' }, icon('list', 22)), 'Activity'),
      h('button', { class: 'rb warn', onclick: () => openCancel(card), disabled: card.cancelled }, h('span', { class: 'ic' }, icon('ban', 22)), 'Cancel')),
    card.cancelled ? h('div', { class: 'box', style: { padding: '18px', display: 'flex', flexDirection: 'column', gap: '6px' } }, h('b', {}, 'This card no longer works'), h('span', { class: 'mut' }, 'Ask the bank for a replacement to keep paying at the dinner table.')) : null,
    card.bankBlocked ? h('div', { class: 'box', style: { padding: '18px', display: 'flex', flexDirection: 'column', gap: '6px' } }, h('b', {}, 'The bank blocked this card'), h('span', { class: 'mut' }, 'Only the bank can lift this block. Get in touch with them.')) : null,
    h('div', { class: 'box', style: { overflow: 'hidden' } },
      h('div', { class: 'lrow' }, h('span', { class: 'lic' }, icon('nfc')), h('span', { style: { flex: '1' } }, h('span', { class: 'rt' }, 'Contactless tag'), h('span', { class: 'rs mono' }, card.uid ? `RFID ${card.uid}` : 'No tag linked'))),
      h('button', { class: 'lrow', onclick: () => copy(card.account, 'Account number') }, h('span', { class: 'lic' }, icon('bank')), h('span', { style: { flex: '1' } }, h('span', { class: 'rt' }, 'Linked account'), h('span', { class: 'rs mono' }, iban(card.account))), icon('copy', 18)),
      h('div', { class: 'lrow' }, h('span', { class: 'lic' }, icon('cal')), h('span', { style: { flex: '1' } }, h('span', { class: 'rt' }, 'Expires'), h('span', { class: 'rs' }, card.expiryLong))),
      h('button', { class: 'lrow', onclick: () => openCancel(card), disabled: card.cancelled, style: { color: 'var(--neg)' } }, h('span', { class: 'lic', style: { background: 'var(--neg-soft)' } }, icon('ban')), h('span', { style: { flex: '1' } }, h('span', { class: 'rt' }, 'Cancel card'), h('span', { class: 'rs' }, 'Lost, stolen or not needed')), icon('chev', 18))));
}

const FILTERS = [['all', 'All'], ['card', 'Card'], ['transfer', 'Transfers'], ['cash', 'Cash'], ['declined', 'Declined']];
function activityScreen() {
  if (!S.activity) {
    api('/activity?limit=200').then((a) => { S.activity = a; render(); }).catch(handle);
    return h('div', { class: 'stack' }, h('h1', { class: 'h', style: { fontSize: '30px' } }, 'Activity'), h('div', { class: 'box empty' }, h('span', { class: 'spin', style: { display: 'inline-block' } })));
  }
  const q = S.search.trim().toLowerCase();
  const list = S.activity.filter((t) => (S.filter === 'all' || (S.filter === 'declined' ? t.declined : t.kind === S.filter && !t.declined))
    && (!q || `${t.title} ${t.sub} ${money(t.amount)}`.toLowerCase().includes(q)));
  const groups = [];
  for (const t of list) {
    const k = dayLabel(t.when);
    const g = groups.at(-1);
    if (g?.k === k) g.items.push(t); else groups.push({ k, items: [t] });
  }
  const search = h('input', { 'aria-label': 'Search activity', placeholder: 'Search', value: S.search, oninput: (e) => { S.search = e.target.value; const pos = e.target.selectionStart; render(); const el = $('.search input'); el?.focus(); el?.setSelectionRange(pos, pos); } });
  return h('div', { class: 'stack', style: { gap: '16px' } },
    h('h1', { class: 'h', style: { fontSize: '30px' } }, 'Activity'),
    h('label', { class: 'search' }, icon('search'), search),
    h('div', { class: 'filters' }, FILTERS.map(([k, l]) => h('button', { class: `fchip ${S.filter === k ? 'on' : ''}`, onclick: () => { S.filter = k; render(); } }, l))),
    groups.length ? groups.map((g) => [h('div', { class: 'mut dayh' }, `${g.k} · ${g.items.length}`), h('div', { class: 'box list' }, g.items.map(txRow))]) : h('div', { class: 'box empty' }, 'Nothing matches.'));
}

// ---------------------------------------------------------------------------
// Sheets: transaction, account, cancel card, profile
// ---------------------------------------------------------------------------

async function openTx(id) {
  let t;
  try { t = await api(`/tx/${id}`); } catch (err) { return handle(err); }
  const a = avatarFor(t);
  const verb = t.declined ? 'Declined' : t.kind === 'refund' ? 'Refund' : t.amount > 0 ? 'You received' : 'You paid';
  const chip = t.declined ? h('span', { class: 'chip c-bad' }, 'Declined') : t.reversed ? h('span', { class: 'chip c-dead' }, 'Reversed') : h('span', { class: 'chip c-ok' }, 'Completed');
  const kv = (k, v, mono) => (v ? h('div', { class: 'kv' }, h('span', {}, k), h('span', { class: mono ? 'mono' : '' }, v)) : null);
  openSheet(h('div', {},
    h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px', textAlign: 'center' } },
      h('span', { class: 'av h', style: { width: '64px', height: '64px', fontSize: '20px', background: a.bg, color: a.fg } }, a.ini),
      h('div', { class: 'mut', style: { marginTop: '6px' } }, verb),
      h('div', { class: 'h', style: { fontSize: '38px', fontWeight: '800', lineHeight: '1.1', textDecoration: t.declined || t.reversed ? 'line-through' : 'none' } }, `${signed(t.amount)} BAM`),
      h('div', { style: { fontWeight: '600' } }, t.title),
      chip),
    h('div', { style: { marginTop: '14px' } },
      kv('Date', new Date(t.when).toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })),
      kv('Reason', t.note),
      kv('PBOS tag', t.tag ? `@${t.tag}` : null),
      kv('Method', t.method), kv('Handled by', t.by), kv('Card', t.card), t.by ? null : kv('Terminal', t.terminal, true), kv('Reference', t.reference, true), kv('Auth code', t.auth, true),
      t.declined ? kv('Why', t.sub.replace(/^Declined · /, '')) : null,
      t.balanceAfter !== null && t.balanceAfter !== undefined ? kv('Balance after', `${Number(t.balanceAfter) < 0 ? '−' : ''}${money(t.balanceAfter)} BAM`) : null)), 'Transaction details');
}

function openAccount(a) {
  openSheet(h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    h('h2', { class: 'h', style: { fontSize: '24px', marginBottom: '8px' } }, 'Account details'),
    h('div', { class: 'kv' }, h('span', {}, 'Account holder'), h('span', {}, `${S.home.customer.firstName} ${S.home.customer.lastName}`)),
    h('div', { class: 'kv' }, h('span', {}, 'Account number'), h('span', { class: 'mono' }, iban(a.number))),
    h('div', { class: 'kv' }, h('span', {}, 'Bank'), h('span', {}, `${S.home.bank.name} · ${S.home.bank.bank_code}`)),
    h('div', { class: 'kv' }, h('span', {}, 'Customer number'), h('span', { class: 'mono' }, S.home.customer.cif)),
    h('div', { class: 'kv' }, h('span', {}, 'Balance'), h('span', {}, `${a.balance < 0 ? '−' : ''}${money(a.balance)} ${a.currency}`)),
    h('button', { class: 'pill pri', style: { marginTop: '16px' }, onclick: () => copy(a.number, 'Account number') }, icon('copy', 18), 'Copy account number')), 'Account details');
}

function openCancel(card) {
  let reason = null;
  const REASONS = [['LOST', 'I lost it', 'Cancel it so nobody can use it'], ['STOLEN', 'It was stolen', 'Cancel it and tell the bank'], ['DAMAGED', 'It’s damaged', 'It doesn’t work any more'], ['UNNEEDED', 'I don’t need it', 'Close it for good']];
  const step1 = () => h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    h('h2', { class: 'h', style: { fontSize: '26px' } }, `Cancel card •• ${card.last4}?`),
    h('p', { class: 'mut', style: { margin: '0' } }, 'Tell us why. If you just can’t find it, freeze it instead. You can unfreeze it any time.'),
    h('div', { role: 'radiogroup', 'aria-label': 'Reason', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      REASONS.map(([k, l, s]) => h('button', { class: `opt ${reason === k ? 'on' : ''}`, role: 'radio', 'aria-checked': String(reason === k), onclick: () => { reason = k; show(step1); } },
        h('span', { class: 'radio' }), h('span', { style: { flex: '1' } }, h('span', { class: 'rt' }, l), h('span', { class: 'rs' }, s))))),
    h('div', { style: { display: 'flex', gap: '10px' } },
      h('button', { class: 'pill sec', style: { flex: '1' }, disabled: card.frozen, onclick: async () => { closeSheet(); await cardAction(card, 'freeze'); } }, icon('flake', 18), 'Freeze instead'),
      h('button', { class: 'pill ink', style: { flex: '1' }, disabled: !reason, onclick: () => show(step2) }, 'Continue')));
  const step2 = () => h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px', alignItems: 'flex-start' } },
    h('span', { class: 'av', style: { width: '56px', height: '56px', background: 'var(--neg-soft)', color: 'var(--neg)' } }, icon('warn', 26)),
    h('h2', { class: 'h', style: { fontSize: '26px' } }, 'This can’t be undone'),
    h('p', { class: 'mut', style: { margin: '0' } }, `Card •• ${card.last4} stops working straight away. Taps at the dinner table will be declined.`),
    h('div', { class: 'box', style: { background: 'var(--ok-bg)', color: 'var(--ok-fg)', padding: '12px 14px', fontWeight: '600', width: '100%' } }, 'Your money stays safe in your account.'),
    h('button', { class: 'pill red', style: { width: '100%' }, onclick: async (e) => { e.currentTarget.disabled = true; if (await cardAction(card, 'cancel', { reason })) show(step3); else closeSheet(); } }, 'Cancel my card'),
    h('button', { class: 'pill sec', style: { width: '100%' }, onclick: () => show(step1) }, 'Go back'));
  const step3 = () => h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px', alignItems: 'center', textAlign: 'center' } },
    h('span', { class: 'av pop', style: { width: '64px', height: '64px', background: 'var(--accent)', color: 'var(--accent-ink)' } }, icon('check', 30)),
    h('h2', { class: 'h', style: { fontSize: '26px' } }, 'Card cancelled'),
    h('p', { class: 'mut', style: { margin: '0' } }, 'Ask the bank for a replacement card when you need one.'),
    h('button', { class: 'pill ink', style: { width: '100%' }, onclick: closeSheet }, 'Done'));
  const show = (step) => openSheet(step(), 'Cancel card');
  show(step1);
}

// ---------------------------------------------------------------------------
// Paying friends: your tag, and Send
//
//   Send -> who (recent people, or type a tag; the bank answers with the
//   name: confirmation of payee) -> amount and note -> PIN (approves this
//   amount to this person) -> sent.
//   The app makes one key per payment; a retry after "we couldn't reach the
//   bank" sends the same key, so it can never pay twice.
// ---------------------------------------------------------------------------

const toMinor = (s) => { const v = String(s ?? '').trim().replace(',', '.'); return /^\d{1,9}(\.\d{1,2})?$/.test(v) ? Math.round(Number(v) * 100) : 0; };
const TINTS = ['#CFE3D6', '#F6D8C3', '#D7DDF5', '#EFE3B0', '#E8D3EE', '#CDE8EC'];
const tint = (t) => TINTS[[...String(t)].reduce((a, ch) => a + ch.charCodeAt(0), 0) % TINTS.length];
const personAv = (p, size) => h('span', { class: 'av h', style: { background: tint(p.tag), color: '#0A0A0A', ...(size ? { width: `${size}px`, height: `${size}px` } : {}) } }, p.initials);

async function openTag() {
  let data;
  try { data = await api('/tag'); } catch (err) { return handle(err); }
  const err = h('div', { class: 'err', role: 'alert' });
  const input = h('input', { id: 't-tag', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: '21', value: data.tag ?? data.suggestion ?? '', 'aria-describedby': 't-help' });
  const save = h('button', { class: 'pill pri', type: 'submit', style: { flex: '1' } }, data.tag ? 'Save' : 'Get this tag');
  openSheet(h('form', { style: { display: 'flex', flexDirection: 'column', gap: '14px' }, onsubmit: async (e) => {
    e.preventDefault();
    const t = normTag(input.value);
    if (!TAG_RE.test(t)) { err.textContent = 'Use 3 to 20 letters, numbers, dots or underscores, starting and ending with a letter or number.'; return; }
    if (t === data.tag) { closeSheet(); return; }
    save.disabled = true;
    try {
      await api('/tag', { tag: t });
      await load();
      render();
      closeSheet();
      toast(`You’re @${t} now`);
    } catch (e2) {
      if (e2 instanceof SessionEnded) return handle(e2);
      err.textContent = e2.message;
      save.disabled = false;
    }
  } },
    h('h2', { class: 'h', style: { fontSize: '26px' } }, data.tag ? 'Your PBOS tag' : 'Choose your tag'),
    h('p', { class: 'mut', id: 't-help', style: { margin: '0' } }, 'Friends pay you by your tag. They see your name, never your account number.'),
    h('label', { class: 'fld', for: 't-tag' }, 'Tag', h('div', { class: 'fin' }, h('span', { class: 'h', style: { fontWeight: '800', fontSize: '18px' } }, '@'), input)),
    h('div', { class: 'mut', style: { fontSize: '13px', marginTop: '-6px' } }, '3 to 20 letters, numbers, dots or underscores.'),
    err,
    h('div', { style: { display: 'flex', gap: '10px' } },
      data.tag ? h('button', { type: 'button', class: 'pill sec', style: { flex: '1' }, onclick: () => info(`Remove @${data.tag}?`, `Friends can’t pay you by tag until you choose a new one. Nobody else can take @${data.tag} for 90 days.`, 'Remove tag', async () => {
        try { await api('/tag', { release: true }); await load(); render(); toast('Tag removed'); } catch (e3) { handle(e3); }
      }) }, 'Remove') : null,
      save)), 'Your tag');
  setTimeout(() => { input.focus(); input.select(); }, 360);
}

/** prefill: { tag, amountMinor, note } from a pay link or a scanned code */
function openSend(prefill) {
  const st = { payee: null, amount: prefill?.amountMinor ? minorToAmount(prefill.amountMinor) : '', note: prefill?.note ?? '', key: null, recent: null, done: null,
    fromLink: Boolean(prefill), autoTag: prefill?.tag ?? null };
  const show = (step) => openSheet(step(), 'Send money');
  const backBtn = (to) => h('button', { type: 'button', class: 'ib', 'aria-label': 'Back', onclick: () => show(to) }, icon('back'));

  const who = () => {
    const err = h('div', { class: 'err', role: 'alert' });
    const input = h('input', { id: 's-to', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: 'their tag', maxlength: '21', value: st.autoTag ?? '' });
    const find = async (tag) => {
      const t = normTag(tag);
      if (!TAG_RE.test(t)) { err.textContent = 'Type your friend’s tag, like @adnan.'; return; }
      err.textContent = '';
      try {
        const p = await api(`/payees/${encodeURIComponent(t)}`);
        if (p.self) { err.textContent = st.fromLink ? 'That’s your own pay link: show it to a friend so they can pay you.' : 'That’s your own tag.'; return; }
        if (st.payee?.tag !== p.tag) st.key = null;
        st.payee = p;
        show(amountStep);
      } catch (e) {
        if (e instanceof SessionEnded) return handle(e);
        err.textContent = e.message;
      }
    };
    // From a pay link: look the tag up straight away (the bank still confirms the name).
    if (st.autoTag) { const t = st.autoTag; st.autoTag = null; setTimeout(() => find(t), 0); }
    const people = h('div', { class: 'people' }, h('span', { class: 'mut', style: { fontSize: '14px' } }, 'Loading…'));
    (async () => {
      try {
        st.recent ??= await api('/payees/recent');
        people.replaceChildren(...(st.recent.length
          ? st.recent.map((p) => h('button', { type: 'button', class: 'rcp', onclick: () => find(p.tag) }, personAv(p), p.firstName))
          : [h('span', { class: 'mut', style: { fontSize: '14px' } }, 'People you pay will show up here.')]));
      } catch (e) {
        if (e instanceof SessionEnded) handle(e); else people.replaceChildren();
      }
    })();
    return h('form', { style: { display: 'flex', flexDirection: 'column', gap: '18px' }, onsubmit: (e) => { e.preventDefault(); find(input.value); } },
      h('h2', { class: 'h', style: { fontSize: '26px' } }, 'Send money'),
      h('div', {}, h('div', { class: 'mut', style: { fontWeight: '600', marginBottom: '10px' } }, 'Recent'), people),
      h('button', { type: 'button', class: 'lrow box', style: { border: '1px solid var(--line)' }, onclick: () => openScan() },
        h('span', { class: 'lic' }, icon('scan')),
        h('span', { style: { flex: '1', minWidth: '0' } }, h('span', { class: 'rt' }, 'Scan a code'), h('span', { class: 'rs' }, 'A friend’s PBOS QR code')),
        icon('chev', 18)),
      h('label', { class: 'fld', for: 's-to' }, 'Find a friend by tag',
        h('div', { class: 'fin' }, h('span', { class: 'h', style: { fontWeight: '800', fontSize: '18px' } }, '@'), input,
          h('button', { class: 'ib', type: 'submit', 'aria-label': 'Find', style: { width: '36px', height: '36px' } }, icon('search', 18)))),
      err,
      S.home.tag ? null : h('div', { class: 'box nudge', style: { border: '1px solid var(--line)' } },
        h('span', { style: { flex: '1', minWidth: '0' } }, h('span', { class: 'rt' }, 'You don’t have a tag yet'), h('span', { class: 'rs' }, 'Get one so friends can pay you back.')),
        h('button', { type: 'button', class: 'pill sec', style: { minHeight: '40px', padding: '8px 14px' }, onclick: openTag }, 'Choose')));
  };

  const amountStep = () => {
    const p = st.payee;
    const main = S.home.accounts.find((a) => a.status === 'ACTIVE') ?? S.home.accounts[0];
    const L = S.home.limits ?? {};
    const err = h('div', { class: 'err', role: 'alert' });
    const amt = h('input', { id: 's-amt', class: 'amtin', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: st.amount });
    const note = h('input', { id: 's-note', maxlength: '100', autocomplete: 'off', placeholder: 'Pizza, cinema, rent…', value: st.note });
    const send = h('button', { class: 'pill pri', type: 'submit', style: { width: '100%' } });
    const sync = () => { const m = toMinor(amt.value); send.disabled = !m; send.replaceChildren(icon('up', 18), m ? `Send ${money(m)} BAM` : 'Enter an amount'); };
    amt.addEventListener('input', sync);
    sync();
    const limits = [L.perPayment ? `Up to ${money(L.perPayment)} per payment` : null, L.leftToday !== null && L.leftToday !== undefined ? `${money(L.leftToday)} left today` : null].filter(Boolean).join(' · ');
    setTimeout(() => amt.focus(), 360);
    return h('form', { style: { display: 'flex', flexDirection: 'column', gap: '18px' }, onsubmit: (e) => {
      e.preventDefault();
      const m = toMinor(amt.value);
      if (!m) { err.textContent = 'Enter an amount, like 12.50.'; return; }
      if (main && m > main.balance) { err.textContent = `You have ${money(Math.max(0, main.balance))} BAM.`; return; }
      if (L.perPayment && m > L.perPayment) { err.textContent = `You can send up to ${money(L.perPayment)} BAM in one payment.`; return; }
      if (L.leftToday !== null && L.leftToday !== undefined && m > L.leftToday) { err.textContent = `You can send ${money(L.leftToday)} BAM more today.`; return; }
      // A different amount or note is a different payment: it gets a new key.
      if (m !== toMinor(st.amount) || note.value.trim() !== st.note) st.key = null;
      st.amount = amt.value;
      st.note = note.value.trim();
      confirm();
    } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', paddingRight: '52px' } },
        backBtn(who), personAv(p),
        h('div', { style: { flex: '1', minWidth: '0' } }, h('div', { class: 'rt' }, p.name), h('div', { class: 'rs' }, `@${p.tag}`))),
      h('span', { class: 'chip c-ok', style: { alignSelf: 'flex-start', marginTop: '-8px' } }, icon('check', 14), 'The bank confirmed this name'),
      st.fromLink ? h('div', { class: 'mut', style: { fontSize: '13px', marginTop: '-8px' } }, 'Filled in from a pay link. Check the name and the amount before you send.') : null,
      h('div', {},
        h('label', { for: 's-amt', class: 'mut', style: { fontWeight: '600' } }, 'Amount'),
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '8px' } }, amt, h('span', { class: 'h', style: { fontSize: '22px', fontWeight: '800' } }, 'BAM')),
        h('div', { class: 'mut', style: { fontSize: '13px', marginTop: '6px' } }, main ? `From ${main.title.replace(/^Current Account .*/i, 'Main account')} · ${money(Math.max(0, main.balance))} BAM available` : ''),
        limits ? h('div', { class: 'mut', style: { fontSize: '13px' } }, limits) : null),
      h('label', { class: 'fld', for: 's-note' }, 'What’s it for? (optional)', h('div', { class: 'fin' }, note)),
      err, send);
  };

  const confirm = () => {
    const p = st.payee;
    const m = toMinor(st.amount);
    st.key ??= crypto.randomUUID();
    closeSheet(true);
    gate(pinPad({
      title: `Send ${money(m)} BAM`, avatar: p.initials, length: S.device?.pinLength ?? 4,
      message: `to ${p.name} (@${p.tag})${st.note ? `, for “${st.note}”` : ''}. Enter your PIN to approve.`,
      onDone: async (pin) => {
        let r;
        try {
          r = await api('/payments', { key: st.key, to: p.tag, amount: m, note: st.note, pin });
        } catch (e) {
          if (e instanceof SessionEnded) { closeGate(); return handle(e); }
          if (e.data?.code === 'WRONG_PIN') throw e;
          closeGate();
          if (e.data?.code === 'LOCKED') return lock(e.message);
          return show(() => failed(e));
        }
        closeGate();
        st.done = r;
        try { await load(); render(); } catch { /* the payment went through; the screen catches up later */ }
        show(done);
      },
      footer: h('div', { style: { display: 'flex', justifyContent: 'center', padding: '4px 28px calc(24px + env(safe-area-inset-bottom))' } },
        h('button', { class: 'lnk', onclick: () => { closeGate(); show(amountStep); } }, 'Cancel')),
    }));
  };

  const failed = (e) => {
    const unknown = e.data?.code === 'UNKNOWN';
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px', alignItems: 'center', textAlign: 'center', paddingTop: '8px' } },
      h('span', { class: 'av', style: { width: '64px', height: '64px', background: 'var(--neg-soft)', color: 'var(--neg)' } }, icon('warn', 28)),
      h('h2', { class: 'h', style: { fontSize: '24px' } }, unknown ? 'We’re not sure it went through' : 'Payment not sent'),
      h('p', { class: 'mut', style: { margin: '0' } }, e.message),
      unknown
        ? h('button', { class: 'pill pri', style: { width: '100%' }, onclick: confirm }, 'Try again')
        : h('button', { class: 'pill pri', style: { width: '100%' }, onclick: () => { st.key = null; show(amountStep); } }, 'Change the payment'),
      h('button', { class: 'pill sec', style: { width: '100%' }, onclick: closeSheet }, 'Close'));
  };

  const done = () => {
    const r = st.done;
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px', alignItems: 'center', textAlign: 'center', paddingTop: '8px' } },
      h('span', { class: 'av pop', style: { width: '72px', height: '72px', background: 'var(--accent)', color: 'var(--accent-ink)' } }, icon('check', 32)),
      h('h2', { class: 'h', style: { fontSize: '26px' } }, `${money(r.amount)} BAM sent to ${r.to.firstName}`),
      h('p', { class: 'mut', style: { margin: '0' } }, `It’s already in ${r.to.firstName}’s PBOS account. No fees between friends.`),
      r.txId ? h('button', { class: 'pill sec', style: { width: '100%' }, onclick: () => openTx(r.txId) }, 'See details') : null,
      h('button', { class: 'pill ink', style: { width: '100%' }, onclick: closeSheet }, 'Done'));
  };

  show(who);
}

// ---------------------------------------------------------------------------
// Get paid and Scan: QR codes, pay links, NFC stickers
//
// A PBOS code is just a pay link (paylink.js) drawn as a QR code. Scanning it
// in the app, opening it from a message, or tapping an NFC sticker holding it
// all end in the same place: Send, pre-filled, still behind the bank's name
// check and the PIN. The two QR libraries load only when needed.
// ---------------------------------------------------------------------------

let qrLib = null;
async function qrSvg(text, px = 232) {
  qrLib ??= (await import('/vendor/qrcode.mjs')).default;
  const qr = qrLib(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount(), quiet = 4, size = n + quiet * 2;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + quiet} ${r + quiet}h1v1h-1z`;
  // Always dark on white, also in dark mode: cameras read that best.
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${px}" height="${px}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#0A0A0A"/></svg>`;
}

let jsQRp = null;
const loadJsQR = () => jsQRp ??= new Promise((ok, no) => {
  if (window.jsQR) return ok(window.jsQR);
  const sc = document.createElement('script');
  sc.src = '/vendor/jsqr.js';
  sc.onload = () => ok(window.jsQR);
  sc.onerror = () => { jsQRp = null; no(new Error('The scanner didn’t load. Check your connection.')); };
  document.head.append(sc);
});

async function openReceive() {
  if (!S.home.tag) { toast('Choose a tag first: your code is your tag'); return openTag(); }
  const tag = S.home.tag, c = S.home.customer;
  const box = h('div', { class: 'qrbox' });
  const err = h('div', { class: 'err', role: 'alert', style: { minHeight: '0' } });
  const amt = h('input', { id: 'r-amt', inputmode: 'decimal', autocomplete: 'off', placeholder: 'Any' });
  const note = h('input', { id: 'r-note', maxlength: '100', autocomplete: 'off', placeholder: 'Pizza, cinema…' });
  const linkTxt = h('div', { class: 'mono qrlink' });
  const ask = h('div', { class: 'h', style: { fontSize: '18px', fontWeight: '800' } }, `@${tag}`);
  let link = '';
  const draw = async () => {
    const raw = amt.value.trim();
    const m = toMinor(raw);
    err.textContent = raw && !m ? 'That isn’t an amount, so the code leaves it out.' : '';
    link = buildPayLink(location.origin, { tag, amountMinor: m, note: note.value });
    // shown decoded (Ćevapi, not %C4%86evapi); the link itself stays ASCII
    let shown = link;
    try { shown = decodeURIComponent(link.replaceAll('+', ' ')); } catch { /* keep it encoded */ }
    linkTxt.textContent = shown.replace(/^https?:\/\//, '');
    ask.textContent = m ? `@${tag} · ${money(m)} BAM` : `@${tag}`;
    try { box.innerHTML = await qrSvg(link); } catch { box.textContent = 'Couldn’t draw the code. Use the link below.'; }
  };
  let t = 0;
  const later = () => { clearTimeout(t); t = setTimeout(draw, 180); };
  amt.addEventListener('input', later);
  note.addEventListener('input', later);
  const share = async () => {
    if (!navigator.share) return copy(link, 'Pay link');
    try { await navigator.share({ title: 'Pay me with PBOS', text: `Pay ${c.firstName} (@${tag}) with PBOS`, url: link }); } catch { /* cancelled */ }
  };
  const writeSticker = async () => {
    try {
      const w = new window.NDEFReader();
      toast('Hold an NFC sticker to the back of your phone');
      await w.write({ records: [{ recordType: 'url', data: link }] });
      toast('Sticker written. Any phone that taps it can pay you.');
    } catch (e) {
      toast(e.name === 'NotAllowedError' ? 'PBOS wasn’t allowed to use NFC' : `Couldn’t write the sticker: ${e.message}`, false);
    }
  };
  openSheet(h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    h('h2', { class: 'h', style: { fontSize: '26px' } }, 'Get paid'),
    h('p', { class: 'mut', style: { margin: '0' } }, 'Friends scan this in PBOS. They see your name, and approve with their PIN.'),
    h('div', { class: 'qrcard' }, box, ask, h('div', { class: 'mut', style: { fontSize: '14px' } }, `${c.firstName} ${c.lastName}`)),
    h('div', { style: { display: 'flex', gap: '10px' } },
      h('label', { class: 'fld', for: 'r-amt', style: { flex: '1', minWidth: '0' } }, 'Amount (optional)', h('div', { class: 'fin' }, amt, h('span', { class: 'mut', style: { fontWeight: '600' } }, 'BAM'))),
      h('label', { class: 'fld', for: 'r-note', style: { flex: '1.3', minWidth: '0' } }, 'For (optional)', h('div', { class: 'fin' }, note))),
    err,
    linkTxt,
    h('div', { style: { display: 'flex', gap: '10px' } },
      h('button', { class: 'pill pri', style: { flex: '1' }, onclick: share }, icon('share', 18), navigator.share ? 'Share link' : 'Copy link'),
      navigator.share ? h('button', { class: 'pill sec', style: { flex: '1' }, onclick: () => copy(link, 'Pay link') }, icon('copy', 18), 'Copy') : null),
    'NDEFReader' in window
      ? h('button', { class: 'lrow box', style: { border: '1px solid var(--line)' }, onclick: writeSticker },
        h('span', { class: 'lic' }, icon('nfc')),
        h('span', { style: { flex: '1', minWidth: '0' } }, h('span', { class: 'rt' }, 'Write to an NFC sticker'), h('span', { class: 'rs' }, 'Then any phone that taps it opens this link')),
        icon('chev', 18))
      : h('p', { class: 'mut', style: { margin: '0', fontSize: '13px', display: 'flex', gap: '10px', alignItems: 'flex-start' } }, icon('nfc', 18),
        h('span', {}, 'Want a tap-to-pay sticker? Write this link to an NTAG sticker with an app like NFC Tools. Any iPhone or Android phone opens it with a tap.'))), 'Get paid');
  await draw();
}

async function openScan() {
  const msg = h('div', { class: 'mut', role: 'status', style: { fontWeight: '600', textAlign: 'center', minHeight: '22px' } }, 'Starting the camera…');
  const video = h('video', { class: 'scanvid', playsinline: true, autoplay: true, muted: true, 'aria-label': 'Camera' });
  video.muted = true; // the property, not just the attribute: iOS only autoplays muted video
  const file = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' } });
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let jsQR = null, stream = null, timer = 0, stopped = false;
  const say = (text, bad = false) => { msg.textContent = text; msg.style.color = bad ? 'var(--neg)' : ''; };
  const stop = () => { stopped = true; clearTimeout(timer); stream?.getTracks().forEach((tr) => tr.stop()); stream = null; };
  const decode = (src, w, ht) => {
    const k = Math.min(1, 720 / Math.max(w, ht));
    canvas.width = Math.round(w * k); canvas.height = Math.round(ht * k);
    ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' })?.data ?? null;
  };
  const found = (text) => {
    const p = parsePayLink(text, location.origin);
    if (!p) { say('That code isn’t a PBOS pay link.', true); return false; }
    stop();
    navigator.vibrate?.(30);
    openSend(p);
    return true;
  };
  const tick = () => {
    if (stopped) return;
    if (video.readyState >= 2 && video.videoWidth) { const t = decode(video, video.videoWidth, video.videoHeight); if (t && found(t)) return; }
    timer = setTimeout(tick, 160);
  };
  file.addEventListener('change', async () => {
    const f = file.files?.[0];
    file.value = '';
    if (!f) return;
    try {
      jsQR ??= await loadJsQR();
      const bmp = await createImageBitmap(f);
      const t = decode(bmp, bmp.width, bmp.height);
      if (!t) return say('No QR code found in that photo.', true);
      found(t);
    } catch (e) { say(e.message || 'Couldn’t read that photo.', true); }
  });
  openSheet(h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    h('h2', { class: 'h', style: { fontSize: '26px' } }, 'Scan to pay'),
    h('div', { class: 'scanbox' }, video, h('span', { class: 'scanframe', 'aria-hidden': 'true' })),
    msg,
    h('div', { style: { display: 'flex', gap: '10px' } },
      h('button', { class: 'pill sec', style: { flex: '1' }, onclick: () => file.click() }, icon('image', 18), 'From a photo'),
      h('button', { class: 'pill sec', style: { flex: '1' }, onclick: () => openSend() }, icon('at', 18), 'Type a tag')),
    file), 'Scan to pay');
  S.onClose = stop;
  try { jsQR = await loadJsQR(); } catch (e) { return say(e.message, true); }
  if (stopped) return;
  if (!navigator.mediaDevices?.getUserMedia) return say('The camera isn’t available here. Use a photo of the code instead.', true);
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    if (stopped) { stream.getTracks().forEach((tr) => tr.stop()); return; }
    video.srcObject = stream;
    await video.play().catch(() => {});
    say('Point the camera at a friend’s PBOS code');
    tick();
  } catch (e) {
    say(e.name === 'NotAllowedError' ? 'PBOS may not use the camera. Allow it in your settings, or use a photo of the code.' : 'No camera found. Use a photo of the code instead.', true);
  }
}

async function openProfile() {
  let devices = [];
  try { devices = await api('/devices'); } catch (err) { return handle(err); }
  const c = S.home.customer;
  openSheet(h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '14px' } },
      h('span', { class: 'av h', style: { width: '56px', height: '56px', fontSize: '18px', background: 'var(--deep)', color: 'var(--accent)' } }, c.initials),
      h('div', {}, h('div', { class: 'h', style: { fontSize: '22px', fontWeight: '800' } }, `${c.firstName} ${c.lastName}`), h('div', { class: 'mut mono' }, `CIF ${c.cif}`))),
    h('button', { class: 'lrow box', style: { border: '1px solid var(--line)' }, onclick: () => openTag() },
      h('span', { class: 'lic' }, icon('at')),
      h('span', { style: { flex: '1', minWidth: '0' } }, h('span', { class: 'rt' }, S.home.tag ? `@${S.home.tag}` : 'Choose your tag'), h('span', { class: 'rs' }, S.home.tag ? 'Your PBOS tag: friends pay you with it' : 'So friends can pay you by @name')),
      icon('chev', 18)),
    S.home.tag ? h('button', { class: 'lrow box', style: { border: '1px solid var(--line)' }, onclick: () => openReceive() },
      h('span', { class: 'lic' }, icon('qr')),
      h('span', { style: { flex: '1', minWidth: '0' } }, h('span', { class: 'rt' }, 'Your QR code'), h('span', { class: 'rs' }, 'Pay link, share, NFC sticker')),
      icon('chev', 18)) : null,
    h('h3', { class: 'h', style: { fontSize: '18px', marginTop: '6px' } }, 'Devices with PBOS'),
    h('div', { class: 'box', style: { border: '1px solid var(--line)' } }, devices.map((d) => h('div', { class: 'lrow' },
      h('span', { class: 'lic' }, icon('phone')),
      h('span', { style: { flex: '1', minWidth: '0' } }, h('span', { class: 'rt' }, d.name, d.current ? h('span', { class: 'chip c-ok', style: { marginLeft: '8px' } }, 'This device') : null),
        h('span', { class: 'rs' }, `Last login ${d.last_login_at ? when(d.last_login_at) : 'never'} · set up ${new Date(d.enrolled_at).toLocaleDateString('en-GB')}`)),
      d.current ? null : h('button', { class: 'pill sec', style: { minHeight: '36px', padding: '6px 12px' }, onclick: async () => { await api(`/devices/${d.device_id}/revoke`, {}).catch(handle); toast('Device signed out'); openProfile(); } }, 'Sign out')))),
    h('p', { class: 'mut', style: { margin: '0', fontSize: '13px' } }, 'You stay logged in for 5 minutes without activity, 30 minutes at most. This device stays set up for 90 days after your last login.'),
    h('div', { style: { display: 'flex', gap: '10px' } },
      h('button', { class: 'pill ink', style: { flex: '1' }, onclick: () => lock('Locked') }, icon('lock', 18), 'Lock now'),
      h('button', { class: 'pill sec', style: { flex: '1', color: 'var(--neg)' }, onclick: () => info('Remove PBOS from this device?', 'You will need a new activation code from the bank to use PBOS here again.', 'Remove', async () => { await api('/device/forget', {}); S.device = { ...S.device, enrolled: false }; S.locked = true; showActivation(); }) }, 'Remove device'))), 'Profile');
}

// ---------------------------------------------------------------------------
// Shell and router
// ---------------------------------------------------------------------------

const TABS = [['home', 'Home', 'home'], ['card', 'Card', 'card'], ['activity', 'Activity', 'list']];
function go(tab) {
  S.tab = tab;
  history.replaceState(null, '', `#${tab}`);
  if (tab === 'activity') S.activity = null;
  closeSheet();
  render();
  window.scrollTo(0, 0);
}

function render() {
  if (!S.home) return;
  const screen = S.tab === 'card' ? cardScreen() : S.tab === 'activity' ? activityScreen() : homeScreen();
  const c = S.home.customer;
  $('#app').replaceChildren(h('div', { class: 'shell' },
    h('aside', { class: 'side' },
      h('div', { style: { padding: '0 10px 22px' } }, h('div', { class: 'h', style: { fontWeight: '800', fontSize: '30px', lineHeight: '1' } }, 'PBOS'), h('div', { class: 'mut', style: { fontSize: '13px', marginTop: '4px' } }, 'friend bank, open source')),
      h('nav', { 'aria-label': 'Main', style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        TABS.map(([k, l, i]) => h('button', { class: `nav ${S.tab === k ? 'on' : ''}`, 'aria-current': S.tab === k ? 'page' : null, onclick: () => go(k) }, icon(i), l))),
      h('button', { class: 'pill pri', style: { marginTop: '14px' }, onclick: () => openSend() }, icon('up', 18), 'Send money'),
      h('button', { class: 'pill sec', style: { marginTop: '8px' }, onclick: () => openReceive() }, icon('qr', 18), 'Get paid'),
      h('div', { style: { flex: '1' } }),
      h('div', { style: { background: 'var(--accent)', color: 'var(--accent-ink)', borderRadius: '20px', padding: '18px', display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('b', { class: 'h', style: { fontSize: '18px' } }, 'Lost your card?'), h('span', { style: { fontSize: '14px' } }, 'Freeze it in one tap. Unfreeze when it turns up.'),
        currentCard() && !currentCard().cancelled ? h('button', { class: 'pill ink', style: { alignSelf: 'flex-start', minHeight: '40px', padding: '8px 16px' }, onclick: () => toggleFreeze(currentCard()) }, currentCard().frozen ? 'Unfreeze' : 'Freeze card') : null),
      h('button', { class: 'row', 'aria-label': 'Profile and devices', onclick: openProfile, style: { marginTop: '16px', padding: '10px 8px', gap: '10px' } },
        h('span', { class: 'av h', style: { background: 'var(--deep)', color: 'var(--accent)' } }, c.initials),
        h('span', { style: { flex: '1', minWidth: '0' } }, h('span', { class: 'rt' }, `${c.firstName} ${c.lastName}`), h('span', { class: 'rs' }, `CIF ${c.cif}`)), icon('chev', 18))),
    h('main', { class: 'main' }, screen),
    h('nav', { class: 'tabbar', 'aria-label': 'Main' }, TABS.map(([k, l, i]) =>
      h('button', { class: `tab ${S.tab === k ? 'on' : ''}`, 'aria-current': S.tab === k ? 'page' : null, onclick: () => go(k) }, h('span', { class: 'ti' }, icon(i, 20)), l)))));
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  const saved = localStorage.getItem('pbos-theme');
  applyTheme(saved ? saved === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches);
  const tab = location.hash.slice(1);
  if (['home', 'card', 'activity'].includes(tab)) S.tab = tab;
  // Opened from a pay link? Remember it for after the login, and tidy the
  // address so a reload doesn't start the same payment again.
  const link = parsePayLink(location.href, location.origin);
  if (link) { S.pending = link; history.replaceState(null, '', '/#home'); }
  else if (location.pathname.startsWith('/pay/')) history.replaceState(null, '', '/#home');
  splash('');
  const started = Date.now();
  try {
    S.device = await api('/device');
  } catch {
    S.device = { enrolled: false, pinLength: 4 };
  }
  const label = $('.gate.splash div:last-child div:last-child');
  if (label) label.textContent = `Connecting to bank ${S.device.bank?.bank_code ?? ''}…`;
  await new Promise((r) => setTimeout(r, Math.max(0, 1400 - (Date.now() - started))));
  if (S.device.bank && S.device.bank.bank_status !== 'OPEN') return gate(h('section', { class: 'gate', style: { alignItems: 'center', justifyContent: 'center', padding: '24px', textAlign: 'center', gap: '10px' } }, h('h1', { class: 'h' }, 'The bank isn’t open yet'), h('p', { class: 'mut' }, 'Try again later.')));
  // Already logged in (a reload within the session)? Go straight in.
  if (S.device.enrolled) {
    try { await enterApp(); return; } catch { /* no session: PIN */ }
    showLogin();
  } else {
    showActivation(S.device.state === 'LOCKED' ? 'This device was locked after too many wrong PINs. Ask the bank for a new code.' : S.device.state === 'REVOKED' ? 'This device was signed out. Set it up again with a new code.' : undefined);
  }
}

$('#scrim').addEventListener('click', closeSheet);
window.addEventListener('hashchange', () => {
  const t = location.hash.slice(1);
  if (['home', 'card', 'activity'].includes(t) && t !== S.tab && !S.locked) go(t);
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
boot();
