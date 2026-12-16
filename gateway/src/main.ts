// PBOS gateway: the integration layer between the outside world and the CBS.
//
//   POS terminals --ISO 8583/TCP(+TLS)--> [terminal channel] --ISO 8583/TCP--> CBS
//
// What it does, and what it deliberately does NOT do:
//   - it does NOT decide whether a payment is valid. That is the bank's job.
//   - it enforces channel policy (terminals may only send 0200/0220/0400/0800)
//   - it stamps itself as the acquirer (field 32)
//   - it times every hop, so you can see where time is spent or lost
//   - when the CBS does not answer in time it tells the terminal 91 and sends
//     a TIMEOUT REVERSAL through a store-and-forward (SAF) queue, because the
//     CBS may have posted the payment even though the answer never arrived.

import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  IsoLink, IsoMessage, IsoFormatError, FrameDecoder, encodeFrame, TimeoutError, StanCounter,
  messages, describeResponse, makeLogger, type Sender,
} from '@pbos/iso8583';

const env = (k: string, d: string) => process.env[k] ?? d;
const config = {
  terminalHost: env('GATEWAY_TERMINAL_HOST', '0.0.0.0'),
  terminalPort: Number(env('GATEWAY_TERMINAL_PORT', '5000')),
  httpHost: env('GATEWAY_HTTP_HOST', '0.0.0.0'),
  httpPort: Number(env('GATEWAY_HTTP_PORT', '8080')),
  cbsHost: env('CBS_HOST', '127.0.0.1'),
  cbsPort: Number(env('CBS_PORT', '7000')),
  cbsTimeoutMs: Number(env('CBS_TIMEOUT_MS', '5000')),
  acquirerId: env('GATEWAY_ACQUIRER_ID', '1'),
  tlsCert: env('GATEWAY_TLS_CERT', ''),
  tlsKey: env('GATEWAY_TLS_KEY', ''),
  chaos: env('GATEWAY_CHAOS', '0') === '1',
};

const log = makeLogger('gateway');
const startedAt = Date.now();
const ALLOWED_ON_TERMINAL_CHANNEL = new Set(['0200', '0220', '0400', '0800']);

const cbs = new IsoLink({ name: 'cbs', host: config.cbsHost, port: config.cbsPort, timeoutMs: config.cbsTimeoutMs });
cbs.on('up', () => log.info('cbs_link_up', { host: config.cbsHost, port: config.cbsPort }));
cbs.on('down', () => log.warn('cbs_link_down', { host: config.cbsHost, port: config.cbsPort }));
cbs.on('unmatched', (m: IsoMessage) => log.warn('cbs_late_response', { mti: m.mti, stan: m.f(11), tid: m.f(41), rc: m.f(39) }));
cbs.connect();

// ---------------------------------------------------------------------------
// Observability: exchange history, counters, latency histogram
// ---------------------------------------------------------------------------

type HopEvent = { atMs: number; hop: string; detail: string };
type ExchangeRecord = {
  id: string;
  startedAt: string;
  peer: string;
  terminalId: string;
  mti: string;
  processingCode: string;
  stan: string;
  rrn: string;
  amount: string;
  responseCode: string;
  responseText: string;
  outcome: 'answered' | 'declined_by_gateway' | 'cbs_timeout' | 'cbs_down' | 'format_error';
  totalMs: number;
  cbsMs: number | null;
  hops: HopEvent[];
  request: Record<string, string> | null;
  response: Record<string, string> | null;
};

const history: ExchangeRecord[] = [];
const HISTORY_SIZE = 500;
const counters = new Map<string, number>(); // "mti|rc" -> count
const latencyBuckets = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
const latencyCounts = new Array(latencyBuckets.length + 1).fill(0);
let latencySum = 0;
let latencyCount = 0;

function remember(r: ExchangeRecord) {
  history.unshift(r);
  if (history.length > HISTORY_SIZE) history.pop();
  const k = `${r.mti}|${r.responseCode || 'none'}`;
  counters.set(k, (counters.get(k) ?? 0) + 1);
  if (r.cbsMs !== null) {
    latencySum += r.cbsMs;
    latencyCount++;
    const i = latencyBuckets.findIndex((b) => r.cbsMs! <= b);
    latencyCounts[i === -1 ? latencyBuckets.length : i]++;
  }
  log.info('exchange', {
    tid: r.terminalId, mti: r.mti, proc: r.processingCode, stan: r.stan, rrn: r.rrn, amount: r.amount,
    rc: r.responseCode, outcome: r.outcome, total_ms: r.totalMs, cbs_ms: r.cbsMs ?? '',
  });
}

type TerminalSession = { terminalId: string; peer: string; connectedAt: string; lastSeen: string; messages: number; lastRc: string };
const sessions = new Map<string, TerminalSession>(); // peer -> session

