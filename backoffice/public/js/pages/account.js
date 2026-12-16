import { h, api, panel, table, moneyCell, money, pill, when, explain, stat } from '../lib.js';

export async function accountPage({ params }) {
  const [number] = params;
  const d = await api.get(`/bank/accounts/${encodeURIComponent(number)}`);
  const a = d.account;
  const owner = a.account_class === 'GL' ? `General ledger · ${a.gl_nature}` : `${a.first_name} ${a.last_name} · CIF ${a.cif}`;
  const recOk = Number(d.recon?.difference ?? 0) === 0;

  return h('div', { class: 'page' },
    h('div', { class: 'page-head' },
      h('h1', { class: 'mono' }, a.account_number),
      h('p', { class: 'sub' }, `${a.title} · ${owner} · branch ${a.branch_code} · opened ${when(a.opened_at)}`)),
    h('div', { class: 'stats' },
      stat('Posted balance', h('span', { class: `num ${a.balance < 0 ? 'neg' : ''}` }, `${money(a.balance)} ${a.currency}`)),
      stat('Status', pill(a.status)),
      stat('Ledger check', pill(recOk ? 'MATCHES' : 'BREAK', recOk ? 'ok' : 'bad'), `cached ${money(d.recon?.cached_balance)} vs ledger ${money(d.recon?.ledger_balance)}`),
      stat('Overdraft', a.allow_negative ? 'allowed' : 'not allowed', a.account_class === 'GL' ? 'internal accounts may go negative' : 'customer accounts may not')),
    d.cards.length ? panel('Cards on this account', table([
      { label: 'PAN', render: (k) => h('span', { class: 'mono' }, k.pan) },
      { label: 'RFID UID', render: (k) => h('span', { class: 'mono' }, k.uid ?? '') },
      { label: 'Cardholder', key: 'cardholder_name' },
      { label: 'Expiry', render: (k) => `${k.expiry.slice(2)}/${k.expiry.slice(0, 2)}` },
      { label: 'Status', render: (k) => h('span', {}, pill(k.status), k.status_reason ? h('span', { class: 'muted' }, ` ${k.status_reason}`) : null) },
    ], d.cards)) : null,
    panel('Statement (ledger entries, newest first)', [
      table([
        { label: 'Entry', key: 'entry_id' },
        { label: 'Booked', render: (e) => when(e.created_at) },
        { label: 'Value date', key: 'business_date' },
        { label: 'Tx', render: (e) => h('a', { href: `#/tx/${e.transaction_id}` }, e.transaction_id) },
        { label: 'Narrative', render: (e) => h('span', {}, e.narrative ?? e.tx_type, e.status === 'REVERSED' ? h('span', {}, ' ', pill('REVERSED')) : null) },
        { label: 'Debit', align: 'right', render: (e) => (e.amount < 0 ? moneyCell(e.amount) : '') },
        { label: 'Credit', align: 'right', render: (e) => (e.amount > 0 ? moneyCell(e.amount, { sign: true }) : '') },
        { label: 'Balance', align: 'right', render: (e) => moneyCell(e.balance_after) },
      ], d.entries, { empty: 'No entries: nothing has ever been posted to this account.', onRow: (e) => (location.hash = `#/tx/${e.transaction_id}`) }),
      explain('This is the account\'s financial history, and the only source of truth for its balance. Each line is one leg of a double-entry posting; the running balance is stored with the entry, exactly as on a printed bank statement. Nothing is ever edited or deleted here: a reversal shows up as a new line in the opposite direction.'),
    ]));
}
