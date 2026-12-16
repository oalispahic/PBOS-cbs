import { h, api, panel, rcPill, explain, input, fieldName, mtiText } from '../lib.js';

export async function messagesPage({ onCleanup }) {
  const list = h('div', { class: 'msglist' });
  const detail = h('div', { class: 'msgdetail' }, h('div', { class: 'empty' }, 'Select a message.'));
  const terminal = input('terminal', { placeholder: 'Filter by terminal ID' });
  const errorsOnly = h('input', { type: 'checkbox' });
  const live = h('input', { type: 'checkbox', checked: true });
  let rows = [];
  let selected = null;

  function show(m) {
    selected = m.message_id;
    const fields = m.fields ? Object.entries(m.fields).filter(([k]) => k !== 'mti') : [];
    detail.replaceChildren(
      h('div', { class: 'msg-head' },
        h('span', { class: `dir ${m.direction}` }, m.direction),
        h('strong', { class: 'mono' }, ` ${m.mti ?? '????'} `), h('span', {}, mtiText(m.mti)),
        m.response_code ? h('span', {}, ' ', rcPill(m.response_code)) : null),
      h('p', { class: 'sub' }, `#${m.message_id} · ${new Date(m.logged_at).toLocaleString()} · peer ${m.peer ?? '?'}${m.elapsed_us !== null ? ` · ${(m.elapsed_us / 1000).toFixed(2)} ms inside the CBS` : ''}`,
        m.transaction_id ? h('span', {}, ' · ', h('a', { href: `#/tx/${m.transaction_id}` }, `transaction ${m.transaction_id}`)) : null),
      fields.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'fields' }, h('tbody', {}, fields.map(([k, v]) => h('tr', {}, h('td', { class: 'mono' }, k), h('td', {}, fieldName(k)), h('td', { class: 'mono' }, v)))))) : null,
      m.processing_trace ? [h('h3', {}, 'What the CBS did'), h('pre', { class: 'trace' }, m.processing_trace)] : null);
    render();
  }

  function render() {
    list.replaceChildren(...rows.map((m) =>
      h('div', { class: `msgrow ${m.message_id === selected ? 'selected' : ''} ${m.direction === 'OUT' && m.response_code && m.response_code !== '00' ? 'notok' : ''}`, onclick: () => show(m) },
        h('span', { class: `dir ${m.direction}` }, m.direction),
        h('span', { class: 'mono' }, m.mti ?? '????'),
        h('span', { class: 'mono muted' }, m.terminal_id ?? ''),
        h('span', { class: 'mono muted' }, m.stan ?? ''),
        m.response_code ? rcPill(m.response_code) : h('span', { class: 'muted' }, m.direction === 'IN' ? 'request' : ''),
        h('span', { class: 'muted right' }, new Date(m.logged_at).toLocaleTimeString()))));
  }

  async function load() {
    const p = new URLSearchParams({ limit: '150' });
    if (terminal.value) p.set('terminal', terminal.value);
    if (errorsOnly.checked) p.set('errors', '1');
    rows = await api.get(`/bank/messages?${p}`);
    render();
  }
  terminal.addEventListener('change', load);
  errorsOnly.addEventListener('change', load);
  await load();
  const timer = setInterval(() => { if (live.checked) load(); }, 2000);
  onCleanup(() => clearInterval(timer));

  return h('div', { class: 'page' },
    h('div', { class: 'page-head' }, h('h1', {}, 'Message log'), h('p', { class: 'sub' }, 'Every ISO 8583 message in and out of the CBS, decoded, PAN masked.')),
    h('div', { class: 'filters' }, terminal, h('label', { class: 'check' }, errorsOnly, ' only failures'), h('label', { class: 'check' }, live, ' live')),
    h('div', { class: 'split' }, panel('Messages', list), panel('Detail', detail)),
    explain('The CBS writes each message to this table, to its fixed-width journal file and to its log output. The journal is the old-school one: if the database were lost, the journal still says what the bank was asked and what it answered. Card numbers are masked to first 6 / last 4 everywhere they are logged, as PCI DSS requires.'));
}
