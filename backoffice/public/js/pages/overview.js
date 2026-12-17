import { h, api, panel, note, table, kv, ro, amt, money, word, rcWord, when, day, button, busy, exchangeView, report } from '../lib.js';

// BANK.SUMMARY: the bank's position at a glance.
export async function overviewPage({ setKeys }) {
  const [o, recent, tree] = await Promise.all([
    api.get('/bank/overview'), api.get('/bank/transactions?limit=8'), api.get('/bank/hierarchy'),
  ]);
  const i = o.info;
  const balanced = Number(i.recon_breaks) === 0 && Number(i.ledger_total) === 0;
  const branch = tree.branches?.[0];
  const reconOut = h('div');

  async function reconcile(btn) {
    const r = await busy(btn, api.post('/ops/reconcile'));
    reconOut.replaceChildren(exchangeView(r, { title: 'Reconciliation — 0600 / 960000' }));
    reconOut.scrollIntoView({ behavior: 'smooth', block: 'start' });
    await report(r, 'Reconciliation');
  }
  const reconBtn = button('Run reconciliation', (e) => reconcile(e.currentTarget), 'primary');
  setKeys([
    { key: 'F9', label: 'Reconcile', run: () => reconcile(reconBtn) },
    { key: 'F11', label: 'Print', run: () => window.print() },
  ]);

  const tb = o.trialBalance;
  const tbTotal = tb.reduce((s, r) => s + Number(r.total), 0);
  const tbAccts = tb.reduce((s, r) => s + Number(r.accounts), 0);

  return h('div', { class: 'stack' },
    h('div', { class: 'cols' },
      panel('Institution', kv([
        ['Bank code', ro(i.bank_code, { mono: true, width: '60px' })],
        ['Name', ro(i.name)],
        ['Country / currency', h('div', { class: 'inl' }, ro(i.country, { mono: true, width: '40px' }), ro(i.base_currency, { mono: true, width: '50px' }))],
        ['Branch', h('div', { class: 'inl' }, ro(branch?.branch_code, { mono: true, width: '40px' }), h('span', {}, branch?.name ?? ''), word(branch?.status ?? ''))],
        ['Business date', ro(day(i.business_date), { mono: true, width: '110px' })],
        ['Books', h('div', { class: 'inl' }, ro(balanced ? 'BALANCED' : 'BREAK', { tone: balanced ? 'ok' : 'bad', width: '80px' }), h('span', {}, `${i.ledger_entries} ledger entries, sum ${money(i.ledger_total)}`))],
        ['Authorizations', h('div', { class: 'inl' }, ro(i.authorization ?? 'OPEN', { tone: i.authorization === 'STOPPED' ? 'bad' : 'ok', width: '80px' }), i.authorization === 'STOPPED' ? h('span', {}, i.authorization_reason) : null)],
      ])),
      panel('Position', h('div', { class: 'kv', style: { gridTemplateColumns: '120px 110px minmax(0, 1fr)' } },
        [
          ['Customer deposits', money(i.customer_deposits), 'BAM owed to customers'],
          ['Customers', i.customers, `${i.customer_accounts} accounts`],
          ['Cards active', i.active_cards, `${i.cards} issued in total`],
          ['POS terminals', i.pos_terminals, `${i.branches} branch(es)`],
          ['Transactions 24h', i.tx_24h, h('span', { class: Number(i.rejected_24h) ? 'neg' : '' }, `${i.rejected_24h} rejected`)],
          ['Ledger sum', money(i.ledger_total), 'double entry holds'],
        ].map(([k, v, x]) => [h('span', {}, k), ro(v, { mono: true, right: true }), h('span', {}, x)])))),
    h('div', { class: 'cols' },
      panel('Trial balance', [
        table([
          { label: 'Nature', key: 'nature' },
          { label: 'Class', key: 'account_class' },
          { label: 'Accts', key: 'accounts', n: true },
          { label: 'Ledger total', n: true, render: (r) => amt(r.total) },
        ], tb, { foot: ['Total', '', tbAccts, amt(tbTotal)] }),
      ], { actions: [button('Print', () => window.print()), reconBtn] }),
      panel('General ledger accounts', [
        table([
          { label: 'Account', mono: true, render: (r) => h('a', { href: `#/account/${r.account_number}` }, r.account_number) },
          { label: 'Title', key: 'title' },
          { label: 'Nature', key: 'gl_nature' },
          { label: 'Balance', n: true, render: (r) => amt(r.balance) },
        ], o.glAccounts),
        note('Sign convention: customer money is a positive LIABILITY (the bank owes it); vault cash is an ASSET and shows negative. Every posting sums to zero, so the whole bank does too.'),
      ])),
    reconOut,
    panel('Latest transactions', table([
      { label: 'Tx', n: true, render: (r) => h('a', { href: `#/tx/${r.transaction_id}` }, r.transaction_id) },
      { label: 'Received', render: (r) => when(r.received_at) },
      { label: 'MTI', mono: true, key: 'mti' },
      { label: 'Type', key: 'tx_type' },
      { label: 'Terminal', key: 'terminal_id' },
      { label: 'Debit', mono: true, key: 'debit_account' },
      { label: 'Credit', mono: true, key: 'credit_account' },
      { label: 'Amount', n: true, render: (r) => amt(r.amount) },
      { label: 'Status', render: (r) => word(r.status) },
      { label: 'RC', render: (r) => r.response_code },
    ], recent, {
      empty: 'No transactions yet. Create the demo bank in the Terminal simulator.',
      onRow: (r) => (location.hash = `#/tx/${r.transaction_id}`),
      bad: (r) => r.status === 'REJECTED',
    }), { actions: [h('a', { class: 'btn', href: '#/transactions' }, 'All transactions…')] }));
}
