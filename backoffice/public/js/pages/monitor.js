import { h, api, panel, note, table, led, word, rcWord, rcText, when, ago, money, hopsView } from '../lib.js';

// SYSTEM.MONITOR: every component checked on its own, every link, traffic.
export async function monitorPage({ onCleanup, setKeys }) {
  const auto = h('input', { type: 'checkbox', checked: true, id: 'mon-auto' });
  const stamp = h('span', { class: 'mono' });
  const body = h('div', { class: 'stack' });
  let selected = null;

  const link = (from, to, proto, up) => ({ from, to, proto, state: up ? 'CONNECTED' : 'BROKEN' });

  function flow(f) {
    const byMin = new Map(f.map((x) => [Math.round((Date.now() - new Date(x.minute).getTime()) / 60000), x]));
    const max = Math.max(1, ...f.map((x) => x.requests));
    const cols = [];
    for (let i = 29; i >= 0; i--) {
      const x = byMin.get(i);
      cols.push(h('div', { class: 'col', title: x ? `${when(x.minute)}: ${x.approved} approved, ${x.declined} not approved` : '' },
        x?.approved ? h('div', { class: 'a', style: { height: `${(x.approved / max) * 100}%` } }) : null,
        x?.declined ? h('div', { class: 'd', style: { height: `${(x.declined / max) * 100}%` } }) : null));
    }
    return [
      h('div', { class: 'flow', role: 'img', 'aria-label': `Messages per minute over the last 30 minutes: ${f.reduce((s, x) => s + x.requests, 0)} in total` }, cols),
      h('div', { class: 'legend' }, h('span', { class: 'mono' }, '−30 min'),
        h('span', {}, h('span', { class: 'sw', style: { background: '#2E7D3E' } }), 'approved  ', h('span', { class: 'sw', style: { background: 'var(--neg)' } }), 'not approved'),
        h('span', { class: 'mono' }, 'now')),
    ];
  }

  async function refresh() {
    let m;
    try {
      m = await api.get('/monitor');
    } catch (err) {
      body.replaceChildren(h('div', { class: 'error' }, `E-503 Back-office API unreachable: ${err.message}`));
      return;
    }
    const c = m.components;
    const gw = c.gateway.data;
    const bo = c.backoffice.data;
    stamp.textContent = new Date(m.checkedAt).toTimeString().slice(0, 8);
    const comps = [
      { name: 'POS terminals', role: 'edge devices (Cardputer)', status: gw?.terminals?.length ? 'UP' : 'DEGRADED', latencyMs: null, detail: gw ? `${gw.terminals.length} connected to the terminal channel` : 'unknown: gateway unreachable' },
      { name: 'Gateway', role: 'integration layer (Node)', ...c.gateway, detail: `${c.gateway.detail ?? ''}${gw ? ` · SAF pending ${gw.saf.filter((s) => s.state === 'pending').length} · timeouts ${gw.cbsLink.timeouts}` : ''}` },
      { name: 'CBS', role: 'core banking (Pascal)', ...c.cbs },
      { name: 'PostgreSQL', role: 'ledger & static data', ...c.database },
      { name: 'Back-office', role: 'this application (Node)', ...c.backoffice, detail: `${c.backoffice.detail ?? ''} · playground link ${bo.gatewayTerminalLink.connected ? 'up' : 'down'}` },
    ];
    const links = [
      link('POS terminals', 'Gateway', `ISO 8583 / TCP${gw?.config?.tls ? ' + TLS' : ''}`, Boolean(gw)),
      link('Gateway', 'CBS', 'ISO 8583 / TCP', gw?.cbsLink?.connected),
      link('CBS', 'PostgreSQL', 'SQL (pbos_cbs)', c.cbs.status === 'UP'),
      link('Back-office', 'CBS', 'ISO 8583 / TCP', bo.cbsLink.connected),
      link('Back-office', 'PostgreSQL', 'SQL read-only', c.database.status === 'UP'),
    ];
    let ex = [];
    let exErr = null;
    try { ex = await api.get('/monitor/gateway/exchanges?limit=25'); } catch (err) { exErr = err.message; }
    const x = ex.find((e) => e.id === selected);

    body.replaceChildren(
      panel('Components', table([
        { label: 'Component', key: 'name' },
        { label: 'Role', key: 'role' },
        { label: 'Status', render: (r) => led(r.status) },
        { label: 'Latency', n: true, render: (r) => (r.latencyMs !== null && r.latencyMs !== undefined ? h('span', { class: 'mono' }, `${r.latencyMs} ms`) : '') },
        { label: 'Detail', wrap: true, render: (r) => r.detail ?? '' },
      ], comps)),
      h('div', { class: 'cols' },
        panel('Links', [
          table([
            { label: 'From', key: 'from' }, { label: 'To', key: 'to' }, { label: 'Protocol', key: 'proto' },
            { label: 'State', render: (r) => word(r.state) },
          ], links),
          note('If a payment fails, read the links top to bottom: the first one not CONNECTED is where it died. The CBS is checked with a real 0800 echo, which also proves its database works.'),
        ]),
        panel('Message flow — one bar per minute, last 30 min', flow(m.flow))),
      h('div', { class: 'cols' },
        panel('Traffic by channel, last 24 h', table([
          { label: 'Channel', key: 'channel' },
          { label: 'Acq. F32', n: true, key: 'acquirer_id' },
          { label: 'Messages', n: true, render: (r) => h('span', { class: 'mono' }, r.messages) },
          { label: 'Declined', n: true, render: (r) => h('span', { class: `mono ${Number(r.not_approved) ? 'neg' : ''}` }, r.not_approved) },
          { label: 'Avg in CBS', n: true, render: (r) => (r.avg_cbs_ms !== null ? h('span', { class: 'mono' }, `${r.avg_cbs_ms} ms`) : '') },
        ], m.byChannel, { empty: 'No traffic in the last 24 hours.' })),
        panel('Response codes, last 24 h', table([
          { label: 'RC', render: (r) => h('span', { class: `mono ${r.response_code === '00' ? '' : 'neg'}` }, r.response_code ?? '--') },
          { label: 'Meaning', render: (r) => rcText(r.response_code) },
          { label: 'Count', n: true, render: (r) => h('span', { class: 'mono' }, r.count) },
        ], m.responseCodes, { empty: 'No responses yet.' }))),
      h('div', { class: 'cols' },
        panel('Terminals', table([
          { label: 'Terminal', mono: true, key: 'terminal_id' },
          { label: 'Class', key: 'terminal_class' },
          { label: 'Status', render: (t) => word(t.status) },
          { label: 'Signed on', render: (t) => (t.signed_on ? word('YES') : 'NO') },
          { label: 'Last seen', render: (t) => ago(t.last_seen_at) },
          { label: 'Off. limit', n: true, render: (t) => h('span', { class: 'mono' }, money(t.offline_limit)) },
        ], m.terminals)),
        h('div', { class: 'stack' },
          panel('Gateway exchanges (terminal channel)', [
            exErr ? h('div', { class: 'error' }, exErr) : table([
              { label: 'Time', render: (e) => when(e.startedAt) },
              { label: 'Terminal', mono: true, key: 'terminalId' },
              { label: 'MTI', mono: true, key: 'mti' },
              { label: 'STAN', mono: true, key: 'stan' },
              { label: 'Outcome', render: (e) => word(e.outcome) },
              { label: 'RC', render: (e) => e.responseCode ?? '' },
              { label: 'Total', n: true, render: (e) => h('span', { class: 'mono' }, `${e.totalMs} ms`) },
            ], ex, { empty: 'No terminal traffic yet.', isSel: (e) => e.id === selected, onRow: (e) => { selected = e.id; refresh(); } }),
            x ? hopsView(x.hops) : ex.length ? h('span', {}, 'Select a row to see its hop-by-hop timeline.') : null,
          ]),
          panel('Store-and-forward queue (timeout reversals)', gw?.saf?.length ? table([
            { label: 'Queued', render: (s) => when(s.createdAt) },
            { label: 'Terminal', mono: true, key: 'terminalId' },
            { label: 'Original RRN', mono: true, key: 'originalRrn' },
            { label: 'Amount', n: true, render: (s) => h('span', { class: 'mono' }, money(s.amount)) },
            { label: 'Tries', n: true, key: 'attempts' },
            { label: 'Last result', key: 'lastResult' },
            { label: 'State', render: (s) => word(s.state) },
          ], gw.saf) : h('div', { class: 'empty' }, 'Empty. A reversal appears here when the gateway gives up waiting for the CBS.')))),
      panel('Database sessions', table([
        { label: 'Application', key: 'application_name' },
        { label: 'Role', key: 'usename' },
        { label: 'State', render: (s) => s.state ?? 'hidden' },
        { label: 'Connected since', render: (s) => when(s.backend_start) },
      ], c.database.data?.sessions ?? [], { empty: 'No PBOS sessions visible.' })));
  }

  await refresh();
  const timer = setInterval(() => { if (auto.checked) refresh(); }, 3000);
  onCleanup(() => clearInterval(timer));
  setKeys([{ key: 'F5', label: 'Refresh', run: () => refresh() }]);

  return h('div', { class: 'stack' },
    h('div', { class: 'toolbar' },
      h('label', { class: 'chk', for: 'mon-auto' }, auto, ' Auto refresh every 3 s'),
      h('span', {}, 'Last check ', stamp),
      h('span', { class: 'end' }, h('a', { class: 'btn', href: '/api/monitor/gateway/metrics', target: '_blank' }, 'Prometheus…'), h('button', { class: 'btn primary', type: 'button', onclick: () => refresh() }, 'Refresh now'))),
    body);
}
