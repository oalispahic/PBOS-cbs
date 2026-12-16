import { h, api, panel, table, pill, rcPill, explain, ago, when, money } from '../lib.js';

function nodeBox(name, role, c, extra) {
  return h('div', { class: `node ${c?.status?.toLowerCase() ?? 'unknown'}` },
    h('div', { class: 'node-top' }, h('strong', {}, name), pill(c?.status ?? '?')),
    h('div', { class: 'node-role' }, role),
    c?.latencyMs !== null && c?.latencyMs !== undefined ? h('div', { class: 'node-lat mono' }, `${c.latencyMs} ms`) : null,
    h('div', { class: 'node-detail' }, c?.detail ?? ''),
    extra ?? null);
}

function link(label, up) {
  return h('div', { class: `link ${up ? 'up' : 'down'}` }, h('div', { class: 'link-line' }), h('div', { class: 'link-label' }, label), h('div', { class: 'link-state' }, up ? 'connected' : 'BROKEN'));
}

function flowChart(flow) {
  if (!flow.length) return h('div', { class: 'empty' }, 'No messages in the last 30 minutes.');
  const max = Math.max(1, ...flow.map((f) => f.requests));
  const w = 600;
  const barW = Math.max(4, Math.floor(w / 30) - 3);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} 110`);
  svg.setAttribute('class', 'flow');
  const now = Date.now();
  for (const f of flow) {
    const minutesAgo = Math.round((now - new Date(f.minute).getTime()) / 60000);
    const x = w - (minutesAgo + 1) * (barW + 3);
    const ok = (f.approved / max) * 90;
    const bad = (f.declined / max) * 90;
    for (const [y, hgt, cls] of [[100 - ok, ok, 'ok'], [100 - ok - bad, bad, 'bad']]) {
      if (hgt <= 0) continue;
      const r = document.createElementNS(ns, 'rect');
      r.setAttribute('x', x); r.setAttribute('y', y); r.setAttribute('width', barW); r.setAttribute('height', hgt); r.setAttribute('class', cls);
      const t = document.createElementNS(ns, 'title');
      t.textContent = `${when(f.minute)}: ${f.requests} requests, ${f.approved} approved, ${f.declined} not approved`;
      r.append(t);
      svg.append(r);
    }
  }
  return h('div', {}, svg, h('div', { class: 'legend' }, h('span', { class: 'sw ok' }), 'approved ', h('span', { class: 'sw bad' }), 'not approved · one bar per minute, last 30 minutes'));
}

export async function monitorPage({ onCleanup }) {
  const root = h('div', { class: 'page' });
  const mapEl = h('div');
  const bodyEl = h('div');
  const exchangesEl = h('div');
  const stamp = h('span', { class: 'muted' });
  let selectedExchange = null;

  async function refresh() {
    let m;
    try {
      m = await api.get('/monitor');
    } catch (err) {
      mapEl.replaceChildren(h('div', { class: 'error-box' }, `Back-office API unreachable: ${err.message}`));
      return;
    }
    const c = m.components;
    const gw = c.gateway.data;
    const boLinks = c.backoffice.data;
    stamp.textContent = `checked ${new Date(m.checkedAt).toLocaleTimeString()}`;

    mapEl.replaceChildren(
      h('div', { class: 'sysmap' },
        h('div', { class: 'map-row' },
          nodeBox('POS terminals', 'edge devices (Cardputer)', { status: gw?.terminals?.length ? 'UP' : 'DEGRADED', detail: gw ? `${gw.terminals.length} connected to the terminal channel` : 'unknown: gateway unreachable', latencyMs: null }),
          link('ISO 8583 / TCP' + (gw?.config?.tls ? ' + TLS' : ''), Boolean(gw)),
          nodeBox('Gateway', 'integration layer (Node)', c.gateway, gw ? h('div', { class: 'node-extra' }, `SAF pending: ${gw.saf.filter((s) => s.state === 'pending').length} · timeouts: ${gw.cbsLink.timeouts}`) : null),
          link('ISO 8583 / TCP', gw?.cbsLink?.connected),
          nodeBox('CBS', 'core banking (Pascal)', c.cbs),
          link('SQL (pbos_cbs)', c.cbs.status === 'UP'),
          nodeBox('PostgreSQL', 'ledger & static data', c.database)),
        h('div', { class: 'map-row second' },
          h('div', { class: 'spacer' }), h('div', { class: 'spacer link' }),
          nodeBox('Back-office', 'this app (Node)', c.backoffice, h('div', { class: 'node-extra' }, `playground link: ${boLinks.gatewayTerminalLink.connected ? 'up' : 'down'}`)),
          link('ISO 8583 / TCP', boLinks.cbsLink.connected),
          h('div', { class: 'node ghost' }, h('div', { class: 'node-role' }, '↑ same CBS')),
          link('SQL read-only', c.database.status === 'UP'),
          h('div', { class: 'node ghost' }, h('div', { class: 'node-role' }, '↑ same database')))),
      explain('Every box is checked independently: the CBS with a real 0800 echo (which also proves its database works), the gateway over HTTP, PostgreSQL with a query that lists which components hold a connection. If a payment fails, follow the arrows left to right: the first red box or BROKEN link is where it died.'));

    bodyEl.replaceChildren(
      h('div', { class: 'grid-2' },
        panel('Message flow', flowChart(m.flow)),
        panel('Response codes, last 24h', table([
          { label: 'RC', render: (r) => rcPill(r.response_code) },
          { label: 'Count', key: 'count', align: 'right' },
        ], m.responseCodes, { empty: 'No responses yet.' }))),
      h('div', { class: 'grid-2' },
        panel('Traffic by channel, last 24h', table([
          { label: 'Channel', key: 'channel' },
          { label: 'Acquirer (f32)', key: 'acquirer_id' },
          { label: 'Messages', key: 'messages', align: 'right' },
          { label: 'Not approved', key: 'not_approved', align: 'right' },
          { label: 'Avg time in CBS', align: 'right', render: (r) => (r.avg_cbs_ms !== null ? `${r.avg_cbs_ms} ms` : '') },
        ], m.byChannel)),
        panel('Terminals', table([
          { label: 'Terminal', key: 'terminal_id' },
          { label: 'Class', key: 'terminal_class' },
          { label: 'Status', render: (t) => pill(t.status) },
          { label: 'Signed on', render: (t) => (t.signed_on ? 'yes' : 'no') },
          { label: 'Last seen', render: (t) => ago(t.last_seen_at) },
          { label: 'Offline limit', align: 'right', render: (t) => money(t.offline_limit) },
        ], m.terminals))),
      gw ? panel('Gateway store-and-forward (timeout reversals)', table([
        { label: 'Queued', render: (s) => when(s.createdAt) },
        { label: 'Terminal', key: 'terminalId' },
        { label: 'Original RRN', render: (s) => h('span', { class: 'mono' }, s.originalRrn) },
        { label: 'Amount', align: 'right', render: (s) => money(s.amount) },
        { label: 'Reason', key: 'reason' },
        { label: 'Attempts', key: 'attempts', align: 'right' },
        { label: 'Last result', key: 'lastResult' },
        { label: 'State', render: (s) => pill(s.state) },
      ], gw.saf, { empty: 'Empty. A reversal appears here when the gateway gives up waiting for the CBS (try the "Lost response" scenario in the Playground).' })) : null,
      panel('Database sessions', table([
        { label: 'Application', key: 'application_name' },
        { label: 'Role', key: 'usename' },
        { label: 'State', render: (s) => s.state ?? 'hidden' },
        { label: 'Connected since', render: (s) => when(s.backend_start) },
      ], c.database.data?.sessions ?? [], { empty: 'No PBOS sessions visible.' })));

    try {
      const ex = await api.get('/monitor/gateway/exchanges?limit=25');
      exchangesEl.replaceChildren(
        table([
          { label: 'Time', render: (x) => when(x.startedAt) },
          { label: 'Terminal', key: 'terminalId' },
          { label: 'MTI', render: (x) => h('span', { class: 'mono' }, x.mti) },
          { label: 'STAN', render: (x) => h('span', { class: 'mono' }, x.stan) },
          { label: 'Outcome', render: (x) => pill(x.outcome) },
          { label: 'RC', render: (x) => rcPill(x.responseCode) },
          { label: 'In CBS + network', align: 'right', render: (x) => (x.cbsMs !== null ? `${x.cbsMs} ms` : '') },
          { label: 'Total', align: 'right', render: (x) => `${x.totalMs} ms` },
        ], ex, { empty: 'No terminal traffic yet.', onRow: (x) => { selectedExchange = x.id; refresh(); }, rowClass: (x) => (x.id === selectedExchange ? 'selected' : '') }),
        (() => {
          const x = ex.find((e) => e.id === selectedExchange);
          if (!x) return h('p', { class: 'sub' }, 'Click a row to see its hop-by-hop timeline.');
          return h('ol', { class: 'hops' }, x.hops.map((s) => h('li', {}, h('span', { class: 'hop-t mono' }, `+${s.atMs} ms`), h('span', { class: 'hop-name' }, s.hop), h('span', { class: 'hop-detail' }, s.detail))));
        })());
    } catch (err) {
      exchangesEl.replaceChildren(h('div', { class: 'error-box' }, err.message));
    }
  }

  await refresh();
  const timer = setInterval(refresh, 3000);
  onCleanup(() => clearInterval(timer));

  root.append(
    h('div', { class: 'page-head' }, h('h1', {}, 'System monitor'), h('p', { class: 'sub' }, 'Live view of every component and link. Refreshes every 3 seconds. ', stamp)),
    mapEl,
    panel('Gateway exchanges (terminal channel)', exchangesEl, { subtitle: 'What the gateway saw, with timings for each hop.', actions: [h('a', { class: 'btn ghost', href: '/api/monitor/gateway/metrics', target: '_blank' }, 'Prometheus metrics')] }),
    bodyEl);
  return root;
}
