import {
  h, api, panel, note, table, kv, ro, amt, money, word, rcWord, when, day, button, busy, select, input, formGrid,
  exchangeView, report, confirmDialog, selectRow, mtiText, fieldName, tabs, traceView, ui, rcText,
} from '../lib.js';

const PAGE = 15;

async function reverse(t, btn, out) {
  const ok = await confirmDialog({
    title: 'Reversal — Confirm', danger: true,
    head: `Reverse transaction ${t.transaction_id}?`,
    text: `${money(t.amount)} BAM ${t.tx_type} at ${t.terminal_id ?? '?'}. Sends a 0400; the original stays in the ledger, marked REVERSED, and its mirror image is posted.`,
  });
  if (!ok) return null;
  const r = await busy(btn, api.post('/ops/reversal', { transactionId: t.transaction_id }));
  out.replaceChildren(exchangeView(r, { title: 'Operator reversal — 0400' }));
  await report(r, 'Reversal');
  return r;
}
const canReverse = (t) => t.status === 'POSTED' && t.tx_type !== 'BALANCE_INQUIRY' && t.tx_type !== 'REVERSAL';

// TXN.JOURNAL: selection criteria, results, detail of the selected row.
export async function transactionsPage({ setKeys }) {
  const results = h('div', { class: 'stack' });
  const detail = h('div', { class: 'stack' });
  const out = h('div');
  let rows = [];
  let page = 0;
  let sel = null;

  const f = {
    status: select('status', ['', 'POSTED', 'REVERSED', 'REJECTED'].map((s) => ({ value: s, label: s || '(any)' })), { style: { width: '110px' } }),
    type: select('type', ['', 'PURCHASE', 'TRANSFER', 'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'BALANCE_INQUIRY', 'REVERSAL'].map((s) => ({ value: s, label: s || '(any)' })), { style: { width: '150px' } }),
    terminal: input('terminal', { cls: 'mono', style: { width: '90px' } }),
    account: input('account', { cls: 'mono', style: { width: '190px' } }),
    from: input('from', { type: 'date', cls: 'mono', style: { width: '135px' } }),
    to: input('to', { type: 'date', cls: 'mono', style: { width: '135px' } }),
  };
  const crit = h('form', { class: 'toolbar', onsubmit: (e) => { e.preventDefault(); load(); } },
    ...[['Status', f.status], ['Type', f.type], ['Terminal', f.terminal], ['Account', f.account], ['From', f.from], ['to', f.to]]
      .map(([l, c]) => h('div', { class: 'inl' }, h('label', { for: c.id }, l), c)),
    h('div', { class: 'end' }, button('Clear', clear), h('button', { class: 'btn primary', type: 'submit' }, 'Find')));

  function clear() {
    Object.values(f).forEach((x) => { x.value = ''; });
    load();
  }

  async function load() {
    const q = new URLSearchParams({ limit: '500' });
    for (const k of ['status', 'type', 'terminal', 'account']) if (f[k].value.trim()) q.set(k, f[k].value.trim());
    rows = await api.get(`/bank/transactions?${q}`);
    const from = f.from.value ? new Date(`${f.from.value}T00:00:00`) : null;
    const to = f.to.value ? new Date(`${f.to.value}T23:59:59`) : null;
    rows = rows.filter((r) => (!from || new Date(r.received_at) >= from) && (!to || new Date(r.received_at) <= to));
    page = 0;
    sel = rows[0] ?? null;
    render();
    ui.status(`${rows.length} records selected`);
  }

  function render() {
    const rejected = rows.filter((r) => r.status === 'REJECTED').length;
    const slice = rows.slice(page * PAGE, page * PAGE + PAGE);
    const pages = Math.max(1, Math.ceil(rows.length / PAGE));
    results.replaceChildren(panel(`Results — ${rows.length} records, ${rejected} rejected`, [
      table([
        { label: 'Tx', n: true, key: 'transaction_id' },
        { label: 'Received', render: (r) => when(r.received_at) },
        { label: 'MTI', mono: true, key: 'mti' },
        { label: 'Type', render: (r) => [r.tx_type, r.offline ? h('span', { class: 'warn' }, ' OFFLINE') : null] },
        { label: 'Terminal', key: 'terminal_id' },
        { label: 'RRN', mono: true, key: 'rrn' },
        { label: 'Card', mono: true, key: 'pan' },
        { label: 'Debit', mono: true, key: 'debit_account' },
        { label: 'Credit', mono: true, key: 'credit_account' },
        { label: 'Amount', n: true, render: (r) => h('span', { class: 'mono' }, money(r.amount)) },
        { label: 'Status', render: (r) => (r.status === 'REJECTED' ? h('b', {}, 'REJECTED') : word(r.status)) },
        { label: 'RC', render: (r) => (r.response_code === '00' ? '00' : h('b', {}, r.response_code)) },
      ], slice, {
        empty: 'No transactions match. Clear the criteria (F4).',
        isSel: (r) => r === sel,
        bad: (r) => r.status === 'REJECTED',
        onRow: (r, tr) => { sel = r; selectRow(tr); showDetail(); },
      }),
      h('div', { class: 'bar' },
        h('span', { class: 'grow' }, rows.length ? `Records ${page * PAGE + 1}–${page * PAGE + slice.length} of ${rows.length}` : '',
          sel && sel.response_code !== '00' ? ` · RC ${sel.response_code} = ${rcText(sel.response_code)}` : ''),
        h('button', { class: 'fk', type: 'button', 'aria-label': 'First page', onclick: () => go(0) }, '|◄'),
        h('button', { class: 'fk', type: 'button', 'aria-label': 'Previous page', onclick: () => go(page - 1) }, '◄'),
        h('span', { class: 'mono' }, `${page + 1}/${pages}`),
        h('button', { class: 'fk', type: 'button', 'aria-label': 'Next page', onclick: () => go(page + 1) }, '►'),
        h('button', { class: 'fk', type: 'button', 'aria-label': 'Last page', onclick: () => go(pages - 1) }, '►|')),
    ]));
    showDetail();
  }
  function go(p) {
    const pages = Math.max(1, Math.ceil(rows.length / PAGE));
    page = Math.max(0, Math.min(pages - 1, p));
    sel = rows[page * PAGE] ?? null;
    render();
  }

  function showDetail() {
    out.replaceChildren();
    if (!sel) { detail.replaceChildren(); return; }
    const t = sel;
    const revBtn = canReverse(t) ? button('Reverse…', async (e) => { const r = await reverse(t, e.currentTarget, out); if (r?.ok) load(); }) : null;
    detail.replaceChildren(panel(`Detail — TX ${t.transaction_id}`, [
      kv([
        ['Received', ro(`${day(t.received_at)} ${when(t.received_at).slice(7)}`, { mono: true })],
        ['MTI / type', ro(`${t.mti} ${t.tx_type}`, { mono: true })],
        ['Terminal', ro(t.terminal_id, { mono: true })],
        ['Debit', ro(t.debit_account, { mono: true })],
        ['Credit', ro(t.credit_account, { mono: true })],
        ['Amount', ro(`${money(t.amount)} BAM`, { mono: true, right: true })],
        ['RRN', ro(t.rrn, { mono: true })],
        ['Narrative', ro(t.narrative)],
        ['Result', ro(`${t.status} · ${t.response_code} ${rcText(t.response_code).toUpperCase()}`, { tone: t.status === 'REJECTED' ? 'bad' : 'ok' })],
      ], { cols: 3 }),
    ], { actions: [h('a', { class: 'btn', href: `#/tx/${t.transaction_id}` }, 'Messages…'), h('a', { class: 'btn primary', href: `#/tx/${t.transaction_id}` }, 'Open'), revBtn] }));
  }

  setKeys([
    { key: 'F4', label: 'Clear', run: clear },
    { key: 'F7', label: 'Prev', run: () => go(page - 1) },
    { key: 'F8', label: 'Next', run: () => go(page + 1) },
    { key: 'F11', label: 'Print', run: () => window.print() },
  ]);
  await load();

  return h('div', { class: 'stack' },
    panel('Selection criteria', crit),
    results, detail, out,
    note('Declined requests are kept too (status REJECTED, with the response code that went back). Months later you can still answer "what happened to the payment with RRN X at terminal Y?", a question banks get asked every day.'));
}

// TXN <id>: one transaction, its legs and its messages.
export async function transactionPage({ params, setKeys }) {
  const [id] = params;
  const d = await api.get(`/bank/transactions/${id}`);
  const t = d.tx;
  const out = h('div');
  const revBtn = canReverse(t) ? button('Reverse… (0400)', async (e) => { const r = await reverse(t, e.currentTarget, out); if (r?.ok) setTimeout(() => location.reload(), 1200); }, 'danger') : null;
  const link = (n) => (n ? h('a', { class: 'mono', href: `#/account/${n}` }, n) : '');
  const sum = d.legs.reduce((s, l) => s + Number(l.amount), 0);
  setKeys([
    { key: 'F7', label: 'Prev tx', run: () => (location.hash = `#/tx/${Number(id) - 1}`) },
    { key: 'F8', label: 'Next tx', run: () => (location.hash = `#/tx/${Number(id) + 1}`) },
    { key: 'F11', label: 'Print', run: () => window.print() },
  ]);

  return h('div', { class: 'stack' },
    panel(`Header — TX ${t.transaction_id}`, kv([
      ['MTI', ro(`${t.mti} ${mtiText(t.mti)}`, { mono: true })],
      ['Processing', ro(`${t.processing_code} ${t.tx_type}${t.offline ? ' (OFFLINE ADVICE)' : ''}`, { mono: true })],
      ['Status', ro(t.status, { tone: t.status === 'REJECTED' ? 'bad' : t.status === 'REVERSED' ? 'warn' : 'ok' })],
      ['Response', ro(`${t.response_code} ${rcText(t.response_code).toUpperCase()}`, { tone: t.response_code === '00' ? 'ok' : 'bad' })],
      ['Amount', ro(`${money(t.amount)} ${t.currency}`, { mono: true, right: true })],
      ['Auth code', ro(t.auth_code, { mono: true })],
      ['Terminal / acq.', ro(`${t.terminal_id ?? ''} / ${t.acquirer_id ?? ''}`, { mono: true })],
      ['STAN / RRN', ro(`${t.stan ?? ''} / ${t.rrn ?? ''}`, { mono: true })],
      ['Business date', ro(day(t.business_date), { mono: true })],
      ['Idempotency key', ro(t.idempotency_key, { mono: true })],
      ['Card', ro(t.pan, { mono: true })],
      ['Operator', ro(t.operator_id ?? '', { mono: true })],
      ['Debit', h('div', { class: 'in ro' }, link(t.debit_account))],
      ['Credit', h('div', { class: 'in ro' }, link(t.credit_account))],
      ['Narrative', ro(t.narrative)],
      ['Received', ro(when(t.received_at), { mono: true })],
      ['Posted', ro(when(t.posted_at), { mono: true })],
      ['Reversal link', h('div', { class: 'in ro' }, t.original_transaction_id ? h('a', { href: `#/tx/${t.original_transaction_id}` }, `reverses tx ${t.original_transaction_id}`) : t.reversed_by_id ? h('a', { href: `#/tx/${t.reversed_by_id}` }, `reversed by tx ${t.reversed_by_id}`) : '')],
    ], { cols: 3 }), { actions: [h('a', { class: 'btn', href: '#/transactions' }, 'Journal…'), revBtn] }),
    out,
    panel('Ledger legs — double entry', [
      table([
        { label: 'Entry', n: true, key: 'entry_id' },
        { label: 'Account', render: (l) => link(l.account_number) },
        { label: 'Title', key: 'title' },
        { label: 'Debit', n: true, render: (l) => (l.amount < 0 ? amt(l.amount) : '') },
        { label: 'Credit', n: true, render: (l) => (l.amount > 0 ? amt(l.amount, { sign: true }) : '') },
        { label: 'Balance after', n: true, render: (l) => amt(l.balance_after) },
      ], d.legs, {
        empty: t.status === 'REJECTED' ? 'Declined: no legs were posted, nothing moved.' : 'No ledger legs: inquiries move no money.',
        foot: ['Sum', '', '', '', '', amt(sum)],
      }),
      d.legs.length ? note(`The legs sum to ${money(sum)}: every posting is balanced, or the database refuses to commit it.`) : null,
    ]),
    d.messages.length
      ? d.messages.map((m) => panel(`${m.direction} ${m.mti} ${mtiText(m.mti)}`, tabs([
        ['Fields', () => table([
          { label: 'DE', mono: true, render: ([k]) => k },
          { label: 'Name', render: ([k]) => fieldName(k) },
          { label: 'Value', mono: true, render: ([, v]) => v },
        ], Object.entries(m.fields ?? {}).filter(([k]) => k !== 'mti'), { empty: 'Not decoded.' })],
        ['CBS trace', () => traceView(m.processing_trace?.split('\n'))],
      ], m.processing_trace ? 1 : 0), { sub: `${when(m.logged_at)} · ${m.peer ?? ''}${m.response_code ? ` · RC ${m.response_code}` : ''}` }))
      : panel('Messages', h('div', { class: 'empty' }, 'No messages linked.')));
}