// ---------------------------------------------------------------------------
// Store-and-forward queue for timeout reversals
// ---------------------------------------------------------------------------

type SafItem = {
  id: string;
  createdAt: string;
  reason: string;
  terminalId: string;
  originalStan: string;
  originalRrn: string;
  amount: string;
  message: IsoMessage;
  attempts: number;
  nextAttemptAt: number;
  lastResult: string;
  state: 'pending' | 'done' | 'gave_up';
};
const saf: SafItem[] = [];
const gatewaySender: Sender = { terminalId: '', acquirerId: config.acquirerId, stan: new StanCounter() };

function queueTimeoutReversal(original: IsoMessage, reason: string) {
  const reversal = messages.reversal(gatewaySender, {
    mti: original.mti,
    stan: original.f(11),
    transmissionAt: original.f(7),
    rrn: original.f(37),
    terminalId: original.f(41),
    acquirerId: config.acquirerId,
    processingCode: original.f(3),
    amountMinor: Number(original.f(4) || 0),
  });
  const item: SafItem = {
    id: randomUUID().slice(0, 8),
    createdAt: new Date().toISOString(),
    reason,
    terminalId: original.f(41),
    originalStan: original.f(11),
    originalRrn: original.f(37),
    amount: original.f(4),
    message: reversal,
    attempts: 0,
    nextAttemptAt: Date.now() + 1000,
    lastResult: 'queued',
    state: 'pending',
  };
  saf.unshift(item);
  if (saf.length > 200) saf.pop();
  log.warn('saf_reversal_queued', { id: item.id, tid: item.terminalId, stan: item.originalStan, rrn: item.originalRrn, reason });
}

async function drainSaf() {
  for (const item of saf) {
    if (item.state !== 'pending' || item.nextAttemptAt > Date.now() || !cbs.stats.connected) continue;
    item.attempts++;
    try {
      const e = await cbs.request(item.message);
      const rc = e.response.f(39);
      item.lastResult = `rc=${rc} ${describeResponse(rc)}`;
      // 00 = reversed (or nothing to do); 25 = original never reached the CBS
      if (rc === '00' || rc === '25') {
        item.state = 'done';
        log.info('saf_reversal_done', { id: item.id, rc, attempts: item.attempts });
        continue;
      }
    } catch (err) {
      item.lastResult = (err as Error).message;
    }
    if (item.attempts >= 20) {
      item.state = 'gave_up';
      log.error('saf_reversal_gave_up', { id: item.id, tid: item.terminalId, rrn: item.originalRrn });
    } else {
      item.nextAttemptAt = Date.now() + Math.min(60000, 2000 * 2 ** (item.attempts - 1));
    }
  }
}
setInterval(() => void drainSaf(), 1000);

// ---------------------------------------------------------------------------
// Chaos switches (playground only): make failures happen on purpose
// ---------------------------------------------------------------------------

const chaos = { dropCbsResponses: 0, extraLatencyMs: 0 };

// ---------------------------------------------------------------------------
// Terminal channel
// ---------------------------------------------------------------------------

