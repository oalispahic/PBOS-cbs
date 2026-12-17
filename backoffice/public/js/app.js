// MAREX/BO window shell: title bar, pull-down menus, the Function command
// line, navigation, function keys and the status bar. Every screen has a
// function code (BANK.SUMMARY, TXN.JOURNAL ...); the console's transaction
// codes work too (ACCT 0131, TXN 16, XFER), like on a real core client.

import { h, api, loadSpec, ui, day, clock, dialog } from './lib.js';
import { overviewPage } from './pages/overview.js';
import { structurePage } from './pages/structure.js';
import { accountPage } from './pages/account.js';
import { transactionsPage, transactionPage } from './pages/transactions.js';
import { operationsPage } from './pages/operations.js';
import { monitorPage } from './pages/monitor.js';
import { messagesPage } from './pages/messages.js';
import { playgroundPage } from './pages/playground.js';
import { setupPage } from './pages/setup.js';
import { adminPage } from './pages/admin.js';

// path, function code, title, title-bar subtitle, page, help
const SCREENS = [
  { path: 'overview', code: 'BANK.SUMMARY', title: 'Bank summary', sub: 'Bank position', page: overviewPage, crumbs: 'Bank › Bank summary',
    help: 'The bank at a glance: identity, position, trial balance, GL accounts and the latest transactions. F9 runs reconciliation.' },
  { path: 'structure', code: 'BANK.STRUCTURE', title: 'Bank structure', sub: 'Institution down to the plastic', page: structurePage, crumbs: 'Bank › Bank structure',
    help: 'The issuing side (bank, branch, customers, accounts, cards) as a tree, and the acquiring side (merchants, terminals). Select a customer to see its properties.' },
  { path: 'transactions', code: 'TXN.JOURNAL', title: 'Transaction journal', sub: 'Every financial request, approved or not', page: transactionsPage, crumbs: 'Enquiry › Transaction journal',
    help: 'Selection criteria, then results. Click a row for its detail; F7/F8 page through. Declined requests are kept with the code that went back.' },
  { path: 'tx', code: 'TXN', title: 'Transaction', sub: 'Transaction detail', page: transactionPage, crumbs: 'Enquiry › Transaction journal › Transaction', hidden: true,
    help: 'One transaction: its header, its ledger legs (they always sum to zero) and every message on the wire for it.' },
  { path: 'account', code: 'ACCT', title: 'Account', sub: 'Account enquiry', page: accountPage, crumbs: 'Enquiry › Account', hidden: true,
    help: 'One account: balance, ledger check, cards and the statement, newest first.' },
  { path: 'operations', code: 'OPERATIONS', title: 'Operations', sub: 'Data entry', page: operationsPage, crumbs: 'Customer & card › Operations',
    help: 'Data entry. Yellow fields are mandatory. F6 validates, F10 commits (sends the ISO 8583 message to the CBS), F4 clears. Nothing here writes to the database directly.' },
  { path: 'messages', code: 'MSG.LOG', title: 'ISO 8583 message log', sub: 'Every message in and out of the CBS', page: messagesPage, crumbs: 'Enquiry › ISO 8583 message log',
    help: 'Every message in and out of the CBS, newest first, PAN masked. Select one to see its fields by name and the CBS trace.' },
  { path: 'monitor', code: 'SYSTEM.MONITOR', title: 'System monitor', sub: 'Every component and link, live', page: monitorPage, crumbs: 'System › System monitor',
    help: 'Each component is checked on its own every 3 seconds. If a payment fails, read the links top to bottom: the first one not CONNECTED is where it died.' },
  { path: 'admin', code: 'ADMIN', title: 'Administration', sub: 'System control, operators, parameters, audit', page: adminPage, crumbs: 'System › Administration',
    help: 'The operator console\'s system controls for the web: core status, payment switch, operators, parameters, audit log and the danger zone.' },
  { path: 'playground', code: 'TERM.SIMULATOR', title: 'Terminal simulator', sub: 'Virtual POS on the real gateway', page: playgroundPage, crumbs: 'System › Terminal simulator',
    help: 'A virtual Cardputer wired to the real gateway, guided scenarios, gateway fault switches and a hand-built message sender.' },
  { path: 'setup', code: 'BANK.SETUP', title: 'Bank setup', sub: 'First-time installation', page: setupPage, crumbs: 'System › Bank setup', hidden: true,
    help: 'Installs the bank: identity, first business date, card parameters and the first ADMIN operator, in one 0600 / 900000 message.' },
];
const screen = (path) => SCREENS.find((s) => s.path === path);

