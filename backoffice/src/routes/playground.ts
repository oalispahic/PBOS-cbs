// The playground: a virtual POS terminal plus guided scenarios.
//
// Messages are sent to the gateway's TERMINAL CHANNEL over TCP, exactly as
// the Cardputer will send them, so every hop (terminal -> gateway -> CBS ->
// PostgreSQL and back) is exercised and traced.

import { Router, type Request } from 'express';
import { randomBytes } from 'node:crypto';
import {
  IsoMessage, messages, ADMIN, toMinor, parseKv, transmissionDateTime, makeRrn,
  type CardData,
} from '@pbos/iso8583';
import { call, mustCall, channels, terminalSender, config, q, type CallResult } from '../core.ts';

export const playground = Router();

async function cardData(cardId: unknown, entry: unknown): Promise<CardData> {
  const [c] = await q<{ pan: string; uid: string | null }>(`SELECT pan, uid FROM cards WHERE card_id = $1`, [Number(cardId)]);
  if (!c) throw new Error('no such card');
  if (entry === 'pan' || !c.uid) return { pan: c.pan };
  return { uid: c.uid };
}

async function terminalInfo(terminalId: string) {
  const [t] = await q<{ terminal_id: string; merchant_id: string | null }>(
    `SELECT terminal_id, merchant_id FROM terminals WHERE terminal_id = $1`, [terminalId.toUpperCase()]);
  return t ?? { terminal_id: terminalId.toUpperCase(), merchant_id: null };
}

playground.get('/terminals', async (_req, res) => {
  res.json(await q(`
    SELECT t.terminal_id, t.status, t.offline_limit, t.signed_on, m.merchant_id, m.name AS merchant_name
      FROM terminals t LEFT JOIN merchants m ON m.merchant_id = t.merchant_id
     WHERE t.terminal_class = 'POS' ORDER BY t.terminal_id`));
});

playground.get('/cards', async (_req, res) => {
  const rows = await q<{ pan: string }>(`
    SELECT k.card_id, k.pan, k.uid, k.cardholder_name, k.expiry, k.status, a.account_number, COALESCE(b.posted_balance, 0) AS balance,
           c.cif, c.first_name, c.last_name
      FROM cards k JOIN accounts a ON a.account_id = k.account_id
      LEFT JOIN customers c ON c.customer_id = a.customer_id
      LEFT JOIN account_balances b ON b.account_id = a.account_id
     ORDER BY k.card_id`);
  res.json(rows.map((r) => ({ ...r, pan: r.pan.slice(0, 6) + '******' + r.pan.slice(-4) })));
});

/** Build a terminal message from the virtual POS form. */
async function buildTerminalMessage(b: Record<string, any>): Promise<IsoMessage> {
  const t = await terminalInfo(String(b.terminalId ?? ''));
  const s = terminalSender(t.terminal_id, t.merchant_id ?? undefined);
  switch (b.action) {
    case 'echo': return messages.echo(s);
    case 'signon': return messages.signOn(s);
    case 'signoff': return messages.signOff(s);
    case 'purchase': return messages.purchase(s, await cardData(b.cardId, b.entry), toMinor(b.amount));
    case 'balance': return messages.balance(s, await cardData(b.cardId, b.entry));
    case 'advice': return messages.offlineAdvice(s, await cardData(b.cardId, b.entry), toMinor(b.amount), b.rrn);
    case 'reversal':
      return messages.reversal(s, {
        mti: b.original.mti, stan: b.original.stan, transmissionAt: b.original.transmissionAt,
        rrn: b.original.rrn, terminalId: t.terminal_id, processingCode: b.original.processingCode,
        amountMinor: b.original.amount ? Number(b.original.amount) : undefined,
      });
    case 'raw': {
      // Hand-built message: anything goes, including invalid ones. Missing
      // housekeeping fields are filled in so the message is matchable.
      const fields: Record<number, string> = {};
      for (const [k, v] of Object.entries(b.fields ?? {})) if (String(v) !== '') fields[Number(k)] = String(v);
      const m = new IsoMessage(String(b.mti ?? '0200'), fields);
      if (!m.has(11)) m.set(11, s.stan.next());
      if (!m.has(7)) m.set(7, transmissionDateTime());
      if (!m.has(37)) m.set(37, makeRrn(m.f(11)));
      if (!m.has(41)) m.set(41, t.terminal_id);
      return m;
    }
    default: throw new Error(`unknown action ${b.action}`);
  }
}