async function handleTerminalMessage(raw: string, peer: string, session: TerminalSession): Promise<string | null> {
  const t0 = Date.now();
  const hops: HopEvent[] = [];
  const hop = (h: string, detail: string) => hops.push({ atMs: Date.now() - t0, hop: h, detail });
  const record: ExchangeRecord = {
    id: randomUUID().slice(0, 8), startedAt: new Date(t0).toISOString(), peer, terminalId: '', mti: raw.slice(0, 4),
    processingCode: '', stan: '', rrn: '', amount: '', responseCode: '', responseText: '', outcome: 'answered',
    totalMs: 0, cbsMs: null, hops, request: null, response: null,
  };
  hop('TERMINAL -> GATEWAY', `received ${raw.length} bytes from ${peer}`);

  const finish = (resp: IsoMessage | null, outcome: ExchangeRecord['outcome']): string | null => {
    record.outcome = outcome;
    if (resp) {
      record.responseCode = resp.f(39);
      record.responseText = describeResponse(resp.f(39));
      record.response = resp.toObject().fields;
      hop('GATEWAY -> TERMINAL', `${resp.mti} rc=${resp.f(39)} ${record.responseText}`);
    }
    record.totalMs = Date.now() - t0;
    session.lastRc = record.responseCode;
    remember(record);
    return resp ? resp.pack() : null;
  };

  let req: IsoMessage;
  try {
    req = IsoMessage.unpack(raw);
  } catch (err) {
    hop('GATEWAY', `format error: ${(err as Error).message}`);
    if (/^0[0-9][02468][0-9]$/.test(raw.slice(0, 4))) {
      const resp = new IsoMessage(raw.slice(0, 2) + String(Number(raw[2]) + 1) + raw[3]).set(39, '30');
      return finish(resp, 'format_error');
    }
    return finish(null, 'format_error');
  }

  record.terminalId = req.f(41);
  record.processingCode = req.f(3);
  record.stan = req.f(11);
  record.rrn = req.f(37);
  record.amount = req.f(4);
  record.request = req.toObject().fields;
  session.terminalId = req.f(41) || session.terminalId;
  hop('GATEWAY', `parsed ${req.mti} terminal=${req.f(41)} stan=${req.f(11)}`);

  const reply = (rc: string) => {
    const r = new IsoMessage(req.responseMti());
    for (const n of [3, 4, 7, 11, 37, 41, 42]) if (req.has(n)) r.set(n, req.fields.get(n)!);
    return r.set(39, rc);
  };

  if (!ALLOWED_ON_TERMINAL_CHANNEL.has(req.mti)) {
    hop('GATEWAY', `policy: ${req.mti} is not allowed on the terminal channel`);
    return finish(reply('58'), 'declined_by_gateway');
  }

  req.set(32, config.acquirerId);
  hop('GATEWAY', `stamped acquirer id ${config.acquirerId} (field 32)`);

  if (!cbs.stats.connected) {
    hop('GATEWAY', 'CBS link is down: answering 91 without forwarding');
    return finish(reply('91'), 'cbs_down');
  }

  const tSend = Date.now();
  hop('GATEWAY -> CBS', `forwarded ${req.mti}`);
  try {
    if (chaos.extraLatencyMs > 0) {
      hop('CHAOS', `adding ${chaos.extraLatencyMs} ms latency`);
      await new Promise((r) => setTimeout(r, chaos.extraLatencyMs));
    }
    const e = await cbs.request(req);
    record.cbsMs = Date.now() - tSend;
    if (chaos.dropCbsResponses > 0 && req.mti === '0200') {
      chaos.dropCbsResponses--;
      hop('CHAOS', `CBS answered rc=${e.response.f(39)} but the gateway pretends it never arrived`);
      throw new TimeoutError('chaos: response dropped');
    }
    hop('CBS -> GATEWAY', `${e.response.mti} rc=${e.response.f(39)} after ${record.cbsMs} ms`);
    return finish(e.response, 'answered');
  } catch (err) {
    if (err instanceof TimeoutError) {
      hop('GATEWAY', `no answer from CBS: ${(err as Error).message}`);
      if (req.mti === '0200' && !req.f(3).startsWith('31')) {
        queueTimeoutReversal(req, 'CBS timeout');
        hop('GATEWAY', 'timeout reversal queued in store-and-forward (SAF)');
      }
      return finish(reply('91'), 'cbs_timeout');
    }
    hop('GATEWAY', `CBS link error: ${(err as Error).message}`);
    return finish(reply('91'), 'cbs_down');
  }
}

function onTerminalConnection(socket: net.Socket) {
  const peer = `${socket.remoteAddress}:${socket.remotePort}`;
  const session: TerminalSession = { terminalId: '', peer, connectedAt: new Date().toISOString(), lastSeen: '', messages: 0, lastRc: '' };
  sessions.set(peer, session);
  log.info('terminal_connected', { peer });
  const decoder = new FrameDecoder();
  socket.setNoDelay(true);
  socket.on('data', (chunk) => {
    for (const raw of decoder.push(chunk)) {
      session.messages++;
      session.lastSeen = new Date().toISOString();
      handleTerminalMessage(raw, peer, session)
        .then((answer) => {
          if (answer === null) socket.destroy();
          else if (!socket.destroyed) socket.write(encodeFrame(answer));
        })
        .catch((err) => log.error('terminal_handler_failed', { peer, error: (err as Error).message }));
    }
  });
  socket.on('error', (err) => log.warn('terminal_socket_error', { peer, error: err.message }));
  socket.on('close', () => {
    sessions.delete(peer);
    log.info('terminal_disconnected', { peer, tid: session.terminalId });
  });
}

const terminalServer =
  config.tlsCert && config.tlsKey
    ? tls.createServer({ cert: readFileSync(config.tlsCert), key: readFileSync(config.tlsKey) }, onTerminalConnection)
    : net.createServer(onTerminalConnection);
terminalServer.listen(config.terminalPort, config.terminalHost, () =>
  log.info('terminal_channel_listening', {
    host: config.terminalHost, port: config.terminalPort, tls: Boolean(config.tlsCert && config.tlsKey),
  }),
);

// ---------------------------------------------------------------------------
// HTTP: health, status, exchange history, Prometheus metrics, chaos
// ---------------------------------------------------------------------------

