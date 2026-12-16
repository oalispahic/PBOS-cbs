import { h, api, panel, stat, table, money, moneyCell, explain, pill, rcPill, when, button, busy, exchangeView } from '../lib.js';

export async function overviewPage() {
  const [o, recent] = await Promise.all([api.get('/bank/overview'), api.get('/bank/transactions?limit=12')]);
  const i = o.info;
  const balanced = Number(i.recon_breaks) === 0 && Number(i.ledger_total) === 0;
  const reconResult = h('div');

  return h('div', { class: 'page' },
    h('div', { class: 'page-head' },
      h('h1', {}, i.name),
      h('p', { class: 'sub' }, `Bank code ${i.bank_code} · ${i.country} · base currency ${i.base_currency} · business date ${i.business_date}`)),

    h('div', { class: 'stats' },
      stat('Customer deposits', h('span', { class: 'num' }, `${money(i.customer_deposits)} BAM`), 'what the bank owes its customers'),
      stat('Customers', i.customers, `${i.customer_accounts} accounts`),
      stat('Cards', `${i.active_cards} active`, `${i.cards} issued in total`),
      stat('POS terminals', i.pos_terminals, `${i.branches} branch(es)`),
      stat('Transactions, 24h', i.tx_24h, `${i.rejected_24h} rejected`),
      stat('Books', pill(balanced ? 'BALANCED' : 'BREAK', balanced ? 'ok' : 'bad'), `${i.ledger_entries} ledger entries, sum ${money(i.ledger_total)}`)),

    h('div', { class: 'grid-2' },
      panel('Trial balance', [
        table([
          { label: 'Nature', key: 'nature' },
          { label: 'Class', key: 'account_class' },
          { label: 'Accounts', key: 'accounts', align: 'right' },
          { label: 'Ledger total', align: 'right', render: (r) => moneyCell(r.total) },
        ], o.trialBalance),
        explain('Double entry means every transaction\'s legs sum to zero, so the whole bank sums to zero too. Customer money shows as a positive LIABILITY (the bank owes it); cash in the vault is an ASSET and shows negative in this sign convention. Opening capital is the EQUITY the "free money" was created from.'),
      ], {
        actions: [button('Run reconciliation', async (e) => {
          const r = await busy(e.target, api.post('/ops/reconcile'));
          reconResult.replaceChildren(exchangeView(r, { title: 'Reconciliation (0600 / 960000)' }));
        })],
      }),
      panel('General ledger accounts', [
        table([
          { label: 'Account', render: (r) => h('a', { href: `#/account/${r.account_number}` }, r.account_number) },
          { label: 'Title', key: 'title' },
          { label: 'Nature', key: 'gl_nature' },
          { label: 'Balance', align: 'right', render: (r) => moneyCell(r.balance) },
        ], o.glAccounts),
        explain('GL (general ledger) accounts are the bank\'s own internal accounts. Every customer movement has a GL account on the other side: a cash deposit debits CASH IN VAULT, an opening allowance debits OPENING CAPITAL.'),
      ])),
    reconResult,

    panel('Latest transactions', table([
      { label: 'Tx', render: (r) => h('a', { href: `#/tx/${r.transaction_id}` }, r.transaction_id) },
      { label: 'Received', render: (r) => when(r.received_at) },
      { label: 'Type', key: 'tx_type' },
      { label: 'Terminal', key: 'terminal_id' },
      { label: 'Narrative', key: 'narrative' },
      { label: 'Amount', align: 'right', render: (r) => moneyCell(r.amount) },
      { label: 'Result', render: (r) => r.status === 'POSTED' ? pill(r.status) : rcPill(r.response_code) },
    ], recent, { onRow: (r) => (location.hash = `#/tx/${r.transaction_id}`), empty: 'No transactions yet. Seed the demo bank from the Playground.' }),
    { actions: [h('a', { class: 'btn ghost', href: '#/transactions' }, 'All transactions')] }));
}
