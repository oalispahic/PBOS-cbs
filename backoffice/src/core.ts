// The back-office's connections to the rest of the bank:
//   - a direct ISO 8583 link to the CBS (the back-office is an internal
//     channel, like a teller system; it does not go through the gateway)
//   - a link to the gateway's terminal channel, used by the playground to
//     behave exactly like a real POS terminal
//   - a read-only PostgreSQL pool (role pbos_backoffice: SELECT only)

import pg from 'pg';
import {
  IsoLink, IsoMessage, describeResponse, sender, type Exchange, type Sender,
} from '@pbos/iso8583';

const env = (k: string, d: string) => process.env[k] ?? d;

export const config = {
  port: Number(env('BACKOFFICE_PORT', '8090')),
  host: env('BACKOFFICE_HOST', '0.0.0.0'),
  user: env('BACKOFFICE_USER', ''),
  password: env('BACKOFFICE_PASSWORD', ''),
  cbsHost: env('CBS_HOST', '127.0.0.1'),
  cbsPort: Number(env('CBS_PORT', '7000')),
  gatewayHost: env('GATEWAY_HOST', '127.0.0.1'),
  gatewayTerminalPort: Number(env('GATEWAY_TERMINAL_PORT', '5000')),
  gatewayUrl: env('GATEWAY_URL', 'http://127.0.0.1:8080'),
  acquirerId: env('BACKOFFICE_ACQUIRER_ID', '2'),
  ibankInternalUrl: env('IBANK_INTERNAL_URL', 'http://127.0.0.1:8101'),
  ibankInternalToken: env('IBANK_INTERNAL_TOKEN', ''),
};

/** The customer channel's staff API (activation codes, device sign-out). */
export async function ibank(path: string, body?: unknown): Promise<any> {
  const r = await fetch(`${config.ibankInternalUrl}/internal${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.ibankInternalToken}` },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? `customer app service answered ${r.status}`);
  return data;
}

export const db = new pg.Pool({
  host: env('BACKOFFICE_DB_HOST', '127.0.0.1'),
  port: Number(env('BACKOFFICE_DB_PORT', '5432')),
  database: env('BACKOFFICE_DB_NAME', 'pbos'),
  user: env('BACKOFFICE_DB_USER', 'pbos_backoffice'),
  password: env('BACKOFFICE_DB_PASSWORD', ''),
  application_name: 'pbos-backoffice',
  max: 5,
});
// BIGINT comes back as string by default; our amounts fit safely in a JS number.
pg.types.setTypeParser(20, (v) => Number(v));

export async function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await db.query(sql, params);
  return r.rows as T[];
}

export const cbsLink = new IsoLink({ name: 'cbs', host: config.cbsHost, port: config.cbsPort, timeoutMs: 8000 });
export const gatewayLink = new IsoLink({ name: 'gateway-terminal-channel', host: config.gatewayHost, port: config.gatewayTerminalPort, timeoutMs: 10000 });

/** The bank's own channels, as registered in 004_static_data.sql. */
export const channels = {
  backoffice: sender('BACKOFF1', config.acquirerId),
  teller: sender('TELLER01', config.acquirerId),
  online: sender('WEB00001', config.acquirerId),
};

const terminalSenders = new Map<string, Sender>();
/** One STAN counter per simulated terminal, like a real terminal keeps. */
export function terminalSender(terminalId: string, merchantId?: string): Sender {
  let s = terminalSenders.get(terminalId);
  if (!s) {
    s = sender(terminalId, '0', merchantId);
    terminalSenders.set(terminalId, s);
  }
  return s;
}

export type CallResult = {
  ok: boolean;
  via: 'cbs' | 'gateway';
  responseCode: string;
  responseText: string;
  latencyMs: number;
  request: { mti: string; fields: Record<string, string> };
  response: { mti: string; fields: Record<string, string> } | null;
  rawRequest: string;
  rawResponse: string | null;
  cbsTrace: string[];
  cbsElapsedUs: number | null;
  transactionId: number | null;
  gatewayHops: unknown[] | null;
  error?: string;
};

/** What the CBS wrote about this request: its processing trace. */
async function cbsTraceFor(m: IsoMessage) {
  const rows = await q<{ processing_trace: string | null; elapsed_us: number | null; transaction_id: number | null }>(
    `SELECT processing_trace, elapsed_us, transaction_id FROM message_log
      WHERE direction = 'OUT' AND stan = $1 AND terminal_id = $2
      ORDER BY message_id DESC LIMIT 1`,
    [m.f(11), m.f(41)],
  );
  return rows[0] ?? null;
}

async function gatewayHopsFor(m: IsoMessage): Promise<unknown[] | null> {
  try {
    const r = await fetch(`${config.gatewayUrl}/api/exchanges?limit=20&terminal=${encodeURIComponent(m.f(41))}`, { signal: AbortSignal.timeout(1500) });
    const list = (await r.json()) as { stan: string; hops: unknown[] }[];
    return list.find((x) => x.stan === m.f(11))?.hops ?? null;
  } catch {
    return null;
  }
}

/** Send a message and gather everything the UI needs to explain what happened. */
export async function call(m: IsoMessage, via: 'cbs' | 'gateway' = 'cbs'): Promise<CallResult> {
  const link = via === 'cbs' ? cbsLink : gatewayLink;
  const base = {
    via,
    request: m.toObject(),
    rawRequest: (() => { try { return m.pack(); } catch { return ''; } })(),
  };
  let e: Exchange;
  try {
    e = await link.request(m);
  } catch (err) {
    const trace = await cbsTraceFor(m).catch(() => null);
    return {
      ...base, ok: false, responseCode: '', responseText: 'No response', latencyMs: 0, response: null,
      rawResponse: null, cbsTrace: trace?.processing_trace?.split('\n') ?? [], cbsElapsedUs: trace?.elapsed_us ?? null,
      transactionId: trace?.transaction_id ?? null, gatewayHops: via === 'gateway' ? await gatewayHopsFor(m) : null,
      error: (err as Error).message,
    };
  }
  const rc = e.response.f(39);
  const trace = await cbsTraceFor(m).catch(() => null);
  return {
    ...base,
    // the wire view shows raw bytes, so a message carrying a password is not shown at all
    ...(/(^|;)PWD=/.test(m.f(48)) ? { rawRequest: '(not shown: this request carries a password)' } : {}),
    ok: rc === '00',
    responseCode: rc,
    responseText: describeResponse(rc),
    latencyMs: e.latencyMs,
    response: e.response.toObject(),
    rawResponse: e.rawResponse,
    cbsTrace: trace?.processing_trace?.split('\n') ?? [],
    cbsElapsedUs: trace?.elapsed_us ?? null,
    transactionId: trace?.transaction_id ?? null,
    gatewayHops: via === 'gateway' ? await gatewayHopsFor(m) : null,
  };
}

/** Like call(), but for the back-office's own operations: throws on decline. */
export async function mustCall(m: IsoMessage): Promise<CallResult> {
  const r = await call(m);
  if (!r.ok) {
    const err = new Error(`${r.responseCode || 'no answer'} ${r.responseText}${r.error ? ': ' + r.error : ''}`) as Error & { result?: CallResult };
    err.result = r;
    throw err;
  }
  return r;
}
