import { h, api, panel, note, table, kv, ro, amt, money, word, ago, when, button, busy, dialog, confirmDialog, toast, report } from '../lib.js';

// BANK.STRUCTURE: the issuing side as a tree (bank, branch, customers,
// accounts, cards) with a properties pane, and the acquiring side
// (merchants, terminals) as a table.

function node(label, { open = true, children = [], meta } = {}) {
  const kids = h('div', { class: `tc ${open ? '' : 'closed'}` }, children);
  const pm = h('button', { class: `pm ${children.length ? '' : 'leaf'}`, type: 'button', 'aria-label': open ? 'Collapse' : 'Expand', 'aria-expanded': String(open) }, open ? '−' : '+');
  pm.addEventListener('click', () => {
    const closed = kids.classList.toggle('closed');
    pm.textContent = closed ? '+' : '−';
    pm.setAttribute('aria-expanded', String(!closed));
  });
  return h('div', {}, h('div', { class: 'tn' }, pm, h('span', { class: 'fo' }), h('span', { class: 'lbl' }, label), meta ? h('span', { class: 'meta' }, meta) : null), children.length ? kids : null);
}

export async function structurePage({ params, setKeys }) {
  const t = await api.get('/bank/hierarchy');
  const customers = t.branches.flatMap((b) => b.customers);
  // Find a customer by name, CIF, account digits, card digits or RFID UID.
  const fold = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const hay = (c) => fold(`${c.cif} ${c.first_name} ${c.last_name} ${c.status} ${c.tag ? `@${c.tag} ${c.tag}` : ''} ${c.accounts.map((a) => `${a.account_number} ${a.cards.map((k) => `${k.pan} ${k.uid ?? ''}`).join(' ')}`).join(' ')}`);
  const matches = (c, q) => fold(q).split(/\s+/).filter(Boolean).every((w) => hay(c).includes(w));
  const initial = decodeURIComponent(params[0] ?? '');
  let selected = customers.find((c) => c.cif === initial.padStart(8, '0')) ?? (initial ? customers.find((c) => matches(c, initial)) : null) ?? customers[0] ?? null;
  const rows = [];
  const props = h('div', { class: 'stack' });
  const leaves = [];

  function showProps() {
    leaves.forEach(([cif, el]) => el.classList.toggle('sel', cif === selected?.cif));
    if (!selected) {
      props.replaceChildren(panel('Properties', h('div', { class: 'empty' }, 'No customers yet. New customer (CUSN), or create the demo bank in the Terminal simulator.')));
      return;
    }
    const c = selected;
    const cards = c.accounts.flatMap((a) => a.cards.map((k) => ({ ...k, account_number: a.account_number })));
    props.replaceChildren(
      panel(`Properties — CIF ${c.cif}`, kv([
        ['CIF number', ro(c.cif, { mono: true, width: '100px' })],
        ['Short name', ro(`${c.first_name} ${c.last_name}`)],
        ['Status', ro(c.status, { tone: c.status === 'ACTIVE' ? 'ok' : 'bad', width: '100px' })],
        ['Payment tag', ro(c.tag ? `@${c.tag}` : '(none)', { mono: true, width: '160px' })],
        ['Branch', h('div', { class: 'inl' }, ro(c.branch_code, { mono: true, width: '40px' }), h('span', {}, t.branches.find((b) => b.branch_code === c.branch_code)?.name ?? ''))],
      ])),
      panel('Accounts', table([
        { label: 'Account number', mono: true, render: (a) => h('a', { href: `#/account/${a.account_number}` }, a.account_number) },
        { label: 'Title', key: 'title' },
        { label: 'Status', render: (a) => word(a.status) },
        { label: 'Balance', n: true, render: (a) => amt(a.balance) },
      ], c.accounts, { empty: 'No accounts. Open account (ACOP).', onRow: (a) => (location.hash = `#/account/${a.account_number}`) })),
      panel('Cards', table([
        { label: 'PAN', mono: true, key: 'pan' },
        { label: 'Status', render: (k) => word(k.status) },
        { label: 'Expiry', mono: true, render: (k) => `${k.expiry.slice(2)}/${k.expiry.slice(0, 2)}` },
        { label: 'RFID UID', mono: true, render: (k) => k.uid ?? '' },
        { label: 'Account', mono: true, key: 'account_number' },
      ], cards, { empty: 'No cards. Issue card (CDIS).' })),
      tagPanel(c),
      appAccess(c),
      h('div', { class: 'bar end' },
        h('a', { class: 'btn', href: `#/operations/account/${c.cif}` }, 'Open account…'),
        h('a', { class: 'btn', href: '#/operations/card' }, 'Issue card…'),
        h('a', { class: 'btn', href: '#/operations/status' }, 'Card status…')));
  }

  // The payment tag friends pay this customer by (0600 / 970000).
  function tagPanel(c) {
    const field = h('input', { class: 'in mono', id: 'f-tag', autocomplete: 'off', maxlength: '21', placeholder: 'omar', value: c.tag ?? '', style: { width: '180px' } });
    const send = async (btn, body, what) => {
      const r = await busy(btn, api.post('/ops/tag', { cif: c.cif, ...body })).catch((err) => { toast(`E-400 ${err.message}`, 'bad'); return null; });
      if (!r) return;
      await report(r, what);
      if (r.ok) setTimeout(() => location.reload(), 700);
    };
    return panel('Payment tag — 0600 / 970000', [
      kv([['Tag', h('div', { class: 'inl' }, h('span', { class: 'mono' }, '@'), field)]]),
      note('Friends pay this customer in the PBOS app by tag. The core checks it (3-20 of a-z 0-9 . _, not reserved, not taken). A released tag cannot go to anyone else for 90 days.'),
    ], { actions: [
      c.tag ? button('Release', async (e) => {
        if (!(await confirmDialog({ title: 'Payment tag — Confirm', head: `Release @${c.tag}?`, text: 'Friends can no longer pay this customer by tag until a new one is set.', danger: true }))) return;
        send(e.currentTarget, { release: true }, 'Release tag');
      }) : null,
      button(c.tag ? 'Change' : 'Set tag', (e) => {
        if (!field.value.trim()) { field.classList.add('bad'); return toast('E-101 Mandatory field: tag', 'bad'); }
        send(e.currentTarget, { tag: field.value.trim() }, 'Set tag');
      }, 'primary'),
    ].filter(Boolean) });
  }

  // The PBOS app: which devices this customer has, and a code to add one.
  function appAccess(c) {
    const body = h('div', {}, h('div', { class: 'empty' }, 'Loading...'));
    const load = async () => {
      const a = await api.get(`/bank/ibank/${c.cif}`).catch(() => ({ devices: [], codes: [] }));
      const pending = a.codes.find((x) => !x.used_at && !x.revoked_at && new Date(x.expires_at) > new Date());
      body.replaceChildren(
        table([
          { label: 'Device', key: 'name' },
          { label: 'Status', render: (d) => word(d.status) },
          { label: 'Last login', render: (d) => (d.last_login_at ? when(d.last_login_at) : 'never') },
          { label: 'Bound until', render: (d) => when(d.expires_at).slice(0, 6) },
          { label: '', render: (d) => (d.status === 'ACTIVE' ? button('Sign out', async (e) => {
            if (!(await confirmDialog({ title: 'PBOS app — Confirm', head: `Sign out ${d.name}?`, text: 'The customer will need a new activation code to use the app on that device again.', danger: true }))) return;
            await busy(e.currentTarget, api.post(`/ops/ibank/devices/${d.device_id}/revoke`));
            toast('Device signed out', 'ok');
            load();
          }) : '') },
        ], a.devices, { empty: 'No devices: the customer has not set up the PBOS app yet.' }),
        pending ? h('span', {}, `An unused activation code is valid until ${when(pending.expires_at)}. Issuing a new one cancels it.`) : '');
    };
    load();
    return panel('PBOS app access', body, { actions: [button('Issue activation code…', async (e) => {
      try {
        const r = await busy(e.currentTarget, api.post('/ops/ibank/activation', { cif: c.cif }));
        await dialog({ title: 'PBOS app — Activation code', icon: 'info', head: r.code,
          text: `For ${r.name}, CIF ${r.cif}. Works once, until ${when(r.expiresAt)}. Give it to the customer in person: with the CIF it lets them set up the app on one device and choose a PIN.` });
        load();
      } catch (err) {
        toast(`E-502 ${err.message}`, 'bad');
      }
    }, 'primary')] });
  }

  const custLeaf = (c) => {
    const el = h('button', { class: 'tl', type: 'button', onclick: () => { selected = c; showProps(); } },
      h('span', {}, h('span', { class: 'mono' }, c.cif), ` ${c.first_name} ${c.last_name}`), h('span', {}, c.status));
    leaves.push([c.cif, el]);
    const row = h('div', { class: 'tn' }, el);
    rows.push([c, row]);
    return row;
  };

  const count = h('span', {});
  const search = h('input', { class: 'in', id: 'f-find', type: 'search', autocomplete: 'off', placeholder: 'Name, CIF, @tag, account, card last 4 or RFID UID…', value: /^\d{1,8}$/.test(initial) ? '' : initial, style: { flex: '1' } });
  function filter() {
    const q = search.value.trim();
    let n = 0;
    let first = null;
    for (const [c, row] of rows) {
      const ok = !q || matches(c, q);
      row.hidden = !ok;
      if (ok) { n++; first ??= c; }
    }
    count.textContent = q ? `${n} of ${rows.length}` : `${rows.length} customers`;
    return first;
  }
  search.addEventListener('input', () => {
    const first = filter();
    if (first && search.value.trim() && !rows.some(([c, r]) => c === selected && !r.hidden)) { selected = first; showProps(); }
  });
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const f = filter(); if (f) { selected = f; showProps(); } } });
  const finder = h('div', { class: 'bar' }, h('label', { for: 'f-find' }, 'Find'), search, count);

  const tree = h('div', { class: 'well tree' },
    node(h('span', {}, h('b', {}, `BANK ${t.bank.bank_code}`), ` ${t.bank.name} · ${t.bank.country} · ${t.bank.base_currency}`), {
      children: t.branches.map((b) => node(h('span', {}, h('b', {}, `BRANCH ${b.branch_code}`), ` ${b.name} · `, word(b.status)), {
        children: [
          node(`CUSTOMERS (${b.customers.length})`, { children: b.customers.map(custLeaf) }),
          node(`GENERAL LEDGER — ${b.glAccounts.length} internal accounts`, { open: false, children: b.glAccounts.map((a) =>
            node(h('span', {}, h('a', { class: 'mono', href: `#/account/${a.account_number}` }, a.account_number), ` ${a.title} · ${a.gl_nature}`), { meta: amt(a.balance) })) }),
          node(`CHANNELS — ${b.channels.length} bank-owned terminals`, { open: false, children: b.channels.map((c) =>
            node(h('span', {}, h('span', { class: 'mono' }, c.terminal_id), ` ${c.terminal_class} · ${c.description ?? ''}`), { meta: h('span', {}, word(c.status), ` · seen ${ago(c.last_seen_at)}`) })) }),
        ],
      })),
    }));

  const terminals = t.merchants.flatMap((m) => (m.terminals.length ? m.terminals : [null]).map((x) => ({ m, x })));
  setKeys([{ key: 'F6', label: 'Expand all', run: () => tree.querySelectorAll('.tc.closed').forEach((k) => k.previousElementSibling.querySelector('.pm').click()) }]);
  showProps();
  filter();
  setTimeout(() => search.focus(), 0);

  return h('div', { class: 'row' },
    h('div', { class: 'stack', style: { flex: '1 1 360px' } },
      panel('Issuing side — bank and customers', [finder, tree]),
      panel('Acquiring side — merchants and terminals', table([
        { label: 'Merchant', render: (r) => h('span', { title: r.m.name }, r.m.merchant_id) },
        { label: 'Settles to', mono: true, render: (r) => h('a', { href: `#/account/${r.m.settlement_account}` }, r.m.settlement_account) },
        { label: 'Terminal', mono: true, render: (r) => r.x?.terminal_id ?? '' },
        { label: 'State', render: (r) => (r.x ? (r.x.status !== 'ACTIVE' ? word(r.x.status) : r.x.signed_on ? 'SIGNED ON' : 'SIGNED OFF') : '') },
        { label: 'Seen', render: (r) => (r.x ? ago(r.x.last_seen_at) : '') },
        { label: 'Off. limit', n: true, render: (r) => (r.x ? h('span', { class: 'mono' }, money(r.x.offline_limit)) : '') },
      ], terminals, { empty: 'No merchants yet. Register a POS terminal (TRMR).' }))),
    h('div', { class: 'stack', style: { flex: '1 1 420px' } },
      props,
      note(h('b', {}, 'Issuing vs acquiring. '), `MAREX gives customers cards (issuer) and gives shops terminals (acquirer), so a purchase never leaves the building. Customers are keyed by CIF, accounts by an IBAN-shaped number with two check-digit layers, cards by a PAN on the bank's BIN with a Luhn digit.`)));
}
