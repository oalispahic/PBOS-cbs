import { h, api, panel, note, table, kv, ro, tabs, traceView, fieldName, mtiText, rcText, input, button, ui } from '../lib.js';

// MSG.LOG: every ISO 8583 message in and out of the CBS.
export async function messagesPage({ onCleanup, setKeys }) {
  const terminal = input('terminal', { cls: 'mono', style: { width: '100px' } });
  const failures = h('input', { type: 'checkbox', id: 'ml-fail' });
  const live = h('input', { type: 'checkbox', checked: true, id: 'ml-live' });
  const listEl = h('div');
  const detailEl = h('div');
  let rows = [];
  let selected = null;

  const time = (ts) => new Date(ts).toTimeString().slice(0, 8);
  const pair = (m) => rows.find((x) => x !== m && x.stan === m.stan && x.terminal_id === m.terminal_id && x.direction !== m.direction);

  function renderList() {
    listEl.replaceChildren(table([
      { label: 'Dir', key: 'direction' },
      { label: 'MTI', mono: true, render: (m) => m.mti ?? '????' },
      { label: 'Terminal', mono: true, render: (m) => m.terminal_id ?? '' },
      { label: 'STAN', mono: true, render: (m) => m.stan ?? '' },
      { label: 'RC', mono: true, render: (m) => m.response_code ?? '' },
      { label: 'Time', n: true, render: (m) => h('span', { class: 'mono' }, time(m.logged_at)) },
    ], rows, {
      empty: 'No messages match.',
      isSel: (m) => m.message_id === selected?.message_id,
      bad: (m) => m.direction === 'OUT' && m.response_code && m.response_code !== '00',
      onRow: (m) => { selected = m; renderList(); renderDetail(); },
    }));
  }

  function renderDetail() {
    const m = selected;
    if (!m) { detailEl.replaceChildren(panel('Detail', h('div', { class: 'empty' }, 'Select a message.'))); return; }
    const out = m.direction === 'OUT' ? m : pair(m);
    const fields = Object.entries(m.fields ?? {}).filter(([k]) => k !== 'mti');
    detailEl.replaceChildren(panel(`Detail — ${m.direction} ${m.mti ?? '????'} ${m.terminal_id ?? ''} STAN ${m.stan ?? ''}`, [
      tabs([
        ['Fields', () => table([
          { label: 'DE', mono: true, render: ([k]) => k },
          { label: 'Name', render: ([k]) => (k === 'MTI' ? 'Message type' : fieldName(k)) },
          { label: 'Value', mono: true, render: ([k, v]) => (k === 'MTI' ? `${v} ${mtiText(v)}` : v) },
        ], [['MTI', m.mti], ...fields], { empty: 'Not decoded (format error).' })],
        ['CBS trace', () => traceView(out?.processing_trace?.split('\n'))],
      ], m.fields ? 0 : 1),
      kv([
        ['Response', ro(out ? `${out.mti} · RC ${out.response_code ?? '--'} ${rcText(out.response_code)}` : 'not in this list', { mono: true, tone: out?.response_code === '00' ? 'ok' : out ? 'bad' : '' })],
        ['Inside CBS', ro(out?.elapsed_us !== null && out?.elapsed_us !== undefined ? `${(out.elapsed_us / 1000).toFixed(2)} ms` : '', { mono: true, right: true })],
        ['Peer', ro(m.peer, { mono: true })],
        ['Logged', ro(`#${m.message_id} · ${new Date(m.logged_at).toLocaleString('en-GB')}`, { mono: true })],
      ], { cols: 2 }),
      out?.transaction_id ? h('div', { class: 'bar end' }, h('a', { class: 'btn', href: `#/tx/${out.transaction_id}` }, `Transaction ${out.transaction_id}…`)) : null,
    ]));
  }

  async function load() {
    const q = new URLSearchParams({ limit: '150' });
    if (terminal.value.trim()) q.set('terminal', terminal.value.trim());
    if (failures.checked) q.set('errors', '1');
    rows = await api.get(`/bank/messages?${q}`);
    if (selected) selected = rows.find((m) => m.message_id === selected.message_id) ?? selected;
    else selected = rows[0] ?? null;
    renderList();
    if (!detailEl.firstChild || !live.checked) renderDetail();
    ui.status(`${rows.length} messages${live.checked ? ' · live' : ''}`);
  }
  failures.addEventListener('change', load);
  await load();
  renderDetail();
  const timer = setInterval(() => { if (live.checked) load(); }, 2000);
  onCleanup(() => clearInterval(timer));
  setKeys([{ key: 'F4', label: 'Clear', run: () => { terminal.value = ''; failures.checked = false; load(); } }]);

  return h('div', { class: 'stack' },
    h('form', { class: 'toolbar', onsubmit: (e) => { e.preventDefault(); load(); } },
      h('div', { class: 'inl' }, h('label', { for: terminal.id }, 'Terminal'), terminal),
      h('label', { class: 'chk', for: 'ml-fail' }, failures, ' Only failures'),
      h('label', { class: 'chk', for: 'ml-live' }, live, ' Live'),
      h('span', { class: 'end' }, h('button', { class: 'btn primary', type: 'submit' }, 'Find'))),
    h('div', { class: 'row' },
      h('div', { style: { flex: '1 1 380px' } }, panel('Messages', listEl)),
      h('div', { style: { flex: '1.4 1 460px' } }, detailEl)),
    note('The CBS writes each message to this table, to its fixed-width journal file and to its log. If the database were lost, the journal still says what the bank was asked and what it answered. Card numbers are masked to first 6 / last 4, passwords and session tokens to ****.'));
}
