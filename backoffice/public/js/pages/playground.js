import {
  h, api, panel, note, table, money, word, rcText, when, button, busy, select, input, picker, exchangeView, toast,
  confirmDialog, spec, ui,
} from '../lib.js';

// TERM.SIMULATOR: a virtual Cardputer on the gateway's real terminal
// channel, guided scenarios, gateway fault switches, a hand-built sender.

const W = 26;
const line = (k, v) => `${k}${String(v ?? '').padStart(W - k.length)}`;
const centre = (s) => { const t = String(s ?? '').slice(0, W); return ' '.repeat(Math.floor((W - t.length) / 2)) + t; };

function receiptText({ terminal, card, amount, result, offline }) {
  const f = result?.response?.fields ?? {};
  const approved = offline || result?.responseCode === '00';
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return [
    '-'.repeat(W), centre('MAREX BANKING SYSTEM'), centre(terminal?.merchant_name ?? ''), centre(terminal?.terminal_id ?? ''),
    centre(`${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}  ${d.toTimeString().slice(0, 8)}`), '-'.repeat(W),
    offline ? 'OFFLINE APPROVED' : approved ? 'APPROVED' : 'DECLINED',
    approved ? '' : `${result?.responseCode ?? '--'} ${rcText(result?.responseCode)}`.toUpperCase().slice(0, W),
    line('CARD', card?.pan ?? ''), line('HOLDER', card?.cardholder_name ?? ''), line('AMOUNT', `${amount} BAM`),
    f['38'] ? line('AUTH', f['38']) : null,
    line('RRN', result?.request?.fields?.['37'] ?? ''), line('STAN', result?.request?.fields?.['11'] ?? ''), '-'.repeat(W),
  ].filter((x) => x !== null).join('\n');
}

