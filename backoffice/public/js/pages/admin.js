import {
  h, api, panel, note, table, kv, ro, word, rcWord, when, money, button, busy, input, select, formGrid, formData,
  validate, exchangeView, report, confirmDialog, toast, ui,
} from '../lib.js';

// ADMIN: the operator console's system controls (C2) for the web. Every
// action is an ISO 8583 0600 message to the CBS from channel BACKOFF1.

const STATUS_LABELS = [
  ['VERSION', 'CBS version'], ['BANK', 'Bank code'], ['BANK_NAME', 'Bank name'], ['BANK_STATUS', 'Bank status'],
  ['BUSINESS_DATE', 'Business date'], ['AUTH', 'Authorizations'], ['STARTED', 'Started'], ['UPTIME', 'Uptime'],
  ['REQUESTS', 'Requests'], ['CONNS', 'Connections'], ['SESSIONS', 'Operator sessions'], ['LOG_LEVEL', 'Log level'],
  ['DANGER_ZONE', 'Danger zone'], ['DB', 'Database'], ['PEERS', 'Connected peers'],
];

export async function adminPage({ setKeys }) {
  const [o, operators, audit, params] = await Promise.all([
    api.get('/bank/overview'), api.get('/bank/operators'), api.get('/bank/audit?limit=40'), api.get('/bank/parameters'),
  ]);
  const i = o.info;
  const out = h('div');
  const statusEl = h('div', {}, h('div', { class: 'empty' }, 'Asking the CBS...'));

  async function send(path, body, what, btn, { reload = true } = {}) {
    try {
      const r = await busy(btn, api.post(path, body));
      out.replaceChildren(exchangeView(r, { title: `${what} — ${r.request?.mti ?? ''} / ${r.request?.fields?.['3'] ?? ''}` }));
      await report(r, what);
      if (r.ok && reload) setTimeout(() => location.reload(), 900);
      return r;
    } catch (err) {
      toast(`E-400 ${err.message}`, 'bad');
      return null;
    }
  }

  async function loadStatus() {
    try {
      const r = await api.post('/ops/status');
      if (!r.ok) { statusEl.replaceChildren(h('div', { class: 'error' }, `${r.responseCode || 'NO ANSWER'} ${r.responseText} ${r.error ?? ''}`)); return; }
      const f = Object.fromEntries((r.response.fields['48'] ?? '').split(';').map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));
      const up = Number(f.UPTIME ?? 0);
      f.UPTIME = `${Math.floor(up / 86400)}d ${String(Math.floor((up % 86400) / 3600)).padStart(2, '0')}h ${String(Math.floor((up % 3600) / 60)).padStart(2, '0')}m`;
      if (f.AUTH === 'STOPPED') f.AUTH = `STOPPED — ${f.AUTH_REASON}`;
      const tone = (k, v) => (k === 'DB' || k === 'BANK_STATUS' ? (v === 'UP' || v === 'OPEN' ? 'ok' : 'bad') : k === 'AUTH' ? (v === 'OPEN' ? 'ok' : 'bad') : k === 'DANGER_ZONE' && v === 'ON' ? 'warn' : '');
      statusEl.replaceChildren(kv(STATUS_LABELS.filter(([k]) => k !== 'PEERS').map(([k, l]) => [l, ro(f[k] ?? '', { mono: true, tone: tone(k, f[k]) })]), { cols: 2 }),
        kv([['Connected peers', ro(String(f.PEERS ?? '').replaceAll(',', ', '), { mono: true })]]));
    } catch (err) {
      statusEl.replaceChildren(h('div', { class: 'error' }, err.message));
    }
  }

  const stopped = i.authorization === 'STOPPED';
  const reason = input('reason', { required: true, placeholder: 'e.g. end-of-day maintenance', style: { width: '100%' } });
  const switchPanel = panel('Payment switch — 0600 / 994000', [
    kv([['Authorizations', ro(stopped ? `STOPPED — ${i.authorization_reason}` : 'OPEN', { tone: stopped ? 'bad' : 'ok' })]]),
    stopped ? null : kv([['Reason', reason]]),
    note('What a bank does during an incident or maintenance: the host keeps running but answers 91 (issuer inoperative) to every purchase, cash and transfer, which tells terminals the bank is unavailable. Reversals still go through, because they give money back.'),
  ], { actions: [stopped
    ? button('Resume payments', (e) => send('/ops/auth-switch', { mode: 'RESUME' }, 'Resume authorizations', e.currentTarget), 'primary')
    : button('Stop all payments', async (e) => {
      if (!reason.value.trim()) { reason.classList.add('bad'); return toast('E-101 Mandatory field: reason', 'bad'); }
      if (await confirmDialog({ title: 'Payment switch — Confirm', danger: true, head: 'Stop all payments?', text: 'Every purchase, cash and transfer request will be declined with 91 until you resume.' })) {
        send('/ops/auth-switch', { mode: 'STOP', reason: reason.value }, 'Stop authorizations', e.currentTarget);
      }
    }, 'danger')] });

  const addForm = h('form', { class: 'stack', onsubmit: (e) => e.preventDefault() }, formGrid([
    { label: 'OPERATOR.ID', control: input('operatorId', { required: true, maxlength: 8, cls: 'mono', style: { width: '120px' } }), hint: '2-8 letters or digits' },
    { label: 'NAME', control: input('name', { maxlength: 40, style: { width: '240px' } }) },
    { label: 'ROLE', control: select('role', ['OPERATOR', 'AUDITOR', 'ADMIN'], { required: true, style: { width: '140px' } }) },
    { label: 'PASSWORD', control: input('password', { type: 'password', required: true, minlength: 8, style: { width: '200px' } }), hint: '8 or more' },
    { label: 'REPEAT', control: input('password2', { type: 'password', required: true, minlength: 8, style: { width: '200px' } }) },
  ]));
  const opsPanel = panel('Operators — 0600 / 997000', [
    table([
      { label: 'ID', mono: true, key: 'operator_id' },
      { label: 'Name', key: 'name' },
      { label: 'Role', key: 'role' },
      { label: 'Status', render: (r) => word(r.status) },
      { label: 'Failed', n: true, key: 'failed_attempts' },
      { label: 'Last sign-on', render: (r) => (r.last_signon_at ? when(r.last_signon_at) : 'never') },
      { label: 'Sessions', n: true, key: 'sessions' },
      { label: '', render: (r) => (r.status === 'ACTIVE'
        ? button('Disable', (e) => send('/ops/operator', { action: 'DISABLE', operatorId: r.operator_id }, `Disable ${r.operator_id}`, e.currentTarget))
        : button('Enable', (e) => send('/ops/operator', { action: 'ENABLE', operatorId: r.operator_id }, `Enable ${r.operator_id}`, e.currentTarget))) },
    ], operators, { empty: 'No operators yet. Add one to use the operator console (marex).' }),
    h('b', {}, 'Add an operator'),
    addForm,
    note('AUDITOR only looks; OPERATOR does the daily work (customers, accounts, cards, cash, transfers, reversals, closing terminals); ADMIN also controls the system. Five wrong passwords revoke an operator, as RACF does on a mainframe; Enable lets them back in.'),
  ], { actions: [button('Add operator', (e) => {
    if (validate(addForm).length) return toast('E-101 Mandatory fields missing', 'bad');
    const b = formData(addForm);
    if (b.password !== b.password2) return toast('E-102 The two passwords do not match', 'bad');
    send('/ops/operator', { ...b, action: 'ADD' }, 'Add operator', e.currentTarget);
  }, 'primary')] });

  const editable = ['CARD_TXN_LIMIT', 'DEFAULT_OFFLINE_LIMIT', 'CARD_VALIDITY_MONTHS', 'P2P_TXN_LIMIT', 'P2P_DAILY_LIMIT'];
  const moneyParams = ['CARD_TXN_LIMIT', 'DEFAULT_OFFLINE_LIMIT', 'P2P_TXN_LIMIT', 'P2P_DAILY_LIMIT'];
  const pName = select('param', editable, { required: true });
  const pValue = input('value', { required: true, cls: 'mono', placeholder: 'BAM for limits, months for validity' });
  const paramPanel = panel('Parameters — 0600 / 998000', [
    table([
      { label: 'Name', mono: true, key: 'name' },
      { label: 'Value', mono: true, render: (r) => (moneyParams.includes(r.name) ? `${money(r.value)} BAM` : r.value) },
      { label: 'Changed', render: (r) => when(r.updated_at) },
    ], params),
    kv([['Parameter', pName], ['New value', pValue]]),
    note('Identity parameters (bank code, branch, BIN) are fixed at installation. The limits change at any time; the core reads parameters fresh for every request. P2P_TXN_LIMIT and P2P_DAILY_LIMIT cap what a customer can send to friends from the PBOS app, per payment and per business day (0 = no limit).'),
  ], { actions: [button('Change', (e) => {
    if (!pValue.value.trim()) { pValue.classList.add('bad'); return toast('E-101 Mandatory field: new value', 'bad'); }
    send('/ops/parameter', { param: pName.value, value: pValue.value }, 'Set parameter', e.currentTarget);
  }, 'primary')] });

  const auditPanel = panel('Audit log', [
    table([
      { label: 'When', render: (r) => when(r.logged_at) },
      { label: 'Operator', mono: true, render: (r) => r.operator_id ?? (r.terminal_id === 'BACKOFF1' ? '(WEB)' : '-') },
      { label: 'Terminal', mono: true, key: 'terminal_id' },
      { label: 'Action', key: 'action' },
      { label: 'RC', mono: true, key: 'response_code' },
      { label: 'Detail', mono: true, render: (r) => h('span', { class: 'small', title: r.detail ?? '' }, (r.detail ?? '').slice(0, 70)) },
    ], audit, { empty: 'Nothing audited yet.', bad: (r) => r.response_code && r.response_code !== '00' }),
    note('Append-only: the database refuses UPDATE and DELETE. One row per administrative message and per message under an operator session, approved or not. Passwords and session tokens are masked before they are written anywhere.'),
  ]);

  const confirm = input('confirm', { required: true, style: { width: '100%' } });
  const danger = panel('Danger zone — 0600 / 909000', [
    h('span', {}, 'Deletes every customer, account, card, terminal, transaction, ledger entry, message log entry, audit entry and operator, resets the number sequences and puts back an empty, not-installed bank. The CBS journal files are moved to an archive folder. ', h('b', {}, 'There is no undo.')),
    h('span', {}, 'The server must allow it: ', h('span', { class: 'mono' }, 'CBS_DANGER_ZONE=1'), ' in .env, then restart the CBS. Turn it off once the bank holds money anyone cares about.'),
    kv([[`Type "${i.name}"`, confirm]]),
  ], { cls: 'danger-zone', actions: [button('Scrap this bank', async (e) => {
    if (!confirm.value.trim()) { confirm.classList.add('bad'); return toast('E-101 Type the bank\'s name to confirm', 'bad'); }
    if (await confirmDialog({ title: 'Scrap bank — Confirm', danger: true, icon: 'stop', head: `Really delete everything in ${i.name}?`, text: 'This cannot be undone.' })) {
      send('/ops/scrap', { confirm: confirm.value }, 'Scrap bank', e.currentTarget);
    }
  }, 'danger')] });

  setKeys([{ key: 'F5', label: 'Refresh', run: () => location.reload() }]);
  loadStatus();
  ui.status(`${operators.length} operator(s), ${audit.length} recent audit rows`);

  return h('div', { class: 'stack' },
    h('div', { class: 'cols' }, panel('Core status — 0600 / 992000', statusEl, { actions: [button('Refresh', () => loadStatus())] }), switchPanel),
    out,
    opsPanel,
    h('div', { class: 'cols' }, paramPanel, auditPanel),
    danger);
}
