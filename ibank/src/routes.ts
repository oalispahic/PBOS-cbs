// The customer API (what the app calls) and the internal API (what the
// back-office calls to issue activation codes and sign devices out).

import { Router, type Request, type Response } from 'express';
import { messages, ADMIN, describeResponse, parseKv } from '@pbos/iso8583';
import { q, asCustomer, cbsLink, channel, config } from './core.ts';
import {
  activate, login, logout, forgetDevice, requireSession, rateLimit, deviceOf, newActivationCode, normaliseCode, sha256,
  PIN_LENGTH, IDLE_SECONDS, CODE_HOURS, type Authed,
} from './auth.ts';

const authed = (req: Request) => req as unknown as Authed;
const title = (s: string) => String(s ?? '').toLowerCase().replace(/(^|[\s-])\S/g, (m) => m.toUpperCase());
const initials = (first: string, last: string) => `${(first ?? '?')[0] ?? ''}${(last ?? '')[0] ?? ''}`.toUpperCase();

// ---------------------------------------------------------------------------
// Shaping core rows into what a person reads
// ---------------------------------------------------------------------------

function party(counterparty: string | null, bankName: string): string {
  const c = counterparty ?? '';
  if (c === 'CASH IN VAULT') return 'Cash';
  if (c === 'OPENING CAPITAL') return title(bankName);
  if (c === 'FEE INCOME') return 'Bank fee';
  return title(c);
}

// A narrative the bank wrote itself says nothing to the customer; one a clerk
// typed (field 48 MEMO=) is the reason, and the customer should see it.
function noteOf(narrative: string | null): string | null {
  const n = String(narrative ?? '').trim();
  if (!n || /^(CASH (DEPOSIT|WITHDRAWAL) \S+|TRANSFER \S+ > \S+|POS .*|REVERSAL OF TX \d+|BALANCE INQUIRY.*|DECLINED: .*)$/.test(n)) return null;
  return n === n.toUpperCase() ? n.charAt(0) + n.slice(1).toLowerCase() : n;
}
// Who handled it, in words a customer understands (never a staff ID).
function handledBy(terminal: string | null): string | null {
  const t = String(terminal ?? '');
  if (/^TELLER/.test(t)) return 'A teller at the counter';
  if (t === 'BACKOFF1') return 'The bank\'s back-office';
  if (t === 'CONSOLE1') return 'A bank operator';
  if (t === 'IBANK001' || t === 'WEB00001') return 'Online';
  return null;
}

type Item = { id: string; txId: number; kind: string; title: string; sub: string; amount: number; status: string; when: string; declined: boolean; reversed: boolean; account: string };

function fromLedger(r: any, bankName: string): Item {
  const out = Number(r.amount) < 0;
  let t = party(r.counterparty, bankName);
  let sub = '';
  let kind = 'transfer';
  switch (r.tx_type) {
    case 'PURCHASE': kind = 'card'; t = title(r.merchant_name ?? r.terminal_id ?? 'Card payment'); sub = out ? `Card •• ${r.card_last4 ?? ''}${r.offline ? ' · offline' : ''}` : 'Card payment received'; break;
    case 'TRANSFER': sub = noteOf(r.narrative) ?? (out ? 'Sent' : 'Received'); break;
    case 'CASH_DEPOSIT': kind = 'cash'; t = 'Cash deposit'; sub = noteOf(r.narrative) ?? 'At the counter'; break;
    case 'CASH_WITHDRAWAL': kind = 'cash'; t = 'Cash withdrawal'; sub = noteOf(r.narrative) ?? 'At the counter'; break;
    case 'REVERSAL': kind = 'refund'; t = `Refund · ${title(r.merchant_name ?? party(r.counterparty, bankName))}`; sub = 'Reversed by the bank'; break;
  }
  if (r.status === 'REVERSED') sub = 'Reversed: the money came back';
  return { id: `e${r.entry_id}`, txId: r.transaction_id, kind, title: t, sub, amount: Number(r.amount), status: r.status, when: r.created_at, declined: false, reversed: r.status === 'REVERSED', account: r.account_number };
}
function fromDeclined(r: any): Item {
  return { id: `d${r.transaction_id}`, txId: r.transaction_id, kind: 'card', title: title(r.merchant_name ?? r.terminal_id ?? 'Card payment'), sub: `Declined · ${describeResponse(r.response_code)}`, amount: -Number(r.amount), status: 'DECLINED', when: r.created_at, declined: true, reversed: false, account: r.account_number };
}

