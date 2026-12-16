import { h, loadSpec, api, pill } from './lib.js';
import { overviewPage } from './pages/overview.js';
import { structurePage } from './pages/structure.js';
import { accountPage } from './pages/account.js';
import { transactionsPage, transactionPage } from './pages/transactions.js';
import { operationsPage } from './pages/operations.js';
import { monitorPage } from './pages/monitor.js';
import { messagesPage } from './pages/messages.js';
import { playgroundPage } from './pages/playground.js';

const NAV = [
  { group: 'The bank' },
  { path: 'overview', label: 'Overview', page: overviewPage },
  { path: 'structure', label: 'Bank structure', page: structurePage },
  { path: 'transactions', label: 'Transactions', page: transactionsPage },
  { path: 'operations', label: 'Operations', page: operationsPage },
  { group: 'The machine' },
  { path: 'monitor', label: 'System monitor', page: monitorPage },
  { path: 'messages', label: 'Message log', page: messagesPage },
  { path: 'playground', label: 'Playground', page: playgroundPage },
];
const HIDDEN = [
  { path: 'account', page: accountPage },
  { path: 'tx', page: transactionPage },
];

const main = h('main', { id: 'main' });
const navEl = h('nav', {});
const bizDate = h('div', { class: 'bizdate' });
let cleanup = [];

function layout() {
  document.body.append(
    h('div', { class: 'shell' },
      h('aside', { class: 'sidebar' },
        h('div', { class: 'brand' },
          h('div', { class: 'brand-mark' }, 'M'),
          h('div', {}, h('div', { class: 'brand-name' }, 'MAREX'), h('div', { class: 'brand-sub' }, 'Back-office  ·  Bank 777'))),
        navEl,
        bizDate),
      main));
  for (const item of NAV) {
    if (item.group) navEl.append(h('div', { class: 'nav-group' }, item.group));
    else navEl.append(h('a', { href: `#/${item.path}`, 'data-path': item.path }, item.label));
  }
}

async function refreshBusinessDate() {
  try {
    const o = await api.get('/bank/overview');
    bizDate.replaceChildren(
      h('div', { class: 'muted' }, 'Business date'),
      h('div', { class: 'mono big' }, o.info.business_date),
      h('div', {}, pill(Number(o.info.recon_breaks) === 0 && Number(o.info.ledger_total) === 0 ? 'BOOKS BALANCED' : 'RECON BREAK', Number(o.info.recon_breaks) === 0 && Number(o.info.ledger_total) === 0 ? 'ok' : 'bad')));
  } catch {
    bizDate.replaceChildren(h('div', { class: 'muted' }, 'Database unreachable'));
  }
}

async function route() {
  cleanup.forEach((fn) => fn());
  cleanup = [];
  const [, path = 'overview', ...rest] = location.hash.split('/');
  const entry = [...NAV, ...HIDDEN].find((n) => n.path === path) ?? NAV[1];
  for (const a of navEl.querySelectorAll('a')) a.classList.toggle('active', a.dataset.path === path || (path === 'account' && a.dataset.path === 'structure') || (path === 'tx' && a.dataset.path === 'transactions'));
  main.replaceChildren(h('div', { class: 'loading' }, 'Loading...'));
  try {
    const content = await entry.page({ params: rest.map(decodeURIComponent), onCleanup: (fn) => cleanup.push(fn) });
    main.replaceChildren(content);
  } catch (err) {
    main.replaceChildren(h('div', { class: 'error-box' }, h('strong', {}, 'Could not load this page. '), err.message));
  }
  window.scrollTo(0, 0);
}

layout();
await loadSpec().catch(() => null);
window.addEventListener('hashchange', route);
route();
refreshBusinessDate();
setInterval(refreshBusinessDate, 15000);
