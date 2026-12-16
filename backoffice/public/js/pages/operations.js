import { h, api, panel, explain, field, input, select, formData, busy, exchangeView, toast, money } from '../lib.js';

export async function operationsPage() {
  const [customers, accounts, cards] = await Promise.all([api.get('/bank/customers'), api.get('/bank/accounts'), api.get('/playground/cards')]);
  const customerAccounts = accounts.filter((a) => a.account_class === 'CUSTOMER');
  const accountOptions = (list) => list.map((a) => ({ value: a.account_number, label: `${a.account_number} · ${a.first_name ? `${a.first_name} ${a.last_name}` : a.title} · ${money(a.balance)}` }));
  const out = h('div', { class: 'op-result' });

  function form(title, code, explanation, fields, endpoint, { transform } = {}) {
    const f = h('form', { class: 'op-form', onsubmit: async (e) => {
      e.preventDefault();
      const btn = f.querySelector('button');
      try {
        const body = transform ? transform(formData(f)) : formData(f);
        const r = await busy(btn, api.post(endpoint, body));
        out.replaceChildren(exchangeView(r, { title }));
        out.scrollIntoView({ behavior: 'smooth', block: 'start' });
        toast(r.ok ? `${title}: approved` : `${title}: ${r.responseCode} ${r.responseText}`, r.ok ? 'ok' : 'bad');
      } catch (err) {
        toast(err.message, 'bad');
      }
    } },
      h('div', { class: 'op-head' }, h('h3', {}, title), h('span', { class: 'mono muted' }, code)),
      h('p', { class: 'sub' }, explanation),
      fields,
      h('button', { class: 'btn primary', type: 'submit' }, 'Send to CBS'));
    return f;
  }

  return h('div', { class: 'page' },
    h('div', { class: 'page-head' }, h('h1', {}, 'Operations'), h('p', { class: 'sub' }, 'Staff actions. Each one becomes an ISO 8583 message to the CBS; nothing here writes to the database directly.')),
    explain('The back-office database user can only SELECT. To change anything it must ask the CBS, the same way a terminal does, so every change is validated by the same rules, logged in the message log and written to the journal. This is the "single writer" principle real cores follow.'),
    h('div', { class: 'op-grid' },
      panel('Customers and accounts', [
        form('New customer', '0600 / 910000', 'Creates a CIF record. Accounts and cards hang off it.', [
          field('First name', input('firstName', { required: true })),
          field('Last name', input('lastName', { required: true })),
        ], '/ops/customer'),
        form('Open account', '0600 / 920000', 'Opens a current account with an IBAN-shaped number (two layers of MOD 97-10 check digits).', [
          field('Customer', select('cif', customers.map((c) => ({ value: c.cif, label: `${c.cif} · ${c.first_name} ${c.last_name}` })))),
          field('Title', input('title', { placeholder: 'optional' })),
        ], '/ops/account'),
      ]),
      panel('Cards', [
        form('Issue card', '0600 / 930000', 'Generates a PAN (BIN 777001 + Luhn digit) and links the RFID/NFC tag UID to it.', [
          field('Account', select('account', accountOptions(customerAccounts))),
          field('RFID / NFC UID', input('uid', { placeholder: 'e.g. 04A1B2C3 (hex, optional)' }), 'Read it with the reader; leave empty for a PAN-only card.'),
          field('Name on card', input('name', { placeholder: 'defaults to the customer name' })),
        ], '/ops/card'),
        form('Change card status', '0600 / 940000', 'BLOCKED can be lifted. LOST, STOLEN and CLOSED are final: the customer gets a new card.', [
          field('Card', select('cardId', cards.map((k) => ({ value: k.card_id, label: `${k.pan} · ${k.cardholder_name} · ${k.status}` })))),
          field('New status', select('status', ['BLOCKED', 'ACTIVE', 'LOST', 'STOLEN', 'CLOSED'])),
          field('Reason', input('reason', { placeholder: 'e.g. customer called' })),
        ], '/ops/card-status'),
      ]),
      panel('Teller (cash)', [
        form('Cash deposit', '0200 / 210000', 'Customer hands over cash: debit GL CASH IN VAULT, credit the customer. Sent as terminal TELLER01.', [
          field('Account', select('account', accountOptions(customerAccounts))),
          field('Amount (BAM)', input('amount', { required: true, inputmode: 'decimal', placeholder: '20.00' })),
        ], '/ops/deposit'),
        form('Cash withdrawal', '0200 / 010000', 'The reverse: debit the customer (funds checked), credit the vault.', [
          field('Account', select('account', accountOptions(customerAccounts))),
          field('Amount (BAM)', input('amount', { required: true, inputmode: 'decimal' })),
        ], '/ops/withdrawal'),
      ]),
      panel('Transfers', [
        form('Transfer', '0200 / 400000', 'Field 102 to field 103. From a GL account it goes out as BACKOFF1 (a privilege); between customers as the online channel WEB00001.', [
          field('From', select('from', accountOptions(accounts))),
          field('To', select('to', accountOptions(accounts))),
          field('Amount (BAM)', input('amount', { required: true, inputmode: 'decimal' })),
          field('Memo', input('memo', { placeholder: 'e.g. OPENING ALLOWANCE' })),
        ], '/ops/transfer'),
      ]),
      panel('Acquiring', [
        form('Register POS terminal', '0600 / 950000', 'A terminal belongs to a merchant; the merchant\'s purchases settle to one account. A new merchant ID creates the merchant.', [
          field('Terminal ID', input('terminalId', { required: true, maxlength: 8, placeholder: 'POS00004' }), 'Exactly what the device will send in field 41.'),
          field('Merchant ID', input('merchantId', { required: true, maxlength: 15, placeholder: 'DINNERTABLE' })),
          field('Merchant name', input('merchantName', { placeholder: 'only for a new merchant' })),
          field('Settlement account', select('settlementAccount', accountOptions(customerAccounts))),
          field('Offline limit (BAM)', input('offlineLimit', { placeholder: '20.00' })),
          field('Description', input('description', { placeholder: 'Cardputer #2' })),
        ], '/ops/terminal'),
      ])),
    out);
}