export async function playgroundPage({ setKeys }) {
  let [terminals, cards, scenarios] = await Promise.all([api.get('/playground/terminals'), api.get('/playground/cards'), api.get('/playground/scenarios')]);
  const exchangeEl = h('div', { style: { flex: '2 1 420px' } }, panel('Last exchange', h('div', { class: 'empty' }, 'Send something from the terminal. The whole exchange appears here: fields, the CBS trace, gateway hops and the raw bytes.')));
  const receiptEl = h('pre', { class: 'receipt' }, '-'.repeat(W) + '\n' + centre('NO RECEIPT YET') + '\n' + '-'.repeat(W));
  const queueEl = h('div', { class: 'stack' });
  const recentEl = h('div');
  const scenarioOut = h('div');
  const chaosOut = h('span', {});
  const offlineQueue = [];
  let lastResult = null;

  const termOpts = () => terminals.map((t) => ({ value: t.terminal_id, label: `${t.terminal_id} · ${t.merchant_name ?? ''}` }));
  const cardOpts = () => cards.map((k) => ({ value: String(k.card_id), label: `${k.pan} · ${k.cardholder_name}`, hint: `${k.status} · ${money(k.balance)}`, search: `${k.cif ?? ''} ${k.first_name ?? ''} ${k.last_name ?? ''} ${k.uid ?? ''}` }));
  const terminalSel = select('terminalId', termOpts());
  const cardSel = picker('cardId', cardOpts(), { value: cards.find((k) => k.status === 'ACTIVE')?.card_id ?? cards[0]?.card_id, width: '100%', placeholder: 'Card: name, CIF, last 4…' });
  const entrySel = select('entry', [{ value: 'uid', label: 'Tap (RFID UID in field 48)' }, { value: 'pan', label: 'Keyed PAN (field 2)' }]);
  const amount = input('amount', { value: '12.50', inputmode: 'decimal', required: true, cls: 'mono right' });
  const offline = h('input', { type: 'checkbox', id: 'pos-offline' });
  const lcdTop = h('div', { class: 'lr' });
  const lcdBig = h('div', { class: 'big' }, 'READY');
  const lcdBottom = h('div', { class: 'lr' });

  const terminal = () => terminals.find((t) => t.terminal_id === terminalSel.value);
  const card = () => cards.find((k) => String(k.card_id) === cardSel.value);
  function lcd(big, left = '', right = '') {
    lcdTop.replaceChildren(h('span', {}, terminalSel.value || '--------'), h('span', {}, offline.checked ? 'OFFLINE' : 'ONLINE'));
    lcdBig.textContent = big;
    lcdBottom.replaceChildren(h('span', {}, left), h('span', {}, right));
  }

  async function refresh() {
    cards = await api.get('/playground/cards');
    cardSel.setItems(cardOpts());
    await loadRecent();
  }
  async function loadRecent() {
    if (!terminalSel.value) { recentEl.replaceChildren(h('div', { class: 'empty' }, 'No terminal.')); return; }
    const rows = await api.get(`/bank/transactions?terminal=${encodeURIComponent(terminalSel.value)}&limit=8`);
    recentEl.replaceChildren(table([
      { label: 'Tx', n: true, render: (r) => h('a', { href: `#/tx/${r.transaction_id}` }, r.transaction_id) },
      { label: 'Time', mono: true, render: (r) => new Date(r.received_at).toTimeString().slice(0, 8) },
      { label: 'MTI', mono: true, key: 'mti' },
      { label: 'Type', render: (r) => [r.tx_type, r.offline ? h('span', { class: 'warn' }, ' OFFLINE') : null] },
      { label: 'Card', mono: true, key: 'pan' },
      { label: 'Amount', n: true, render: (r) => h('span', { class: 'mono' }, money(r.amount)) },
      { label: 'Result', render: (r) => (r.status === 'REJECTED' ? h('b', {}, `REJECTED ${r.response_code}`) : word(r.status)) },
    ], rows, { empty: `Nothing yet on ${terminalSel.value}.`, bad: (r) => r.status === 'REJECTED', isSel: (r) => r.transaction_id === lastResult?.transactionId }));
  }

  function show(r, title) {
    lastResult = r;
    exchangeEl.replaceChildren(exchangeView(r, { title: `Last exchange — ${title}${r.transactionId ? ` · tx ${r.transactionId}` : ''}` }));
    lcd(r.responseCode ? `${r.responseCode} ${rcText(r.responseCode)}`.toUpperCase().slice(0, 22) : 'NO ANSWER',
      r.request?.fields?.['4'] ? `${money(Number(r.request.fields['4']))} BAM` : '', r.response?.fields?.['38'] ? `AUTH ${r.response.fields['38']}` : '');
    ui.status(`${title}: ${r.responseCode || 'no answer'} ${r.responseText ?? ''}`, r.ok ? 'ok' : 'bad');
  }

  async function send(action, btn, extra = {}) {
    if (!terminalSel.value) return toast('E-201 Register a POS terminal first, or create the demo bank', 'bad');
    try {
      const r = await busy(btn, api.post('/playground/send', { action, terminalId: terminalSel.value, cardId: cardSel.value, entry: entrySel.value, amount: amount.value, ...extra }));
      show(r, action.toUpperCase());
      if (action === 'purchase') receiptEl.textContent = receiptText({ terminal: terminal(), card: card(), amount: amount.value, result: r });
      await refresh();
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function pay(btn) {
    if (!offline.checked) return send('purchase', btn);
    const c = await busy(btn, api.post('/playground/capture', { terminalId: terminalSel.value }));
    offlineQueue.push({ ...c, cardId: cardSel.value, entry: entrySel.value, amount: amount.value, card: card() });
    lcd(`OFFLINE APPROVED`, `${amount.value} BAM`, `RRN ${c.rrn}`);
    receiptEl.textContent = receiptText({ terminal: terminal(), card: card(), amount: amount.value, result: { request: { fields: { 37: c.rrn, 11: c.stan } } }, offline: true });
    renderQueue();
  }

  function renderQueue() {
    if (!offlineQueue.length) { queueEl.replaceChildren(); return; }
    const limit = terminal()?.offline_limit ?? 0;
    const total = offlineQueue.reduce((s, i) => s + Math.round(parseFloat(i.amount) * 100), 0);
    queueEl.replaceChildren(
      h('b', {}, `Offline queue — ${offlineQueue.length} sale(s), ${money(total)} BAM`),
      total > limit ? h('span', { class: 'warn' }, `Over the terminal's offline limit of ${money(limit)} BAM: a real terminal would have refused the last sale.`) : null,
      h('pre', { class: 'trace' }, offlineQueue.map((i) => `${i.rrn}  ${(i.card?.cardholder_name ?? '').padEnd(12)} ${i.amount.padStart(8)}  ${i.uploaded ? `-> ${i.uploaded}` : 'QUEUED'}`).join('\n')),
      h('div', { class: 'bar' },
        button('Reconnect & upload (0220)', (e) => upload(e.currentTarget, false), 'primary'),
        button('Upload again', (e) => upload(e.currentTarget, true)),
        button('Clear', () => { offlineQueue.length = 0; renderQueue(); })));
  }
  async function upload(btn, again) {
    for (const i of offlineQueue) {
      if (i.uploaded && !again) continue;
      const r = await busy(btn, api.post('/playground/send', { action: 'advice', terminalId: i.terminalId, cardId: i.cardId, entry: i.entry, amount: i.amount, rrn: i.rrn }));
      i.uploaded = `${r.responseCode} ${rcText(r.responseCode)}`.toUpperCase();
      show(r, `ADVICE ${i.rrn}`);
    }
    renderQueue();
    await refresh();
  }

  async function resend(btn) {
    if (!lastResult?.rawRequest) return toast('E-202 Nothing to resend yet', 'bad');
    show(await busy(btn, api.post('/playground/resend', { raw: lastResult.rawRequest })), 'RESEND');
    await refresh();
  }
  async function voidLast(btn) {
    const f = lastResult?.request?.fields;
    if (!f || lastResult.request.mti !== '0200' || f['3'] !== '000000') return toast('E-203 Make a purchase first', 'bad');
    const ok = await confirmDialog({ title: 'Confirm — VOID', danger: true, yes: 'Send 0400', no: 'Cancel',
      head: `Send a 0400 reversal${lastResult.transactionId ? ` for tx ${lastResult.transactionId}` : ''}?`,
      text: `${money(Number(f['4']))} BAM at ${f['41']}. The purchase will be marked REVERSED.` });
    if (ok) await send('reversal', btn, { original: { mti: '0200', stan: f['11'], transmissionAt: f['7'], rrn: f['37'], processingCode: f['3'], amount: f['4'] } });
  }

  const chaos = (body) => async (e) => {
    try {
      const r = await busy(e.currentTarget, api.post('/playground/chaos', body));
      chaosOut.textContent = `Drop next ${r.dropCbsResponses} CBS answer(s) · +${r.extraLatencyMs} ms latency`;
      ui.status('Gateway faults updated', 'warn');
    } catch (err) { toast(`E-403 ${err.message}`, 'bad'); }
  };

  const scenarioSel = select('scenario', scenarios.map((s) => ({ value: s.id, label: s.title })));
  async function runScenario(btn) {
    try {
      const r = await busy(btn, api.post(`/playground/scenario/${scenarioSel.value}`, { terminalId: terminalSel.value, cardId: cardSel.value }));
      scenarioOut.replaceChildren(panel(`Scenario — ${r.title}`, [
        r.error ? h('div', { class: 'error' }, r.error) : null,
        h('ol', { class: 'steps' }, r.steps.map((s) => h('li', {}, h('b', {}, s.title), h('span', {}, s.explain), s.note ? h('div', { class: 'note mono' }, s.note) : null, s.result ? exchangeView(s.result, { title: s.title }) : null))),
      ]));
      scenarioOut.scrollIntoView({ behavior: 'smooth', block: 'start' });
      await refresh();
    } catch (err) { toast(err.message, 'bad'); }
  }

  const rawMti = input('mti', { value: '0200', maxlength: 4, cls: 'mono', style: { width: '70px' } });
  const rawFields = h('textarea', { class: 'in', rows: 8, spellcheck: 'false', id: 'f-raw' }, JSON.stringify({ 3: '000000', 4: '000000000100', 49: '977', 48: 'UID=PUT-A-UID-HERE' }, null, 2));
  async function sendRaw(btn) {
    let fields;
    try { fields = JSON.parse(rawFields.value); } catch { return toast('E-204 Fields must be valid JSON', 'bad'); }
    try { show(await busy(btn, api.post('/playground/send', { action: 'raw', terminalId: terminalSel.value, mti: rawMti.value, fields })), 'HAND-BUILT'); } catch (err) { toast(err.message, 'bad'); }
  }

  const seedOut = h('div');
  async function seed(btn) {
    const r = await busy(btn, api.post('/playground/seed'));
    seedOut.replaceChildren(h('pre', { class: 'trace' }, r.log.join('\n')));
    if (r.seeded) {
      terminals = await api.get('/playground/terminals');
      terminalSel.replaceChildren(...termOpts().map((o) => h('option', { value: o.value }, o.label)));
      await refresh();
      lcd('READY');
      toast('Demo bank created', 'ok');
    }
  }

  const payBtn = h('button', { class: 'btn primary', type: 'button', onclick: (e) => pay(e.currentTarget) }, 'PAY · 0200');
  terminalSel.addEventListener('change', () => { lcd('READY'); loadRecent(); renderQueue(); });
  offline.addEventListener('change', () => lcd(offline.checked ? 'OFFLINE MODE' : 'READY'));
  lcd('READY');
  await loadRecent();
  setKeys([
    { key: 'F6', label: 'Pay', run: () => pay(payBtn) },
    { key: 'F7', label: 'Resend', run: () => resend(null) },
    { key: 'F8', label: 'Void', run: () => voidLast(null) },
    { key: 'F9', label: 'Offline', run: () => { offline.checked = !offline.checked; offline.dispatchEvent(new Event('change')); } },
  ]);

  return h('div', { class: 'stack' },
    !terminals.length || !cards.length ? panel('Start here', [
      h('span', {}, 'The bank has no POS terminal or cards yet. Create four friends (Omar, Adnan, Emir, Adem) with accounts, RFID cards and 100.00 BAM each, plus the merchant DINNER TABLE with terminal POS00003. Every step goes through the CBS as a real ISO 8583 message.'),
      seedOut,
    ], { actions: [button('Create the demo bank', (e) => seed(e.currentTarget), 'primary')] }) : null,
    h('div', { class: 'row' },
      h('div', { style: { flex: '1 1 290px' } }, panel('Virtual POS', [
        h('div', { class: 'lcd', 'aria-live': 'polite' }, lcdTop, lcdBig, lcdBottom),
        h('div', { class: 'form', style: { gridTemplateColumns: '70px minmax(0, 1fr)' } },
          h('label', { for: terminalSel.id }, 'Terminal'), terminalSel,
          h('label', { for: cardSel.input.id }, 'Card'), cardSel,
          h('label', { for: entrySel.id }, 'Entry'), entrySel,
          h('label', { for: amount.id }, 'Amount'), amount),
        h('div', { class: 'keys' },
          payBtn,
          button('BALANCE', (e) => send('balance', e.currentTarget)),
          button('SIGN ON', (e) => send('signon', e.currentTarget)),
          button('ECHO', (e) => send('echo', e.currentTarget)),
          button('RESEND', (e) => resend(e.currentTarget)),
          button('VOID', (e) => voidLast(e.currentTarget), 'danger'),
          h('label', { class: 'chk', for: 'pos-offline', style: { justifyContent: 'center' } }, offline, ' Offline')),
        queueEl,
      ])),
      h('div', { style: { flex: '0 1 250px' } }, panel('Receipt', receiptEl)),
      exchangeEl),
    h('div', { class: 'row' },
      h('div', { style: { flex: '2 1 480px' } }, panel('Recent on this terminal', recentEl)),
      h('div', { style: { flex: '1 1 320px' } }, panel('Scenarios & chaos', [
        h('div', { class: 'form', style: { gridTemplateColumns: '70px minmax(0, 1fr)' } }, h('label', { for: scenarioSel.id }, 'Scenario'), scenarioSel),
        h('div', { class: 'bar end' }, button('Run scenario', (e) => runScenario(e.currentTarget), 'primary')),
        h('span', {}, 'Gateway faults (needs ', h('span', { class: 'mono' }, 'GATEWAY_CHAOS=1'), ')'),
        h('div', { class: 'bar' },
          h('button', { class: 'btn danger', type: 'button', onclick: chaos({ dropCbsResponses: 1 }) }, 'Lose next CBS answer'),
          h('button', { class: 'btn', type: 'button', onclick: chaos({ extraLatencyMs: 6000 }) }, '+6 s latency'),
          h('button', { class: 'btn', type: 'button', onclick: chaos({ dropCbsResponses: 0, extraLatencyMs: 0 }) }, 'Reset')),
        chaosOut,
        h('span', {}, 'To see a component die for real: ', h('span', { class: 'mono' }, 'docker compose stop cbs'), ', then watch the System monitor.'),
      ]))),
    scenarioOut,
    panel('Message builder', [
      h('span', {}, 'Hand-craft any message, valid or not, and send it on the terminal channel. Fields 7, 11, 37 and 41 are filled in if you leave them out. Field numbers are JSON keys.'),
      h('div', { class: 'form', style: { gridTemplateColumns: '70px minmax(0, 1fr)', alignItems: 'start' } },
        h('label', { for: rawMti.id }, 'MTI'), h('div', {}, rawMti),
        h('label', { for: 'f-raw' }, 'Fields'), rawFields),
      h('details', {}, h('summary', {}, 'Field reference'), table([
        { label: 'DE', mono: true, render: ([n]) => n },
        { label: 'Name', render: ([, f]) => f.name },
        { label: 'Format', mono: true, render: ([, f]) => `${f.type}${f.prefix ? ` ${f.prefix}VAR ..${f.length}` : ` ${f.length}`}` },
      ], Object.entries(spec()?.fields ?? {}))),
    ], { actions: [button('Send', (e) => sendRaw(e.currentTarget), 'primary')] }),
    note(h('b', {}, 'How it works. '), 'PAY sends a 0200 over TCP to the gateway\'s terminal channel, the same socket the Cardputer uses. Offline captures sales without the bank and uploads them later as 0220 advices. RESEND repeats the last request byte for byte; VOID sends a 0400 reversal for the last purchase.'));
}
