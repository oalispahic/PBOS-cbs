import {
  h, api, panel, note, table, ro, money, rcWord, when, button, busy, select, input, picker, formGrid, formData, validate,
  exchangeView, report, confirmDialog, toast, ui,
} from '../lib.js';

// Data entry, T24 style: one record type per tab, numbered fields, yellow =
// mandatory. Commit sends one ISO 8583 message to the CBS; nothing here
// writes to the database.

const SESSION = [];   // responses this browser session, newest first

export async function operationsPage({ params, setKeys }) {
  let [tabKey = 'customer', preset] = params;
  let customers, accounts, cards, tree;
  async function loadData() {
    [customers, accounts, cards, tree] = await Promise.all([
      api.get('/bank/customers'), api.get('/bank/accounts'), api.get('/playground/cards'), api.get('/bank/hierarchy'),
    ]);
  }
  await loadData();

  const tabBar = h('div', { class: 'tabs', role: 'tablist' });
  const tabPanel = h('div', { class: 'tabpanel' });
  const sessionEl = h('div');
  const out = h('div');
  let form = null;

  const custAccts = () => accounts.filter((a) => a.account_class === 'CUSTOMER');
  // Clerks find people by name, CIF, account digits or card digits.
  const acctItems = (list) => list.map((a) => ({
    value: a.account_number, label: `${a.account_number} · ${a.first_name ? `${a.first_name} ${a.last_name}` : a.title}`,
    hint: `${money(a.balance)}${a.cif ? ` · CIF ${a.cif}` : ''}`, search: `${a.title} ${a.status}`,
  }));
  const custItems = () => customers.map((c) => ({
    value: c.cif, label: `${c.cif} · ${c.first_name} ${c.last_name}`, hint: `${c.tag ? `@${c.tag} · ` : ''}${c.accounts.length} account(s) · ${c.status}`,
    search: `${c.accounts.map((a) => a.account_number).join(' ')} ${c.tag ? `@${c.tag}` : ''}`,
  }));
  const cardItems = () => cards.map((k) => ({
    value: String(k.card_id), label: `${k.pan} · ${k.cardholder_name}`, hint: `${k.status}${k.cif ? ` · CIF ${k.cif}` : ''}`,
    search: `${k.first_name ?? ''} ${k.last_name ?? ''} ${k.uid ?? ''} ${k.account_number}`,
  }));
  const branch = () => tree.branches?.[0];

  const TABS = {
    customer: {
      label: 'Customer', head: 'CUSTOMER, INPUT — New record', msg: '0600 / 910000', path: '/ops/customer',
      rows: () => [
        { label: 'CIF number', control: ro('NEW', { mono: true, width: '100px' }), hint: 'allocated by the CBS on commit' },
        { label: 'FIRST.NAME', control: input('firstName', { required: true, maxlength: 50, style: { width: '260px' } }) },
        { label: 'LAST.NAME', control: input('lastName', { required: true, maxlength: 50, style: { width: '260px' } }) },
        { label: 'BRANCH', control: [ro(branch()?.branch_code, { mono: true, width: '40px' }), h('span', {}, branch()?.name ?? '')] },
      ],
    },
    account: {
      label: 'Account', head: 'ACCOUNT, OPEN — Current account', msg: '0600 / 920000', path: '/ops/account',
      rows: () => [
        { label: 'CUSTOMER', control: picker('cif', custItems(), { required: true, value: preset, placeholder: 'Name or CIF…' }) },
        { label: 'TITLE', control: input('title', { placeholder: 'optional', maxlength: 80, style: { width: '320px' } }) },
        { label: 'CURRENCY', control: ro('BAM', { mono: true, width: '50px' }) },
        { label: 'Account number', control: h('span', {}, 'IBAN-shaped, two layers of MOD 97-10 check digits, allocated on commit') },
      ],
    },
    card: {
      label: 'Card', head: 'CARD, ISSUE — New card', msg: '0600 / 930000', path: '/ops/card',
      rows: () => [
        { label: 'ACCOUNT', control: picker('account', acctItems(custAccts()), { required: true, placeholder: 'Name, CIF or account digits…' }) },
        { label: 'RFID.UID', control: input('uid', { cls: 'mono', placeholder: '04A1B2C3', maxlength: 32, style: { width: '140px' } }), hint: 'hex, optional; read it with the reader' },
        { label: 'NAME.ON.CARD', control: input('name', { placeholder: 'defaults to the customer name', maxlength: 26, style: { width: '260px' } }) },
        { label: 'PAN', control: h('span', {}, 'BIN + sequence + Luhn check digit, generated on commit') },
      ],
    },
    status: {
      label: 'Card status', head: 'CARD, STATUS — Change card status', msg: '0600 / 940000', path: '/ops/card-status',
      rows: () => [
        { label: 'CARD', control: picker('cardId', cardItems(), { required: true, placeholder: 'Name, CIF, last 4 or RFID UID…' }) },
        { label: 'NEW.STATUS', control: ['BLOCKED', 'ACTIVE', 'LOST', 'STOLEN', 'CLOSED'].map((s, i) => h('label', { class: 'chk' }, h('input', { type: 'radio', name: 'status', value: s, checked: i === 0 }), ` ${s}`)) },
        { label: 'REASON', control: input('reason', { placeholder: 'e.g. customer called', maxlength: 100, style: { width: '300px' } }) },
        { label: '', control: h('span', { class: 'warn' }, 'BLOCKED can be lifted (ACTIVE). LOST, STOLEN and CLOSED are final: the customer gets a new card.') },
      ],
      confirm: (b) => (['LOST', 'STOLEN', 'CLOSED'].includes(b.status)
        ? { title: 'Card status — Confirm', head: `Set the card to ${b.status}?`, text: `${b.status} is final; the customer gets a new card. Sends 0600 / 940000.` }
        : null),
    },
    cash: {
      label: 'Cash', head: 'TELLER, CASH — Deposit or withdrawal', msg: '0200 / 210000 · 010000', from: 'TELLER01',
      path: (b) => (b.op === 'WITHDRAWAL' ? '/ops/withdrawal' : '/ops/deposit'),
      rows: () => [
        { label: 'OPERATION', control: ['DEPOSIT', 'WITHDRAWAL'].map((s, i) => h('label', { class: 'chk' }, h('input', { type: 'radio', name: 'op', value: s, checked: i === 0 }), ` ${s}`)) },
        { label: 'ACCOUNT', control: picker('account', acctItems(custAccts()), { required: true, placeholder: 'Name, CIF or account digits…' }) },
        { label: 'AMOUNT', control: input('amount', { required: true, inputmode: 'decimal', placeholder: '20.00', cls: 'mono right', style: { width: '120px' } }), hint: 'BAM' },
        { label: 'REASON', control: input('memo', { maxlength: 100, placeholder: 'Shown to the customer, e.g. Dinner money from Omar', style: { width: '360px' } }) },
        { label: '', control: h('span', {}, 'Deposit: debit GL CASH IN VAULT, credit the customer. Withdrawal: the reverse, funds checked. The reason appears in the customer\'s app.') },
      ],
    },
    transfer: {
      label: 'Transfer', head: 'FUNDS.TRANSFER — Between accounts', msg: '0200 / 400000', path: '/ops/transfer',
      from: (b) => (b.from?.startsWith('GL') || b.to?.startsWith('GL') ? 'BACKOFF1' : 'WEB00001'),
      rows: () => [
        { label: 'DEBIT.ACCT', control: picker('from', acctItems(accounts), { required: true, placeholder: 'Name, CIF, account or GL…' }) },
        { label: 'CREDIT.ACCT', control: picker('to', acctItems(accounts), { required: true, placeholder: 'Name, CIF, account or GL…' }) },
        { label: 'AMOUNT', control: input('amount', { required: true, inputmode: 'decimal', cls: 'mono right', style: { width: '120px' } }), hint: 'BAM' },
        { label: 'REASON', control: input('memo', { placeholder: 'Shown to both customers, e.g. Pizza on Friday', maxlength: 100, style: { width: '360px' } }) },
        { label: '', control: h('span', {}, 'From a GL account it goes out as BACKOFF1 (a staff privilege); between customers as the online channel WEB00001.') },
      ],
    },
    terminal: {
      label: 'Terminal', head: 'TERMINAL, REGISTER — New POS', msg: '0600 / 950000', path: '/ops/terminal',
      rows: () => [
        { label: 'TERMINAL.ID', control: input('terminalId', { required: true, maxlength: 8, cls: 'mono', placeholder: 'POS00004', style: { width: '120px' } }), hint: 'exactly what the device sends in field 41' },
        { label: 'MERCHANT.ID', control: input('merchantId', { required: true, maxlength: 15, cls: 'mono', placeholder: 'DINNERTABLE', style: { width: '180px' } }) },
        { label: 'MERCHANT.NAME', control: input('merchantName', { maxlength: 40, placeholder: 'only for a new merchant', style: { width: '260px' } }) },
        { label: 'SETTLEMENT', control: picker('settlementAccount', acctItems(custAccts()), { placeholder: 'Only for a new merchant: whose account?' }) },
        { label: 'OFFLINE.LIMIT', control: input('offlineLimit', { inputmode: 'decimal', placeholder: 'bank default', cls: 'mono right', style: { width: '120px' } }), hint: 'BAM' },
        { label: 'DESCRIPTION', control: input('description', { maxlength: 60, placeholder: 'Cardputer #2', style: { width: '260px' } }) },
      ],
    },
  };
  if (!TABS[tabKey]) tabKey = 'customer';

  function renderSession() {
    sessionEl.replaceChildren(table([
      { label: 'Time', mono: true, render: (s) => s.time },
      { label: 'Record', key: 'what' },
      { label: 'Terminal', key: 'terminal' },
      { label: 'STAN', mono: true, key: 'stan' },
      { label: 'Result', render: (s) => rcWord(s.rc) },
    ], SESSION.slice(0, 12), { empty: 'Nothing committed yet this session.' }));
  }

  function showTab(key) {
    tabKey = key;
    history.replaceState(null, '', `#/operations/${key}`);
    document.querySelectorAll('.nav a').forEach((x) => x.classList.toggle('on', x.dataset.path === `operations/${key}`));
    const t = TABS[key];
    tabBar.replaceChildren(...Object.entries(TABS).map(([k, x]) => h('button', { class: `tab ${k === key ? 'on' : ''}`, type: 'button', role: 'tab', 'aria-selected': String(k === key), onclick: () => showTab(k) }, x.label)));
    form = h('form', { class: 'stack', onsubmit: (e) => { e.preventDefault(); commit(); } }, formGrid(t.rows()));
    tabPanel.replaceChildren(
      h('div', { class: 'bar' }, h('b', { class: 'grow' }, t.head), h('span', { class: 'mono' }, t.msg)),
      form,
      h('div', { class: 'bar', style: { borderTop: '2px solid var(--shadow)', paddingTop: '8px' } },
        h('span', { class: 'grow' }, `Yellow fields are mandatory · sent from terminal ${typeof t.from === 'function' ? 'WEB00001 or BACKOFF1' : t.from ?? 'BACKOFF1'}`),
        button('Validate', check), button('Commit', () => commit(), 'primary'), button('Cancel', clear)));
    form.querySelector('input:not([readonly]):not([type=hidden]),select')?.focus();
    ui.status(`${t.head.split(' — ')[0]} — input`);
  }

  function check() {
    const missing = validate(form);
    ui.status(missing.length ? `Input — ${missing.length} error(s): E-101 mandatory ${missing.join(', ')}` : 'Input — 0 errors', missing.length ? 'bad' : 'ok');
    return !missing.length;
  }
  function clear() {
    form.reset();
    form.querySelectorAll('input[type=hidden]').forEach((x) => { x.value = ''; });
    form.querySelectorAll('.bad').forEach((x) => x.classList.remove('bad'));
    ui.status('Cleared');
  }

  async function commit() {
    if (!check()) return;
    const t = TABS[tabKey];
    const body = formData(form);
    const c = t.confirm?.(body);
    if (c && !(await confirmDialog({ ...c, danger: true }))) return;
    const btn = tabPanel.querySelector('.btn.primary');
    try {
      const r = await busy(btn, api.post(typeof t.path === 'function' ? t.path(body) : t.path, body));
      SESSION.unshift({ time: new Date().toTimeString().slice(0, 8), what: t.label, terminal: r.request?.fields?.['41'] ?? '', stan: r.request?.fields?.['11'] ?? '', rc: r.responseCode });
      renderSession();
      out.replaceChildren(exchangeView(r, { title: `${t.label} — ${t.msg}` }));
      await report(r, t.head.split(' — ')[0]);
      if (r.ok) {
        await loadData();
        const keep = tabKey;
        showTab(keep);
        const f48 = r.response?.fields?.['48'] ?? '';
        const made = r.response?.fields?.['102'] ?? f48.match(/CIF=(\d+)/)?.[1] ?? r.response?.fields?.['2'] ?? '';
        if (made) toast(`${t.label}: 00 approved — ${made}`, 'ok');
      }
    } catch (err) {
      toast(`E-400 ${err.message}`, 'bad');
    }
  }

  setKeys([
    { key: 'F4', label: 'Clear', run: clear },
    { key: 'F6', label: 'Validate', run: check },
    { key: 'F10', label: 'Commit', run: () => commit() },
  ]);
  showTab(tabKey);
  renderSession();

  return h('div', { class: 'stack' },
    h('div', { class: 'row' },
      h('div', { class: 'stack', style: { flex: '1 1 560px', gap: '8px' } }, tabBar, tabPanel),
      h('div', { class: 'stack', style: { flex: '1 1 300px' } },
        note(h('b', {}, 'Single writer. '), 'The back-office database user can only SELECT. Every change on this screen goes to the CBS as an ISO 8583 message, is checked by the same rules a terminal faces, logged, and written to the journal.'),
        panel('Responses this session', sessionEl))),
    out);
}
