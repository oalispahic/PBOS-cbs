import { h, api, panel, table, moneyCell, pill, rcPill, when, explain, select, input, button, busy, exchangeView, toast, mtiText, fieldName } from '../lib.js';

export async function transactionsPage() {
  const list = h('div');
  const filters = h('form', { class: 'filters', onsubmit: (e) => { e.preventDefault(); load(); } },
    select('status', ['', 'POSTED', 'REJECTED', 'REVERSED'].map((s) => ({ value: s, label: s || 'Any status' }))),
    select('type', ['', 'PURCHASE', 'TRANSFER', 'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'BALANCE_INQUIRY', 'REVERSAL'].map((s) => ({ value: s, label: s || 'Any type' }))),
    input('terminal', { placeholder: 'Terminal ID' }),
    input('account', { placeholder: 'Account number' }),
    h('button', { class: 'btn', type: 'submit' }, 'Filter'));

  async function load() {
    const params = new URLSearchParams([...new FormData(filters).entries()].filter(([, v]) => v));
    const rows = await api.get(`/bank/transactions?${params}`);
    list.replaceChildren(table([
      { label: 'Tx', render: (r) => h('a', { href: `#/tx/${r.transaction_id}` }, r.transaction_id) },
      { label: 'Received', render: (r) => when(r.received_at) },
      { label: 'MTI', render: (r) => h('span', { class: 'mono', title: mtiText(r.mti) }, r.mti) },
      { label: 'Type', render: (r) => h('span', {}, r.tx_type, r.offline ? h('span', {}, ' ', pill('OFFLINE', 'warn')) : null) },
      { label: 'Terminal', key: 'terminal_id' },
      { label: 'RRN', render: (r) => h('span', { class: 'mono' }, r.rrn ?? '') },
      { label: 'Card', render: (r) => h('span', { class: 'mono' }, r.pan ?? '') },
      { label: 'Debit', render: (r) => h('span', { class: 'mono small' }, r.debit_account ?? '') },
      { label: 'Credit', render: (r) => h('span', { class: 'mono small' }, r.credit_account ?? '') },
      { label: 'Amount', align: 'right', render: (r) => moneyCell(r.amount) },
      { label: 'Status', render: (r) => pill(r.status) },
      { label: 'RC', render: (r) => rcPill(r.response_code) },
    ], rows, { onRow: (r) => (location.hash = `#/tx/${r.transaction_id}`), rowClass: (r) => (r.status === 'REJECTED' ? 'dim' : '') }));
  }
  await load();

  return h('div', { class: 'page' },
    h('div', { class: 'page-head' }, h('h1', {}, 'Transactions'), h('p', { class: 'sub' }, 'Every financial request the bank ever received, approved or not.')),
    panel('Journal of transactions', [filters, list]),
    explain('Declined requests are kept too (status REJECTED, with the response code that went back). Months later you can still answer "what happened to the payment with RRN X at terminal Y?", which is a question banks get asked every day.'));
}

export async function transactionPage({ params }) {
  const [id] = params;
  const d = await api.get(`/bank/transactions/${id}`);
  const t = d.tx;
  const result = h('div');
  const canReverse = t.status === 'POSTED' && t.tx_type !== 'BALANCE_INQUIRY' && t.tx_type !== 'REVERSAL';

  const facts = [
    ['Type', `${t.tx_type}${t.offline ? ' (offline advice)' : ''}`],
    ['Status', pill(t.status)],
    ['Response', rcPill(t.response_code)],
    ['Amount', h('span', {}, moneyCell(t.amount), ` ${t.currency}`)],
    ['Auth code', t.auth_code ?? ''],
    ['Business date', t.business_date],
    ['Terminal / acquirer', `${t.terminal_id ?? ''} / ${t.acquirer_id ?? ''}`],
    ['STAN / RRN', h('span', { class: 'mono' }, `${t.stan ?? ''} / ${t.rrn ?? ''}`)],
    ['Idempotency key', h('span', { class: 'mono' }, t.idempotency_key)],
    ['Card', h('span', { class: 'mono' }, t.pan ?? '')],
    ['Debit account', t.debit_account ? h('a', { href: `#/account/${t.debit_account}` }, t.debit_account) : ''],
    ['Credit account', t.credit_account ? h('a', { href: `#/account/${t.credit_account}` }, t.credit_account) : ''],
    ['Narrative', t.narrative ?? ''],
    ['Received / posted', `${when(t.received_at)} / ${when(t.posted_at)}`],
    ['Reverses', t.original_transaction_id ? h('a', { href: `#/tx/${t.original_transaction_id}` }, `tx ${t.original_transaction_id}`) : ''],
    ['Reversed by', t.reversed_by_id ? h('a', { href: `#/tx/${t.reversed_by_id}` }, `tx ${t.reversed_by_id}`) : ''],
  ].filter(([, v]) => v !== '' && v !== null);

  return h('div', { class: 'page' },
    h('div', { class: 'page-head' },
      h('h1', {}, `Transaction ${t.transaction_id}`),
      h('p', { class: 'sub' }, `${t.mti} ${mtiText(t.mti)} · processing code ${t.processing_code}`)),
    h('div', { class: 'grid-2 wide-right' },
      panel('Header', h('dl', { class: 'facts' }, facts.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])), {
        actions: canReverse ? [button('Reverse (0400)', async (e) => {
          if (!confirm(`Post a reversal of transaction ${t.transaction_id}? The original stays in the ledger; a mirror-image transaction is added.`)) return;
          const r = await busy(e.target, api.post('/ops/reversal', { transactionId: t.transaction_id }));
          result.replaceChildren(exchangeView(r, { title: 'Operator reversal' }));
          toast(r.ok ? 'Reversal posted' : `Reversal declined: ${r.responseCode}`, r.ok ? 'ok' : 'bad');
        }, 'danger')] : undefined,
      }),
      panel('Ledger legs (double entry)', [
        table([
          { label: 'Entry', key: 'entry_id' },
          { label: 'Account', render: (l) => h('a', { href: `#/account/${l.account_number}` }, l.account_number) },
          { label: 'Title', key: 'title' },
          { label: 'Debit', align: 'right', render: (l) => (l.amount < 0 ? moneyCell(l.amount) : '') },
          { label: 'Credit', align: 'right', render: (l) => (l.amount > 0 ? moneyCell(l.amount, { sign: true }) : '') },
          { label: 'Balance after', align: 'right', render: (l) => moneyCell(l.balance_after) },
        ], d.legs, { empty: t.status === 'REJECTED' ? 'Declined: no legs were posted, nothing moved.' : 'No ledger legs (inquiries move no money).' }),
        d.legs.length ? h('p', { class: 'sub' }, `Sum of legs: ${d.legs.reduce((s, l) => s + l.amount, 0)} (always zero).`) : null,
      ])),
    result,
    panel('Messages on the wire for this transaction', d.messages.length ? d.messages.map((m) =>
      h('details', { class: 'msg', open: m.direction === 'OUT' },
        h('summary', {}, h('span', { class: `dir ${m.direction}` }, m.direction), h('span', { class: 'mono' }, ` ${m.mti} `), m.response_code ? rcPill(m.response_code) : '', h('span', { class: 'muted' }, ` ${when(m.logged_at)} · ${m.peer ?? ''}`)),
        m.fields ? h('div', { class: 'table-wrap' }, h('table', { class: 'fields' }, h('tbody', {}, Object.entries(m.fields).filter(([k]) => k !== 'mti').map(([k, v]) => h('tr', {}, h('td', { class: 'mono' }, k), h('td', {}, fieldName(k)), h('td', { class: 'mono' }, v)))))) : null,
        m.processing_trace ? h('pre', { class: 'trace' }, m.processing_trace) : null)) : h('div', { class: 'empty' }, 'No messages linked.')));
}