playground.post('/send', async (req, res) => {
  let m: IsoMessage;
  try {
    m = await buildTerminalMessage(req.body ?? {});
  } catch (err) {
    return res.status(400).json({ error: (err as Error).message });
  }
  res.json(await call(m, 'gateway'));
});

/** Resend a previous request byte-for-byte (what a terminal does after a timeout). */
playground.post('/resend', async (req, res) => {
  try {
    res.json(await call(IsoMessage.unpack(String(req.body?.raw ?? '')), 'gateway'));
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

playground.post('/chaos', async (req, res) => {
  try {
    const r = await fetch(`${config.gatewayUrl}/api/chaos`, { method: 'POST', body: JSON.stringify(req.body ?? {}), signal: AbortSignal.timeout(2000) });
    res.status(r.status).json(await r.json());
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

// ---------------------------------------------------------------------------
// Demo data: a small bank with four friends, one bar and one POS terminal
// ---------------------------------------------------------------------------

playground.post('/seed', async (_req, res) => {
  const [exists] = await q(`SELECT 1 FROM terminals WHERE terminal_id = 'POS00003'`);
  if (exists) return res.json({ seeded: false, log: ['Demo data already exists (terminal POS00003 is registered).'] });
  const log: string[] = [];
  // the GL accounts carry the branch code chosen at installation
  const gl = async (code: string) =>
    (await q<{ account_number: string }>(`SELECT account_number FROM accounts WHERE account_class = 'GL' AND gl_code = $1 ORDER BY account_number LIMIT 1`, [code]))[0]?.account_number;
  const capital = await gl('30001');
  const vault = await gl('10001');
  try {
    const accounts: Record<string, string> = {};
    for (const name of ['OMAR', 'ADNAN', 'EMIR', 'ADEM']) {
      const c = await mustCall(messages.admin(channels.backoffice, ADMIN.CREATE_CUSTOMER, { f48: { FIRST: name, LAST: 'DEMO' } }));
      const cif = parseKv(c.response!.fields['48']).CIF;
      const a = await mustCall(messages.admin(channels.backoffice, ADMIN.OPEN_ACCOUNT, { f48: { CIF: cif } }));
      accounts[name] = a.response!.fields['102'];
      const uid = randomBytes(4).toString('hex').toUpperCase();
      const k = await mustCall(messages.admin(channels.backoffice, ADMIN.ISSUE_CARD, { account: accounts[name], f48: { UID: uid } }));
      await mustCall(messages.transfer(channels.backoffice, capital, accounts[name], 10000, 'OPENING ALLOWANCE'));
      log.push(`${name}: CIF ${cif}, account ${accounts[name]}, card ${k.response!.fields['2']} (UID ${uid}), opening allowance 100.00 BAM from ${capital}`);
    }
    await mustCall(messages.admin(channels.backoffice, ADMIN.REGISTER_TERMINAL, {
      f48: { TID: 'POS00003', CLASS: 'POS', MERCHANT: 'DINNERTABLE', MERCHANT_NAME: 'DINNER TABLE', SETTLEMENT: accounts.ADNAN, OFFLINE_LIMIT: 2000, DESC: 'Cardputer at the dinner table' },
    }));
    log.push(`Merchant DINNERTABLE settles to Adnan's account; terminal POS00003 registered with a 20.00 BAM offline limit`);
    await mustCall(messages.deposit(channels.teller, accounts.EMIR, 2000));
    log.push(`Teller TELLER01 took 20.00 BAM cash from Emir (debit ${vault} cash in vault, credit Emir)`);
    res.json({ seeded: true, log });
  } catch (err) {
    res.status(500).json({ seeded: false, log: [...log, `FAILED: ${(err as Error).message}`] });
  }
});

// ---------------------------------------------------------------------------
// Guided scenarios: each step is a real message, with an explanation
// ---------------------------------------------------------------------------

type Step = { title: string; explain: string; result?: CallResult; note?: string };
type Ctx = { terminalId: string; cardId: number; steps: Step[] };

async function balanceOfCard(cardId: number): Promise<number> {
  const [r] = await q<{ b: number }>(`SELECT COALESCE(b.posted_balance, 0) AS b FROM cards k JOIN account_balances b ON b.account_id = k.account_id WHERE k.card_id = $1`, [cardId]);
  return r?.b ?? 0;
}
const send = (ctx: Ctx, body: Record<string, unknown>) => buildTerminalMessage({ terminalId: ctx.terminalId, cardId: ctx.cardId, ...body }).then((m) => call(m, 'gateway'));
const money = (minor: number) => (minor / 100).toFixed(2);

const scenarios: Record<string, { title: string; run: (ctx: Ctx) => Promise<void> }> = {
  duplicate: {
    title: 'Duplicate submission (idempotency)',
    async run(ctx) {
      const first = await send(ctx, { action: 'purchase', amount: '1.50' });
      ctx.steps.push({ title: 'Purchase 1.50 BAM', explain: 'A normal purchase. Note the auth code and the RRN (field 37).', result: first });
      const again = await call(IsoMessage.unpack(first.rawRequest), 'gateway');
      ctx.steps.push({
        title: 'The terminal sends the exact same message again',
        explain: 'This is what a terminal does when it never saw the first answer (timeout, dropped Wi-Fi). The CBS finds the RRN in its transaction table and replays the original answer: same auth code, and the customer is charged once. Look for "DUPLICATE ... replaying original response" in the CBS trace.',
        result: again,
      });
    },
  },
  'insufficient-funds': {
    title: 'Insufficient funds (51)',
    async run(ctx) {
      const bal = await balanceOfCard(ctx.cardId);
      const amount = money(Math.max(bal, 0) + 100);
      const r = await send(ctx, { action: 'purchase', amount });
      ctx.steps.push({
        title: `Purchase ${amount} BAM on a balance of ${money(bal)}`,
        explain: 'The posting engine locks the balance row (SELECT ... FOR UPDATE), sees the debit would go below zero and raises a decline. The database transaction is rolled back, nothing is posted, and a REJECTED record is written so the attempt is still on file.',
        result: r,
      });
    },
  },
  'timeout-reversal': {
    title: 'Lost response and the timeout reversal',
    async run(ctx) {
      await fetch(`${config.gatewayUrl}/api/chaos`, { method: 'POST', body: JSON.stringify({ dropCbsResponses: 1 }) });
      const before = await balanceOfCard(ctx.cardId);
      const r = await send(ctx, { action: 'purchase', amount: '2.00' });
      ctx.steps.push({
        title: 'Purchase 2.00 BAM, but the answer is lost on the way back',
        explain: 'Chaos switch: the CBS approves and POSTS the payment, but the gateway throws the answer away. The terminal is told 91 (issuer inoperative) and the customer walks away believing nothing happened. Yet the money moved.',
        result: r,
        note: `Balance before: ${money(before)} BAM`,
      });
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const after = await balanceOfCard(ctx.cardId);
      const status = await (await fetch(`${config.gatewayUrl}/api/status`)).json() as { saf: { originalRrn: string; state: string; lastResult: string; attempts: number }[] };
      const item = status.saf.find((s) => s.originalRrn === r.request.fields['37']);
      ctx.steps.push({
        title: 'The gateway reverses it automatically',
        explain: 'Because the gateway never got an answer, it cannot know whether the CBS posted. The only safe move is a TIMEOUT REVERSAL (0400) through its store-and-forward queue, retried until the CBS acknowledges. Open the transaction list: the purchase is REVERSED and a REVERSAL transaction mirrors its legs.',
        note: `Store-and-forward: ${item ? `${item.state} after ${item.attempts} attempt(s), ${item.lastResult}` : 'not found'}. Balance now: ${money(after)} BAM (was ${money(before)}).`,
      });
    },
  },
  'blocked-card': {
    title: 'Blocked card (62)',
    async run(ctx) {
      const [card] = await q<{ pan: string; status: string }>(`SELECT pan, status FROM cards WHERE card_id = $1`, [ctx.cardId]);
      if (card.status !== 'ACTIVE') throw new Error(`card is ${card.status}; pick an ACTIVE card`);
      const block = await call(messages.admin(channels.backoffice, ADMIN.CARD_STATUS, { pan: card.pan, f48: { STATUS: 'BLOCKED', REASON: 'playground scenario' } }));
      ctx.steps.push({ title: 'Back-office blocks the card (0600 / 940000)', explain: 'A temporary block, e.g. the customer misplaced the card. It can be lifted; LOST and STOLEN cannot.', result: block });
      const r = await send(ctx, { action: 'purchase', amount: '1.00' });
      ctx.steps.push({ title: 'Purchase with the blocked card', explain: 'Authorization checks the card status before any balance is touched and declines with 62 (restricted card).', result: r });
      const unblock = await call(messages.admin(channels.backoffice, ADMIN.CARD_STATUS, { pan: card.pan, f48: { STATUS: 'ACTIVE', REASON: 'found it' } }));
      ctx.steps.push({ title: 'Back-office lifts the block', explain: 'BLOCKED -> ACTIVE is allowed. The card works again.', result: unblock });
    },
  },
  reversal: {
    title: 'Terminal-initiated reversal (void)',
    async run(ctx) {
      const p = await send(ctx, { action: 'purchase', amount: '3.00' });
      ctx.steps.push({ title: 'Purchase 3.00 BAM', explain: 'Approved and posted.', result: p });
      const f = p.request.fields;
      const r = await send(ctx, { action: 'reversal', original: { mti: p.request.mti, stan: f['11'], transmissionAt: f['7'], rrn: f['37'], processingCode: f['3'], amount: f['4'] } });
      ctx.steps.push({
        title: 'The cashier voids it: 0400 reversal',
        explain: 'Field 90 points at the original by MTI, STAN and transmission time. The CBS does not delete anything: it posts a new REVERSAL transaction with the mirror-image legs and marks the original REVERSED. History stays complete.',
        result: r,
      });
    },
  },
  'offline-overspend': {
    title: 'Offline capture: why terminals have an offline limit',
    async run(ctx) {
      const bal = await balanceOfCard(ctx.cardId);
      const amount = money(Math.max(bal, 0) + 500);
      const r = await send(ctx, { action: 'advice', amount });
      ctx.steps.push({
        title: `Upload an offline purchase of ${amount} BAM (balance ${money(bal)})`,
        explain: 'An 0220 ADVICE is not a question, it is a notification: the terminal already handed over the goods while offline. The bank must book it ("forced post") even if it overdraws the account. That is the risk the offline limit exists to cap; the CBS trace warns when the advice exceeds the terminal\'s limit. The account is now negative until the customer deposits cash.',
        result: r,
      });
    },
  },
};

playground.get('/scenarios', (_req, res) => {
  res.json(Object.entries(scenarios).map(([id, s]) => ({ id, title: s.title })));
});

playground.post('/scenario/:name', async (req: Request, res) => {
  const s = scenarios[String(req.params.name)];
  if (!s) return res.status(404).json({ error: 'no such scenario' });
  const ctx: Ctx = { terminalId: String(req.body?.terminalId ?? ''), cardId: Number(req.body?.cardId), steps: [] };
  try {
    await s.run(ctx);
    res.json({ title: s.title, steps: ctx.steps });
  } catch (err) {
    res.status(400).json({ title: s.title, steps: ctx.steps, error: (err as Error).message });
  }
});

/**
 * Offline capture: while "disconnected", the virtual POS reserves an RRN for
 * each sale at the moment it happens. Uploading later as 0220 reuses that
 * RRN, so uploading the same sale twice is caught as a duplicate.
 */
playground.post('/capture', async (req, res) => {
  const t = await terminalInfo(String(req.body?.terminalId ?? ''));
  const s = terminalSender(t.terminal_id, t.merchant_id ?? undefined);
  const stan = s.stan.next();
  res.json({ terminalId: t.terminal_id, stan, rrn: makeRrn(stan), capturedAt: new Date().toISOString() });
});
