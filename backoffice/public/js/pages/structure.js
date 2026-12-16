import { h, api, panel, money, pill, explain, ago } from '../lib.js';

function node(label, meta, children = [], { open = true, kind = '' } = {}) {
  const hasKids = children.length > 0;
  const el = h('li', { class: `tree-node ${kind} ${open ? 'open' : ''}` },
    h('div', { class: 'tree-row', onclick: hasKids ? () => el.classList.toggle('open') : undefined },
      h('span', { class: `twisty ${hasKids ? '' : 'leaf'}` }, hasKids ? '▸' : '·'),
      h('span', { class: 'tree-label' }, label),
      h('span', { class: 'tree-meta' }, meta)),
    hasKids ? h('ul', {}, children) : null);
  return el;
}

export async function structurePage() {
  const t = await api.get('/bank/hierarchy');

  const branchNodes = t.branches.map((b) =>
    node(h('span', {}, h('span', { class: 'kind' }, 'BRANCH'), ` ${b.branch_code} ${b.name}`), pill(b.status), [
      node(h('span', {}, h('span', { class: 'kind' }, 'CUSTOMERS'), ` ${b.customers.length}`), '', b.customers.map((c) =>
        node(h('span', {}, h('span', { class: 'kind' }, 'CIF'), ` ${c.cif} `, h('strong', {}, `${c.first_name} ${c.last_name}`)), pill(c.status),
          c.accounts.map((a) =>
            node(h('span', {}, h('span', { class: 'kind' }, 'ACCOUNT'), ' ', h('a', { href: `#/account/${a.account_number}` }, a.account_number)),
              h('span', {}, h('span', { class: `num ${a.balance < 0 ? 'neg' : ''}` }, `${money(a.balance)} BAM`), ' ', pill(a.status)),
              a.cards.map((k) => node(
                h('span', {}, h('span', { class: 'kind' }, 'CARD'), ` ${k.pan} `, h('span', { class: 'muted' }, `exp ${k.expiry.slice(2)}/${k.expiry.slice(0, 2)}${k.uid ? ` · RFID ${k.uid}` : ''}`)),
                pill(k.status), [], { kind: 'leaf' })))),
          { open: false })), { open: true }),
      node(h('span', {}, h('span', { class: 'kind' }, 'GENERAL LEDGER'), ` ${b.glAccounts.length} internal accounts`), '', b.glAccounts.map((a) =>
        node(h('span', {}, h('span', { class: 'kind' }, a.gl_nature), ' ', h('a', { href: `#/account/${a.account_number}` }, a.account_number), ` ${a.title}`),
          h('span', { class: `num ${a.balance < 0 ? 'neg' : ''}` }, `${money(a.balance)} BAM`))), { open: false }),
      node(h('span', {}, h('span', { class: 'kind' }, 'CHANNELS'), ' bank-owned terminals'), '', b.channels.map((c) =>
        node(h('span', {}, h('span', { class: 'kind' }, c.terminal_class), ` ${c.terminal_id} `, h('span', { class: 'muted' }, c.description ?? '')),
          h('span', {}, h('span', { class: 'muted' }, `seen ${ago(c.last_seen_at)} `), pill(c.status)))), { open: false }),
    ]));

  const merchantNodes = t.merchants.map((m) =>
    node(h('span', {}, h('span', { class: 'kind' }, 'MERCHANT'), ` ${m.merchant_id} `, h('strong', {}, m.name)),
      h('span', { class: 'muted' }, 'settles to ', h('a', { href: `#/account/${m.settlement_account}` }, m.settlement_account)),
      m.terminals.map((x) => node(
        h('span', {}, h('span', { class: 'kind' }, 'POS'), ` ${x.terminal_id} `, h('span', { class: 'muted' }, x.description ?? '')),
        h('span', {}, h('span', { class: 'muted' }, `offline limit ${money(x.offline_limit)} · ${x.signed_on ? 'signed on' : 'signed off'} · seen ${ago(x.last_seen_at)} `), pill(x.status))))));

  return h('div', { class: 'page' },
    h('div', { class: 'page-head' }, h('h1', {}, 'Bank structure'), h('p', { class: 'sub' }, 'Who belongs to what, from the institution down to the plastic.')),
    h('div', { class: 'grid-2 wide-left' },
      panel('Issuing side: the bank and its customers',
        h('ul', { class: 'tree' }, node(h('span', {}, h('span', { class: 'kind' }, 'BANK'), ` ${t.bank.bank_code} `, h('strong', {}, t.bank.name)), `${t.bank.country} · ${t.bank.base_currency}`, branchNodes))),
      h('div', {},
        panel('Acquiring side: merchants and their terminals',
          merchantNodes.length ? h('ul', { class: 'tree' }, merchantNodes) : h('div', { class: 'empty' }, 'No merchants yet. Register a POS terminal in Operations, or seed the demo bank in the Playground.')),
        explain(
          h('p', {}, h('strong', {}, 'Issuing vs acquiring. '), 'A bank that gives customers cards is the ', h('em', {}, 'issuer'), '; a bank that gives shops terminals is the ', h('em', {}, 'acquirer'), '. Card networks (Visa, Mastercard) exist because these are usually different banks. MAREX is both, so a purchase never leaves the building.'),
          h('p', {}, h('strong', {}, 'Identifiers. '), 'Customers are known by their CIF (Customer Information File number). Accounts carry an IBAN-shaped number with two layers of check digits. Cards carry a PAN that starts with the bank\'s BIN (777001) and ends in a Luhn check digit. Internal surrogate keys never leave the database.')))));
}
