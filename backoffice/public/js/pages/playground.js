import { h, api, panel, explain, field, input, select, busy, exchangeView, toast, money, rcText, spec } from '../lib.js';

function receipt({ terminal, card, amount, result, offline }) {
  const f = result?.response?.fields ?? {};
  const approved = offline || result?.responseCode === '00';
  const line = (k, v) => h('div', { class: 'r-line' }, h('span', {}, k), h('span', {}, v));
  return h('div', { class: 'receipt' },
    h('div', { class: 'r-center' }, '--------------------------------'),
    h('div', { class: 'r-center r-bold' }, 'MAREX BANKING SYSTEM'),
    h('div', { class: 'r-center' }, terminal?.merchant_name ?? ''),
    h('div', { class: 'r-center' }, terminal?.terminal_id ?? ''),
    h('div', { class: 'r-center' }, new Date().toLocaleString('en-GB')),
    h('br'),
    h('div', { class: `r-center r-status ${offline ? 'offline' : approved ? '' : 'declined'}` }, offline ? 'OFFLINE APPROVED' : approved ? 'APPROVED' : 'DECLINED'),
    approved ? null : h('div', { class: 'r-center' }, `${result?.responseCode ?? '--'} ${rcText(result?.responseCode)}`),
    h('br'),
    line('CARD', card?.pan ?? ''),
    line('HOLDER', card?.cardholder_name ?? ''),
    line('AMOUNT', `${amount} BAM`),
    f['38'] ? line('AUTH', f['38']) : null,
    line('RRN', result?.request?.fields?.['37'] ?? ''),
    line('STAN', result?.request?.fields?.['11'] ?? ''),
    h('div', { class: 'r-center' }, '--------------------------------'));
}