async function activity(cif: string, limit: number, account?: string): Promise<Item[]> {
  return asCustomer(cif, async (sql) => {
    const [bank] = await sql(`SELECT name FROM v_ibank_bank LIMIT 1`);
    const ledger = await sql(`SELECT * FROM v_ibank_activity WHERE ($1::text IS NULL OR account_number = $1) ORDER BY entry_id DESC LIMIT $2`, [account ?? null, limit]);
    const declined = await sql(`SELECT * FROM v_ibank_declined WHERE ($1::text IS NULL OR account_number = $1) ORDER BY transaction_id DESC LIMIT $2`, [account ?? null, limit]);
    return [...ledger.map((r) => fromLedger(r, bank?.name ?? 'PBOS')), ...declined.map(fromDeclined)]
      .sort((a, b) => new Date(b.when).getTime() - new Date(a.when).getTime())
      .slice(0, limit);
  });
}

function cardView(k: any) {
  const frozen = k.status === 'BLOCKED';
  return {
    id: k.card_id, last4: k.last4, holder: k.cardholder_name, expiry: `${k.expiry.slice(2)}/${k.expiry.slice(0, 2)}`,
    expiryLong: new Date(2000 + Number(k.expiry.slice(0, 2)), Number(k.expiry.slice(2)) - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
    status: k.status, frozen, frozenByMe: frozen && k.status_reason === 'FROZEN BY CUSTOMER', bankBlocked: frozen && k.status_reason !== 'FROZEN BY CUSTOMER',
    cancelled: ['LOST', 'STOLEN', 'CLOSED', 'EXPIRED'].includes(k.status), uid: k.uid, account: k.account_number,
  };
}

// ---------------------------------------------------------------------------
// Customer API
// ---------------------------------------------------------------------------

export const api = Router();

// CSRF: cookies are SameSite=Strict, and every state-changing call must also
// carry a header a cross-site form cannot set.
api.use((req, res, next) => {
  if (req.method !== 'GET' && req.get('x-pbos-app') !== '1') return res.status(403).json({ error: 'Missing app header' });
  next();
});

api.get('/device', async (req, res) => {
  const [bank] = await q(`SELECT name, bank_code, bank_status FROM v_ibank_bank LIMIT 1`);
  const d = await deviceOf(req);
  if (!d || d.status !== 'ACTIVE' || new Date(d.expires_at) < new Date()) {
    return res.json({ enrolled: false, state: d?.status ?? (d ? 'EXPIRED' : 'NONE'), pinLength: PIN_LENGTH, bank });
  }
  const c = await asCustomer(d.cif, async (sql) => (await sql(`SELECT first_name, last_name FROM v_ibank_customer`))[0]);
  res.json({ enrolled: true, firstName: title(c?.first_name ?? ''), initials: initials(c?.first_name, c?.last_name), deviceName: d.name, pinLength: PIN_LENGTH, bank });
});
api.post('/activate', rateLimit(10, 10 * 60_000), activate);
api.post('/login', rateLimit(30, 10 * 60_000), login);
api.post('/logout', logout);
api.post('/device/forget', forgetDevice);

api.use(requireSession);

api.get('/session', (req, res) => {
  const r = authed(req);
  res.json({ idleSeconds: IDLE_SECONDS, expiresAt: r.sessionExpires });
});

api.get('/home', async (req, res) => {
  const { cif } = authed(req);
  const data = await asCustomer(cif, async (sql) => ({
    bank: (await sql(`SELECT name, bank_code, base_currency, business_date FROM v_ibank_bank LIMIT 1`))[0],
    customer: (await sql(`SELECT cif, first_name, last_name FROM v_ibank_customer`))[0],
    accounts: await sql(`SELECT account_number, title, status, currency, balance FROM v_ibank_accounts ORDER BY opened_at`),
    cards: await sql(`SELECT * FROM v_ibank_cards ORDER BY card_id DESC`),
  }));
  const c = data.customer;
  res.json({
    bank: data.bank,
    customer: { cif: c.cif, firstName: title(c.first_name), lastName: title(c.last_name), initials: initials(c.first_name, c.last_name) },
    total: data.accounts.reduce((s, a) => s + Number(a.balance), 0),
    accounts: data.accounts.map((a) => ({ number: a.account_number, title: title(a.title), status: a.status, currency: a.currency, balance: Number(a.balance) })),
    cards: data.cards.map(cardView),
    recent: await activity(cif, 6),
  });
});

api.get('/activity', async (req, res) => {
  const { cif } = authed(req);
  const limit = Math.min(Number(req.query.limit ?? 100) || 100, 300);
  res.json(await activity(cif, limit, req.query.account ? String(req.query.account) : undefined));
});

api.get('/tx/:id', async (req, res) => {
  const { cif } = authed(req);
  const id = Number(req.params.id);
  const out = await asCustomer(cif, async (sql) => {
    const [bank] = await sql(`SELECT name FROM v_ibank_bank LIMIT 1`);
    const [l] = await sql(`SELECT * FROM v_ibank_activity WHERE transaction_id = $1 ORDER BY entry_id LIMIT 1`, [id]);
    if (l) return { item: fromLedger(l, bank?.name ?? 'PBOS'), row: l };
    const [d] = await sql(`SELECT * FROM v_ibank_declined WHERE transaction_id = $1`, [id]);
    return d ? { item: fromDeclined(d), row: d } : null;
  });
  if (!out) return res.status(404).json({ error: 'No such transaction' });
  const r = out.row;
  res.json({
    ...out.item,
    method: r.tx_type === 'PURCHASE' ? (r.offline ? 'Card, offline tap' : 'Card tap') : r.tx_type === 'TRANSFER' ? 'Transfer' : r.tx_type === 'REVERSAL' ? 'Reversal' : 'Cash at the counter',
    note: noteOf(r.narrative),
    by: r.tx_type === 'PURCHASE' ? null : handledBy(r.terminal_id),
    card: r.card_last4 ? `Debit •• ${r.card_last4}` : null,
    terminal: r.terminal_id, reference: r.rrn, auth: r.auth_code ?? null,
    responseCode: r.response_code, narrative: r.narrative, balanceAfter: r.balance_after ?? null,
  });
});

const FRIENDLY: Record<string, string> = {
  '57': 'That is not allowed on this card. If the bank blocked it, contact the bank.',
  '14': 'Card not found.',
  '63': 'Please log in again.',
  '91': 'The bank is not reachable right now. Try again in a moment.',
  '96': 'Something went wrong at the bank. Try again in a moment.',
};

async function cardStatus(req: Request, res: Response, status: string, reason?: string) {
  const { cif } = authed(req);
  const [card] = await asCustomer(cif, (sql) => sql(`SELECT card_id, pan FROM v_ibank_cards WHERE card_id = $1`, [Number(req.params.id)]));
  if (!card) return res.status(404).json({ error: 'No such card' });
  try {
    const e = await cbsLink.request(messages.admin(channel, ADMIN.CARD_STATUS, { pan: card.pan, f48: { CIF: cif, STATUS: status, REASON: reason } }));
    const rc = e.response.f(39);
    if (rc !== '00') return res.status(409).json({ error: FRIENDLY[rc] ?? describeResponse(rc), rc });
    res.json({ ok: true, status: parseKv(e.response.f(48)).STATUS });
  } catch (err) {
    res.status(503).json({ error: FRIENDLY['91'], detail: (err as Error).message });
  }
}
api.post('/cards/:id/freeze', (req, res) => cardStatus(req, res, 'BLOCKED'));
api.post('/cards/:id/unfreeze', (req, res) => cardStatus(req, res, 'ACTIVE'));
api.post('/cards/:id/cancel', (req, res) => {
  const reason = String(req.body?.reason ?? '').toUpperCase();
  const map: Record<string, [string, string]> = {
    LOST: ['LOST', 'REPORTED LOST BY CUSTOMER'], STOLEN: ['STOLEN', 'REPORTED STOLEN BY CUSTOMER'],
    DAMAGED: ['CLOSED', 'DAMAGED, CUSTOMER'], UNNEEDED: ['CLOSED', 'NOT NEEDED, CUSTOMER'],
  };
  if (!map[reason]) return res.status(400).json({ error: 'Pick a reason' });
  return cardStatus(req, res, ...map[reason]);
});

api.get('/devices', async (req, res) => {
  const { cif, deviceId } = authed(req);
  const rows = await q(`SELECT device_id, name, status, enrolled_at, last_login_at, expires_at FROM ibank.devices WHERE cif = $1 AND status <> 'REVOKED' ORDER BY enrolled_at`, [cif]);
  res.json(rows.map((d) => ({ ...d, current: d.device_id === deviceId })));
});
api.post('/devices/:id/revoke', async (req, res) => {
  const { cif } = authed(req);
  await q(`UPDATE ibank.devices SET status = 'REVOKED' WHERE device_id = $1 AND cif = $2`, [req.params.id, cif]);
  await q(`UPDATE ibank.sessions SET ended_at = now() WHERE device_id = $1 AND cif = $2 AND ended_at IS NULL`, [req.params.id, cif]);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Internal API: staff tools only, on its own port, never published
// ---------------------------------------------------------------------------

export const internal = Router();
internal.get('/health', async (_req, res) => {
  const [r] = await q(`SELECT count(*) FILTER (WHERE status = 'ACTIVE') AS devices,
                              (SELECT count(*) FROM ibank.sessions WHERE ended_at IS NULL AND expires_at > now()
                                  AND last_seen_at > now() - make_interval(secs => $1)) AS sessions
                         FROM ibank.devices`, [IDLE_SECONDS]);
  res.json({ status: 'UP', cbsLink: cbsLink.stats.connected, ...r });
});
internal.use((req, res, next) => {
  if (!config.internalToken || req.get('authorization') !== `Bearer ${config.internalToken}`) return res.status(401).json({ error: 'internal token required' });
  next();
});
internal.post('/activation-codes', async (req, res) => {
  const cif = String(req.body?.cif ?? '').replace(/\D/g, '').padStart(8, '0');
  const c = await asCustomer(cif, async (sql) => (await sql(`SELECT first_name, last_name, status FROM v_ibank_customer`))[0]);
  if (!c) return res.status(404).json({ error: `No customer ${cif}` });
  if (c.status !== 'ACTIVE') return res.status(409).json({ error: `Customer ${cif} is ${c.status}` });
  await q(`UPDATE ibank.activation_codes SET revoked_at = now() WHERE cif = $1 AND used_at IS NULL AND revoked_at IS NULL`, [cif]);
  const code = newActivationCode();
  const [row] = await q(`INSERT INTO ibank.activation_codes (code_hash, cif, issued_by, expires_at)
                          VALUES ($1, $2, $3, now() + make_interval(hours => $4)) RETURNING expires_at`,
  [sha256(normaliseCode(code)), cif, String(req.body?.issuedBy ?? 'staff').slice(0, 40), CODE_HOURS]);
  res.json({ code, cif, name: `${title(c.first_name)} ${title(c.last_name)}`, expiresAt: row.expires_at });
});
internal.post('/devices/:id/revoke', async (req, res) => {
  await q(`UPDATE ibank.devices SET status = 'REVOKED' WHERE device_id = $1`, [req.params.id]);
  await q(`UPDATE ibank.sessions SET ended_at = now() WHERE device_id = $1 AND ended_at IS NULL`, [req.params.id]);
  res.json({ ok: true });
});