// Function codes: [code(s), route builder]. Arguments follow the code.
const FUNCTIONS = [
  [['BANK.SUMMARY', 'BANK', 'SUMMARY'], () => '#/overview'],
  [['BANK.STRUCTURE', 'STRUCTURE', 'CUST', 'CUSTOMER', 'FIND'], (a) => (a ? `#/structure/${encodeURIComponent(a)}` : '#/structure')],
  [['TXN.JOURNAL', 'TXNS', 'JOURNAL'], () => '#/transactions'],
  [['TXN'], (a) => (a ? `#/tx/${a}` : '#/transactions')],
  [['ACCT', 'ACCOUNT', 'STMT'], (a) => (a ? `#/account/${a}` : '#/structure')],
  [['CUSTOMER.INPUT', 'CUSN'], () => '#/operations/customer'],
  [['ACCOUNT.OPEN', 'ACOP'], () => '#/operations/account'],
  [['CARD.ISSUE', 'CDIS'], () => '#/operations/card'],
  [['CARD.STATUS', 'CDST'], () => '#/operations/status'],
  [['TELLER.CASH', 'CDEP', 'CWDL', 'CASH'], () => '#/operations/cash'],
  [['FT.TRANSFER', 'XFER', 'TRANSFER'], () => '#/operations/transfer'],
  [['TERMINAL.REGISTER', 'TRMR'], () => '#/operations/terminal'],
  [['MSG.LOG', 'MSGS', 'MESSAGES'], () => '#/messages'],
  [['SYSTEM.MONITOR', 'MONITOR', 'MON'], () => '#/monitor'],
  [['ADMIN', 'SYST', 'OPRS', 'AUDT', 'PARM', 'AUTH'], () => '#/admin'],
  [['TERM.SIMULATOR', 'POS', 'PLAYGROUND'], () => '#/playground'],
  [['BANK.SETUP', 'SETU'], () => '#/setup'],
];

const MENUS = [
  ['File', [['Refresh', 'F5', () => route()], ['Function line', 'F2', () => cmd.focus()], 'hr', ['Bank summary', 'F12', () => go('#/overview')]]],
  ['Customer', [['New customer', 'CUSN', '#/operations/customer'], ['Open account', 'ACOP', '#/operations/account'], ['Bank structure', 'BANK.STRUCTURE', '#/structure']]],
  ['Account', [['Open account', 'ACOP', '#/operations/account'], ['Account enquiry…', 'ACCT', () => prefill('ACCT ')], ['Transfer', 'XFER', '#/operations/transfer']]],
  ['Card', [['Issue card', 'CDIS', '#/operations/card'], ['Card status', 'CDST', '#/operations/status']]],
  ['Teller', [['Cash deposit / withdrawal', 'CDEP', '#/operations/cash'], ['Transfer', 'XFER', '#/operations/transfer'], 'hr', ['Terminal simulator', 'POS', '#/playground']]],
  ['Enquiry', [['Bank summary', 'BANK.SUMMARY', '#/overview'], ['Bank structure', 'BANK.STRUCTURE', '#/structure'], ['Transaction journal', 'TXN.JOURNAL', '#/transactions'], ['Transaction…', 'TXN', () => prefill('TXN ')], ['ISO 8583 message log', 'MSG.LOG', '#/messages']]],
  ['Reports', [['Trial balance', 'BANK.SUMMARY', '#/overview'], ['Audit log', 'AUDT', '#/admin'], ['Statement…', 'STMT', () => prefill('ACCT ')]]],
  ['System', [['System monitor', 'SYSTEM.MONITOR', '#/monitor'], ['Administration', 'ADMIN', '#/admin'], ['Register POS terminal', 'TRMR', '#/operations/terminal'], ['Terminal simulator', 'TERM.SIMULATOR', '#/playground'], 'hr', ['Bank setup', 'BANK.SETUP', '#/setup']]],
  ['Help', [['On this screen', 'F1', () => helpScreen()], ['Function codes', 'HELP', () => helpCodes()]]],
];