export async function playgroundPage() {
  let [terminals, cards] = await Promise.all([api.get('/playground/terminals'), api.get('/playground/cards')]);
  const scenarios = await api.get('/playground/scenarios');
  const resultEl = h('div', { class: 'pg-result' }, h('div', { class: 'empty' }, 'Send something from the terminal. The full exchange appears here: fields, the CBS trace, gateway hops and the raw bytes.'));
  const receiptEl = h('div');
  const queueEl = h('div');
  const scenarioOut = h('div');
  const offlineQueue = [];
  let offline = false;
  let lastResult = null;

  const terminalSel = select('terminalId', terminals.map((t) => ({ value: t.terminal_id, label: `${t.terminal_id} · ${t.merchant_name ?? ''}` })));
  const cardSel = select('cardId', cards.map((k) => ({ value: k.card_id, label: `${k.cardholder_name} · ${k.pan} · ${k.status} · ${money(k.balance)}` })));
  const entrySel = select('entry', [{ value: 'uid', label: 'Tap (RFID UID in field 48)' }, { value: 'pan', label: 'Card number (PAN in field 2)' }]);
  const amount = input('amount', { value: '12.50', inputmode: 'decimal', class: 'amount' });
  const modeBtn = h('button', { class: 'btn mode', type: 'button' }, 'ONLINE');
  const screen = h('div', { class: 'pos-screen' }, 'READY');

  const terminal = () => terminals.find((t) => t.terminal_id === terminalSel.value);
  const card = () => cards.find((k) => String(k.card_id) === cardSel.value);

  async function refreshCards() {
    cards = await api.get('/playground/cards');
    const keep = cardSel.value;
    cardSel.replaceChildren(...cards.map((k) => h('option', { value: k.card_id }, `${k.cardholder_name} · ${k.pan} · ${k.status} · ${money(k.balance)}`)));
    cardSel.value = keep;
  }

  function showResult(r, title) {
    lastResult = r;
    resultEl.replaceChildren(exchangeView(r, { title }));
    screen.textContent = r.responseCode ? `${r.responseCode} ${rcText(r.responseCode)}`.toUpperCase() : 'NO ANSWER';
    screen.className = `pos-screen ${r.ok ? 'ok' : 'bad'}`;
  }

  async function send(action, btn, extra = {}) {
    if (!terminalSel.value) return toast('Register a POS terminal first (or seed the demo bank).', 'bad');
    const body = { action, terminalId: terminalSel.value, cardId: cardSel.value, entry: entrySel.value, amount: amount.value, ...extra };
    try {
      const r = await busy(btn, api.post('/playground/send', body));
      showResult(r, action);
      if (action === 'purchase') receiptEl.replaceChildren(receipt({ terminal: terminal(), card: card(), amount: amount.value, result: r }));
      await refreshCards();
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function captureOffline(btn) {
    const c = await busy(btn, api.post('/playground/capture', { terminalId: terminalSel.value }));
    const item = { ...c, cardId: cardSel.value, entry: entrySel.value, amount: amount.value, card: card() };
    offlineQueue.push(item);
    screen.textContent = `OFFLINE APPROVED ${amount.value}`;
    screen.className = 'pos-screen warn';
    receiptEl.replaceChildren(receipt({ terminal: terminal(), card: card(), amount: amount.value, result: { request: { fields: { 37: c.rrn, 11: c.stan } } }, offline: true }));
    renderQueue();
  }

  function renderQueue() {
    const limit = terminal()?.offline_limit ?? 0;
    const total = offlineQueue.reduce((s, i) => s + Math.round(parseFloat(i.amount) * 100), 0);
    queueEl.replaceChildren(
      offlineQueue.length ? h('div', {},
        h('p', { class: 'sub' }, `${offlineQueue.length} sale(s) captured offline, ${money(total)} BAM. Terminal offline limit ${money(limit)} BAM. ${total > limit ? 'OVER THE LIMIT: a real terminal would have refused the last sale.' : ''}`),
        h('ul', { class: 'queue' }, offlineQueue.map((i) => h('li', { class: 'mono' }, `${i.rrn}  ${i.card?.cardholder_name ?? ''}  ${i.amount} BAM  ${i.uploaded ? `-> ${i.uploaded}` : 'queued'}`))),
        h('div', { class: 'row' },
          h('button', { class: 'btn primary', type: 'button', onclick: (e) => uploadQueue(e.target, false) }, 'Reconnect & upload (0220)'),
          h('button', { class: 'btn', type: 'button', onclick: (e) => uploadQueue(e.target, true) }, 'Upload again (duplicates)'),
          h('button', { class: 'btn ghost', type: 'button', onclick: () => { offlineQueue.length = 0; renderQueue(); } }, 'Clear'))) : null);
  }

  async function uploadQueue(btn, again) {
    for (const i of offlineQueue) {
      if (i.uploaded && !again) continue;
      const r = await busy(btn, api.post('/playground/send', { action: 'advice', terminalId: i.terminalId, cardId: i.cardId, entry: i.entry, amount: i.amount, rrn: i.rrn }));
      i.uploaded = `${r.responseCode} ${rcText(r.responseCode)}`;
      showResult(r, `offline advice ${i.rrn}`);
    }
    renderQueue();
    await refreshCards();
  }

  modeBtn.addEventListener('click', () => {
    offline = !offline;
    modeBtn.textContent = offline ? 'OFFLINE' : 'ONLINE';
    modeBtn.classList.toggle('offline', offline);
    screen.textContent = offline ? 'OFFLINE MODE' : 'READY';
    screen.className = `pos-screen ${offline ? 'warn' : ''}`;
  });

  const pos = h('div', { class: 'pos-device' },
    h('div', { class: 'pos-top' }, h('span', {}, 'CARDPUTER POS'), modeBtn),
    screen,
    field('Terminal', terminalSel),
    field('Card', cardSel),
    field('Entry mode', entrySel),
    field('Amount (BAM)', amount),
    h('div', { class: 'pos-keys' },
      h('button', { class: 'btn primary', type: 'button', onclick: (e) => (offline ? captureOffline(e.target) : send('purchase', e.target)) }, 'PAY'),
      h('button', { class: 'btn', type: 'button', onclick: (e) => send('balance', e.target) }, 'BALANCE'),
      h('button', { class: 'btn', type: 'button', onclick: (e) => send('signon', e.target) }, 'SIGN ON'),
      h('button', { class: 'btn', type: 'button', onclick: (e) => send('echo', e.target) }, 'ECHO'),
      h('button', { class: 'btn', type: 'button', title: 'Send the last request again, byte for byte', onclick: async (e) => {
        if (!lastResult?.rawRequest) return toast('Nothing to resend yet', 'bad');
        showResult(await busy(e.target, api.post('/playground/resend', { raw: lastResult.rawRequest })), 'resend');
      } }, 'RESEND'),
      h('button', { class: 'btn danger', type: 'button', title: 'Reverse the last purchase', onclick: async (e) => {
        const f = lastResult?.request?.fields;
        if (!f || lastResult.request.mti !== '0200') return toast('Make a purchase first', 'bad');
        await send('reversal', e.target, { original: { mti: '0200', stan: f['11'], transmissionAt: f['7'], rrn: f['37'], processingCode: f['3'], amount: f['4'] } });
      } }, 'VOID')),
    queueEl);

  // chaos switches
  const chaosOut = h('span', { class: 'muted' });
  const chaos = (body) => async (e) => {
    try {
      const r = await busy(e.target, api.post('/playground/chaos', body));
      chaosOut.textContent = `drop next ${r.dropCbsResponses} CBS response(s), +${r.extraLatencyMs} ms latency`;
    } catch (err) {
      toast(err.message, 'bad');
    }
  };

  // scenario runner
  const scenarioSel = select('scenario', scenarios.map((s) => ({ value: s.id, label: s.title })));
  async function runScenario(e) {
    try {
      const r = await busy(e.target, api.post(`/playground/scenario/${scenarioSel.value}`, { terminalId: terminalSel.value, cardId: cardSel.value }));
      scenarioOut.replaceChildren(
        h('h3', {}, r.title),
        r.error ? h('div', { class: 'error-box' }, r.error) : null,
        h('ol', { class: 'steps' }, r.steps.map((s) => h('li', {},
          h('strong', {}, s.title), h('p', {}, s.explain), s.note ? h('p', { class: 'note mono' }, s.note) : null,
          s.result ? exchangeView(s.result) : null))));
      await refreshCards();
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  // raw message builder
  const rawMti = input('mti', { value: '0200', maxlength: 4, class: 'mono' });
  const rawFields = h('textarea', { class: 'mono', rows: 9, spellcheck: 'false' }, JSON.stringify({ 3: '000000', 4: '000000000100', 49: '977', 48: 'UID=PUT-A-UID-HERE' }, null, 2));
  const fieldHelp = h('details', {}, h('summary', {}, 'Field reference'),
    h('div', { class: 'table-wrap' }, h('table', { class: 'fields' }, h('tbody', {}, Object.entries(spec()?.fields ?? {}).map(([n, f]) =>
      h('tr', {}, h('td', { class: 'mono' }, n), h('td', {}, f.name), h('td', { class: 'mono' }, `${f.type}${f.prefix ? ` ${f.prefix}VAR ..${f.length}` : ` ${f.length}`}`)))))));

  const seedOut = h('div');
  const seedBtn = h('button', { class: 'btn primary', type: 'button', onclick: async (e) => {
    const r = await busy(e.target, api.post('/playground/seed'));
    seedOut.replaceChildren(h('ul', { class: 'log' }, r.log.map((l) => h('li', {}, l))));
    if (r.seeded) {
      terminals = await api.get('/playground/terminals');
      terminalSel.replaceChildren(...terminals.map((t) => h('option', { value: t.terminal_id }, `${t.terminal_id} · ${t.merchant_name ?? ''}`)));
      await refreshCards();
      toast('Demo bank created');
    }
  } }, 'Create the demo bank');

  return h('div', { class: 'page' },
    h('div', { class: 'page-head' }, h('h1', {}, 'Playground'), h('p', { class: 'sub' }, 'A virtual Cardputer wired to the real gateway, plus switches to break things on purpose.')),
    !terminals.length || !cards.length ? panel('Start here', [
      h('p', {}, 'The bank is empty. Create four friends (Omar, Adnan, Emir, Adem) with accounts, RFID cards and 100.00 BAM each, plus a merchant "DINNER TABLE" with terminal POS00003. Everything goes through the CBS as real ISO 8583 messages.'),
      seedBtn, seedOut]) : null,
    h('div', { class: 'pg-grid' },
      h('div', {}, pos, receiptEl),
      h('div', {}, resultEl)),
    explain('PAY sends a 0200 over TCP to the gateway\'s terminal channel, the same socket the Cardputer will use. Switch to OFFLINE to capture sales without the bank, then reconnect and upload them as 0220 advices. RESEND repeats the last request byte for byte; VOID sends a 0400 reversal for the last purchase.'),
    h('div', { class: 'grid-2' },
      panel('Guided scenarios', [
        h('p', { class: 'sub' }, 'Uses the terminal and card selected on the POS. Each step is a real message with an explanation of what the bank did and why.'),
        h('div', { class: 'row' }, scenarioSel, h('button', { class: 'btn primary', type: 'button', onclick: runScenario }, 'Run')),
      ]),
      panel('Chaos switches (gateway)', [
        h('p', { class: 'sub' }, 'Failures you cannot easily produce by hand. Requires GATEWAY_CHAOS=1.'),
        h('div', { class: 'row' },
          h('button', { class: 'btn danger', type: 'button', onclick: chaos({ dropCbsResponses: 1 }) }, 'Lose the next CBS answer'),
          h('button', { class: 'btn', type: 'button', onclick: chaos({ extraLatencyMs: 6000 }) }, 'Add 6 s latency'),
          h('button', { class: 'btn ghost', type: 'button', onclick: chaos({ dropCbsResponses: 0, extraLatencyMs: 0 }) }, 'Reset')),
        chaosOut,
        h('p', { class: 'sub' }, 'To see a component die for real, stop it: docker compose stop cbs. Then watch the System monitor and try to pay.'),
      ])),
    scenarioOut,
    panel('Message builder', [
      h('p', { class: 'sub' }, 'Hand-craft any message, valid or not, and send it on the terminal channel. Fields 7, 11, 37 and 41 are filled in if you leave them out. Field numbers are JSON keys.'),
      h('div', { class: 'row' }, field('MTI', rawMti), h('div', { class: 'grow' }, field('Fields (JSON)', rawFields))),
      h('button', { class: 'btn primary', type: 'button', onclick: async (e) => {
        let fields;
        try { fields = JSON.parse(rawFields.value); } catch { return toast('Fields must be valid JSON', 'bad'); }
        try {
          showResult(await busy(e.target, api.post('/playground/send', { action: 'raw', terminalId: terminalSel.value, mti: rawMti.value, fields })), 'hand-built');
          resultEl.scrollIntoView({ behavior: 'smooth' });
        } catch (err) { toast(err.message, 'bad'); }
      } }, 'Send'),
      fieldHelp,
    ]));
}