function statusPayload() {
  return {
    component: 'gateway',
    status: cbs.stats.connected ? 'UP' : 'DEGRADED',
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    config: { terminalPort: config.terminalPort, tls: Boolean(config.tlsCert), cbs: `${config.cbsHost}:${config.cbsPort}`, cbsTimeoutMs: config.cbsTimeoutMs, acquirerId: config.acquirerId, chaosEnabled: config.chaos },
    cbsLink: cbs.stats,
    terminals: [...sessions.values()],
    counters: Object.fromEntries(counters),
    latency: { count: latencyCount, avgMs: latencyCount ? Math.round(latencySum / latencyCount) : null },
    saf: saf.map(({ message, ...rest }) => ({ ...rest, nextAttemptAt: new Date(rest.nextAttemptAt).toISOString() })),
    chaos,
  };
}

function metrics(): string {
  const lines: string[] = [];
  lines.push('# HELP pbos_gateway_up 1 if the gateway process is running', '# TYPE pbos_gateway_up gauge', 'pbos_gateway_up 1');
  lines.push('# HELP pbos_gateway_cbs_link_up 1 if the link to the CBS is connected', '# TYPE pbos_gateway_cbs_link_up gauge', `pbos_gateway_cbs_link_up ${cbs.stats.connected ? 1 : 0}`);
  lines.push('# HELP pbos_gateway_messages_total Terminal messages by MTI and response code', '# TYPE pbos_gateway_messages_total counter');
  for (const [k, v] of counters) {
    const [mti, rc] = k.split('|');
    lines.push(`pbos_gateway_messages_total{mti="${mti}",rc="${rc}"} ${v}`);
  }
  lines.push('# HELP pbos_gateway_cbs_latency_ms Round trip gateway -> CBS -> gateway', '# TYPE pbos_gateway_cbs_latency_ms histogram');
  let cumulative = 0;
  latencyBuckets.forEach((b, i) => {
    cumulative += latencyCounts[i];
    lines.push(`pbos_gateway_cbs_latency_ms_bucket{le="${b}"} ${cumulative}`);
  });
  lines.push(`pbos_gateway_cbs_latency_ms_bucket{le="+Inf"} ${latencyCount}`, `pbos_gateway_cbs_latency_ms_sum ${latencySum}`, `pbos_gateway_cbs_latency_ms_count ${latencyCount}`);
  lines.push('# HELP pbos_gateway_cbs_timeouts_total Requests the CBS did not answer in time', '# TYPE pbos_gateway_cbs_timeouts_total counter', `pbos_gateway_cbs_timeouts_total ${cbs.stats.timeouts}`);
  lines.push('# HELP pbos_gateway_saf_pending Timeout reversals waiting to be delivered', '# TYPE pbos_gateway_saf_pending gauge', `pbos_gateway_saf_pending ${saf.filter((s) => s.state === 'pending').length}`);
  lines.push('# HELP pbos_gateway_terminal_connections Connected terminals', '# TYPE pbos_gateway_terminal_connections gauge', `pbos_gateway_terminal_connections ${sessions.size}`);
  return lines.join('\n') + '\n';
}

function json(res: http.ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const httpServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://gateway');
  if (req.method === 'GET' && url.pathname === '/health') {
    return json(res, cbs.stats.connected ? 200 : 503, { status: cbs.stats.connected ? 'UP' : 'DEGRADED', cbsLink: cbs.stats.connected });
  }
  if (req.method === 'GET' && url.pathname === '/api/status') return json(res, 200, statusPayload());
  if (req.method === 'GET' && url.pathname === '/api/exchanges') {
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 100), HISTORY_SIZE);
    const tid = url.searchParams.get('terminal');
    return json(res, 200, history.filter((h) => !tid || h.terminalId === tid).slice(0, limit));
  }
  if (req.method === 'GET' && url.pathname === '/metrics') {
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
    return res.end(metrics());
  }
  if (req.method === 'POST' && url.pathname === '/api/chaos') {
    if (!config.chaos) return json(res, 403, { error: 'chaos switches are disabled (set GATEWAY_CHAOS=1)' });
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        const b = JSON.parse(body || '{}');
        if (b.dropCbsResponses !== undefined) chaos.dropCbsResponses = Math.max(0, Math.min(10, Number(b.dropCbsResponses)));
        if (b.extraLatencyMs !== undefined) chaos.extraLatencyMs = Math.max(0, Math.min(30000, Number(b.extraLatencyMs)));
        log.warn('chaos_set', chaos);
        json(res, 200, chaos);
      } catch {
        json(res, 400, { error: 'invalid JSON' });
      }
    });
    return;
  }
  json(res, 404, { error: 'not found' });
});
httpServer.listen(config.httpPort, config.httpHost, () => log.info('http_listening', { host: config.httpHost, port: config.httpPort }));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    log.info('shutdown', { signal: sig });
    terminalServer.close();
    httpServer.close();
    cbs.close();
    process.exit(0);
  });
}