const NAV = [
  ['Bank', [['overview', 'Bank summary'], ['structure', 'Bank structure']]],
  ['Customer & card', [['operations/customer', 'New customer'], ['operations/account', 'Open account'], ['operations/card', 'Issue card'], ['operations/status', 'Card status']]],
  ['Teller', [['operations/cash', 'Cash in / out'], ['operations/transfer', 'Transfer']]],
  ['Enquiry', [['transactions', 'Transaction journal'], ['messages', 'ISO 8583 message log']]],
  ['System', [['monitor', 'System monitor'], ['admin', 'Administration'], ['operations/terminal', 'Register terminal'], ['playground', 'Terminal simulator']]],
];

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

const ttl = h('span', { class: 'ttl' }, 'MAREX/BO');
const who = h('span', { class: 'who' }, 'BACKOFF1');
const cmd = h('input', { id: 'cmd', class: 'cmd', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Function' });
const crumbs = h('span', { class: 'crumbs' });
const dateEl = h('span', { class: 'date' });
const navEl = h('aside', { class: 'nav', 'aria-label': 'Functions' });
const work = h('main', { class: 'work' });
const fkeysEl = h('div', { class: 'fkeys' });
const stMsg = h('span', { class: 'msg' }, 'Ready');
const stUser = h('span', {}, 'USER BACKOFF1');
const stCbs = h('span', {}, 'CBS');
const stBooks = h('span', {}, '');
const stAuth = h('span', { class: 'bad', hidden: true }, 'PAYMENTS STOPPED');
const stClock = h('span', {}, clock());

let bank = { bank_code: '', business_date: '', bank_status: 'OPEN', branch: '' };
let pageKeys = [];
let cleanup = [];
let current = null;

ui.status = (msg, tone) => {
  stMsg.textContent = msg;
  stMsg.className = `msg ${tone === 'bad' ? 'bad' : tone === 'warn' ? 'warn' : ''}`;
};

function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}
function prefill(text) {
  cmd.value = text;
  cmd.focus();
}
function closeMenus() {
  document.querySelectorAll('.pulldown.open').forEach((p) => p.classList.remove('open'));
  document.querySelectorAll('.menu .mb').forEach((b) => b.setAttribute('aria-expanded', 'false'));
}

function menuBar() {
  const bar = h('nav', { class: 'menu', 'aria-label': 'Main menu' });
  for (const [name, items] of MENUS) {
    const pd = h('div', { class: 'pulldown', role: 'menu' }, items.map((it) => {
      if (it === 'hr') return h('hr');
      const [label, code, target] = it;
      const run = () => { closeMenus(); typeof target === 'function' ? target() : go(target); };
      return h('button', { type: 'button', role: 'menuitem', onclick: run }, h('span', {}, label), h('span', { class: 'code' }, code));
    }));
    const mb = h('button', { class: 'mb', type: 'button', 'aria-haspopup': 'true', 'aria-expanded': 'false', onclick: (e) => {
      e.stopPropagation();
      const open = pd.classList.contains('open');
      closeMenus();
      if (!open) { pd.classList.add('open'); mb.setAttribute('aria-expanded', 'true'); pd.querySelector('button')?.focus(); }
    } }, name);
    bar.append(h('div', {}, mb, pd));
  }
  return bar;
}

function layout() {
  for (const [group, links] of NAV) {
    navEl.append(h('div', { class: 'ng' }, group));
    for (const [path, label] of links) navEl.append(h('a', { href: `#/${path}`, 'data-path': path }, label));
  }
  const form = h('form', { class: 'cmdbar', onsubmit: (e) => { e.preventDefault(); runFunction(cmd.value); } },
    h('label', { for: 'cmd' }, 'Function'), cmd, h('button', { class: 'btn go', type: 'submit' }, 'GO'), crumbs, dateEl);
  document.body.append(h('div', { class: 'app' },
    h('header', { class: 'title' },
      h('button', { class: 'logo', type: 'button', title: 'Function codes', 'aria-label': 'Window menu: function codes', onclick: () => helpCodes() }),
      ttl, who),
    menuBar(),
    form,
    h('div', { class: 'body' }, navEl, work),
    fkeysEl,
    h('footer', { class: 'status' }, stMsg, stUser, stCbs, stBooks, stAuth, stClock)));
  document.addEventListener('click', closeMenus);
  document.addEventListener('keydown', onKey);
}

// ---------------------------------------------------------------------------
// Function line and keys
// ---------------------------------------------------------------------------

async function runFunction(text) {
  const words = text.trim().toUpperCase().split(/\s+/).filter(Boolean);
  if (words[0] === 'ENQ' || words[0] === 'FN') words.shift();
  if (!words.length) return;
  if (words[0] === 'HELP' || words[0] === '?') return helpCodes();
  const hit = FUNCTIONS.find(([codes]) => codes.includes(words[0]));
  if (!hit) {
    ui.status(`E-001 Unknown function ${words[0]} (Help › Function codes)`, 'bad');
    return;
  }
  // FIND / CUST take the rest of the line (a name can be two words)
  let arg = ['FIND', 'CUST', 'CUSTOMER'].includes(words[0]) ? words.slice(1).join(' ') : words[1];
  if (arg && ['ACCT', 'ACCOUNT', 'STMT'].includes(words[0]) && !arg.startsWith('BA') && !arg.startsWith('GL')) {
    // accounts by their last digits, as in the console
    const all = await api.get('/bank/accounts').catch(() => []);
    const m = all.filter((a) => a.account_number.endsWith(arg));
    if (m.length !== 1) return ui.status(m.length ? `E-002 ${arg} matches ${m.length} accounts: give more digits` : `E-003 No account ends in ${arg}`, 'bad');
    arg = m[0].account_number;
  }
  cmd.value = '';
  go(hit[1](arg));
}

const DEFAULT_KEYS = [
  { key: 'F1', label: 'Help', run: () => helpScreen() },
  { key: 'F2', label: 'Function', run: () => cmd.focus() },
  { key: 'F5', label: 'Refresh', run: () => route() },
  { key: 'F12', label: 'Close', run: () => go('#/overview') },
];
function renderKeys() {
  const keys = [...DEFAULT_KEYS.filter((d) => !pageKeys.some((k) => k.key === d.key)), ...pageKeys]
    .sort((a, b) => Number(a.key.slice(1)) - Number(b.key.slice(1)));
  fkeysEl.replaceChildren(...keys.map((k) => h('button', { class: 'fk', type: 'button', onclick: k.run }, h('b', {}, k.key), k.label)));
  fkeysEl._keys = keys;
}
function onKey(e) {
  if (document.querySelector('.overlay')) return;
  if (e.key === 'Escape') closeMenus();
  if (!/^F([1-9]|1[0-2])$/.test(e.key)) return;
  const k = fkeysEl._keys?.find((x) => x.key === e.key);
  if (!k) return;
  e.preventDefault();
  k.run();
}

function helpScreen() {
  const s = current ?? SCREENS[0];
  dialog({ title: `Help — ${s.code}`, head: s.title, text: s.help });
}
function helpCodes() {
  const list = FUNCTIONS.map(([codes]) => codes.join(' / ')).join(' · ');
  dialog({ title: 'Help — Function codes', head: 'Type a code on the Function line and press GO', text: `${list}. TXN and ACCT take an argument, e.g. TXN 16, ACCT 0131 (accounts by their last digits).` });
}

// ---------------------------------------------------------------------------
// Bank state: business date, books, payment switch, installation
// ---------------------------------------------------------------------------

async function refreshBank() {
  try {
    const o = await api.get('/bank/overview');
    const i = o.info;
    const wasOpen = bank.bank_status === 'OPEN';
    bank = { ...i };
    const balanced = Number(i.recon_breaks) === 0 && Number(i.ledger_total) === 0;
    who.textContent = `BACKOFF1 · BANK ${i.bank_code}`;
    stCbs.textContent = `CBS ${i.bank_code}${ui.lastCall ? ` · ${ui.lastCall.ms} ms` : ''}`;
    stBooks.textContent = i.bank_status !== 'OPEN' ? 'NOT INSTALLED' : balanced ? 'BOOKS BALANCED' : 'RECON BREAK';
    stBooks.className = i.bank_status !== 'OPEN' ? 'warn' : balanced ? 'ok' : 'bad';
    stAuth.hidden = i.authorization !== 'STOPPED';
    if (i.bank_status !== 'OPEN' && !location.hash.startsWith('#/setup')) location.hash = '#/setup';
    else if (i.bank_status === 'OPEN' && !wasOpen && location.hash.startsWith('#/setup')) location.hash = '#/overview';
  } catch {
    stBooks.textContent = 'DATABASE UNREACHABLE';
    stBooks.className = 'bad';
  }
  tick();
}
function tick() {
  const now = new Date();
  dateEl.textContent = `BUS.DATE ${day(bank.business_date)} · ${day(now).slice(0, 6)} ${now.toTimeString().slice(0, 8)}`;
  stClock.textContent = clock(now);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function route() {
  cleanup.forEach((fn) => fn());
  cleanup = [];
  pageKeys = [];
  closeMenus();
  const [, path = 'overview', ...rest] = location.hash.split('/');
  const s = screen(path) ?? SCREENS[0];
  current = s;
  const params = rest.map(decodeURIComponent);
  const navPath = [path, ...rest].join('/');
  for (const a of navEl.querySelectorAll('a')) {
    const p = a.dataset.path;
    a.classList.toggle('on', p === navPath || (p === path && !rest.length) || (path === 'account' && p === 'structure') || (path === 'tx' && p === 'transactions') || (path === 'operations' && !rest.length && p === 'operations/customer'));
  }
  const code = s.code === 'TXN' || s.code === 'ACCT' ? `${s.code} ${params[0] ?? ''}` : s.code;
  ttl.textContent = `MAREX/BO — ${code} · ${s.sub}${bank.business_date ? `, business date ${day(bank.business_date)}` : ''}`;
  crumbs.textContent = s.crumbs;
  cmd.placeholder = `ENQ ${s.code}`;
  document.title = `MAREX/BO — ${s.title}`;
  work.replaceChildren(h('div', { class: 'loading' }, 'Loading...'));
  ui.status('Ready');
  renderKeys();
  try {
    const content = await s.page({
      params,
      onCleanup: (fn) => cleanup.push(fn),
      setKeys: (keys) => { pageKeys = keys; renderKeys(); },
    });
    work.replaceChildren(content);
  } catch (err) {
    work.replaceChildren(h('div', { class: 'error' }, `E-500 Could not load this screen: ${err.message}`));
    ui.status(err.message, 'bad');
  }
  window.scrollTo(0, 0);
}

layout();
await loadSpec().catch(() => null);
window.addEventListener('hashchange', route);
await refreshBank();
route();
setInterval(refreshBank, 15000);
setInterval(tick, 1000);
