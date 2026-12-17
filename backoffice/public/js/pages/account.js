import { h, api, panel, note, table, kv, ro, amt, money, word, when, day } from '../lib.js';

// ACCT <number>: account enquiry and statement.
export async function accountPage({ params, setKeys }) {
  const [number] = params;
  const d = await api.get(`/bank/accounts/${encodeURIComponent(number)}`);
  const a = d.account;
  const recOk = Number(d.recon?.difference ?? 0) === 0;
  setKeys([{ key: 'F11', label: 'Print', run: () => window.print() }]);

  return h('div', { class: 'stack' },
    h('div', { class: 'cols' },
      panel(`Account — ${a.account_number}`, kv([
        ['Account number', ro(a.account_number, { mono: true })],
        ['Title', ro(a.title)],
        a.account_class === 'GL'
          ? ['Class', ro(`GENERAL LEDGER · ${a.gl_nature}`)]
          : ['Owner', h('div', { class: 'inl' }, ro(a.cif, { mono: true, width: '100px' }), h('a', { href: `#/structure/${a.cif}` }, `${a.first_name} ${a.last_name}`))],
        ['Status', ro(a.status, { tone: a.status === 'ACTIVE' ? 'ok' : 'bad', width: '100px' })],
        ['Branch / ccy', h('div', { class: 'inl' }, ro(a.branch_code, { mono: true, width: '40px' }), ro(a.currency, { mono: true, width: '50px' }))],
        ['Opened', ro(day(a.opened_at), { mono: true, width: '110px' })],
      ])),
      panel('Balance', kv([
        ['Posted balance', ro(`${money(a.balance)} ${a.currency}`, { mono: true, right: true, tone: a.balance < 0 ? 'neg' : '' })],
        ['Ledger check', h('div', { class: 'inl' }, ro(recOk ? 'MATCHES' : 'BREAK', { tone: recOk ? 'ok' : 'bad', width: '90px' }), h('span', {}, `cached ${money(d.recon?.cached_balance)} / ledger ${money(d.recon?.ledger_balance)}`))],
        ['Overdraft', ro(a.allow_negative ? 'ALLOWED' : 'NOT ALLOWED', { width: '110px' })],
        ['Entries', ro(d.entries.length, { mono: true, right: true, width: '110px' })],
      ]), { actions: [h('a', { class: 'btn', href: `#/transactions` }, 'Journal…'), a.account_class !== 'GL' ? h('a', { class: 'btn', href: '#/operations/card' }, 'Issue card…') : null] })),
    d.cards.length ? panel('Cards on this account', table([
      { label: 'PAN', mono: true, key: 'pan' },
      { label: 'RFID UID', mono: true, render: (k) => k.uid ?? '' },
      { label: 'Cardholder', key: 'cardholder_name' },
      { label: 'Expiry', mono: true, render: (k) => `${k.expiry.slice(2)}/${k.expiry.slice(0, 2)}` },
      { label: 'Status', render: (k) => [word(k.status), k.status_reason ? ` ${k.status_reason}` : ''] },
    ], d.cards)) : null,
    panel('Statement — ledger entries, newest first', [
      table([
        { label: 'Entry', n: true, key: 'entry_id' },
        { label: 'Booked', render: (e) => when(e.created_at) },
        { label: 'Value date', mono: true, render: (e) => day(e.business_date) },
        { label: 'Tx', n: true, render: (e) => h('a', { href: `#/tx/${e.transaction_id}` }, e.transaction_id) },
        { label: 'Narrative', render: (e) => [e.narrative ?? e.tx_type, e.status === 'REVERSED' ? h('span', { class: 'warn' }, ' REVERSED') : null] },
        { label: 'Debit', n: true, render: (e) => (e.amount < 0 ? amt(e.amount) : '') },
        { label: 'Credit', n: true, render: (e) => (e.amount > 0 ? amt(e.amount, { sign: true }) : '') },
        { label: 'Balance', n: true, render: (e) => amt(e.balance_after) },
      ], d.entries, { empty: 'No entries: nothing has ever been posted to this account.', onRow: (e) => (location.hash = `#/tx/${e.transaction_id}`) }),
      note('The only source of truth for the balance. Each line is one leg of a double-entry posting; the running balance is stored with it, as on a printed statement. Nothing is edited or deleted: a reversal is a new line the other way.'),
    ]));
}
