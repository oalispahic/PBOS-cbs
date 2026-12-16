// Back-office operations. None of these touch the database directly: each
// one is turned into an ISO 8583 message and sent to the CBS, which is the
// only component allowed to change the books. The response comes back with
// the CBS's processing trace so the UI can show what the bank did.

import { Router, type Request, type Response } from 'express';
import { messages, ADMIN, toMinor, IsoMessage } from '@pbos/iso8583';
import { call, channels, q } from '../core.ts';

export const ops = Router();

type Handler = (body: Record<string, string>) => Promise<IsoMessage> | IsoMessage;

function op(handler: Handler) {
  return async (req: Request, res: Response) => {
    let m: IsoMessage;
    try {
      m = await handler((req.body ?? {}) as Record<string, string>);
    } catch (err) {
      return res.status(400).json({ error: (err as Error).message });
    }
    res.json(await call(m));
  };
}

const need = (b: Record<string, string>, ...keys: string[]) => {
  for (const k of keys) if (!b[k] || !String(b[k]).trim()) throw new Error(`${k} is required`);
};

ops.post('/customer', op((b) => {
  need(b, 'firstName', 'lastName');
  return messages.admin(channels.backoffice, ADMIN.CREATE_CUSTOMER, { f48: { FIRST: b.firstName, LAST: b.lastName } });
}));

ops.post('/account', op((b) => {
  need(b, 'cif');
  return messages.admin(channels.backoffice, ADMIN.OPEN_ACCOUNT, { f48: { CIF: b.cif, TITLE: b.title } });
}));

ops.post('/card', op((b) => {
  need(b, 'account');
  return messages.admin(channels.backoffice, ADMIN.ISSUE_CARD, {
    account: b.account,
    f48: { UID: b.uid?.replace(/[^0-9a-fA-F]/g, '').toUpperCase(), NAME: b.name },
  });
}));

ops.post('/card-status', op(async (b) => {
  need(b, 'cardId', 'status');
  const [card] = await q<{ pan: string }>(`SELECT pan FROM cards WHERE card_id = $1`, [Number(b.cardId)]);
  if (!card) throw new Error('no such card');
  return messages.admin(channels.backoffice, ADMIN.CARD_STATUS, { pan: card.pan, f48: { STATUS: b.status, REASON: b.reason } });
}));

ops.post('/terminal', op((b) => {
  need(b, 'terminalId', 'merchantId');
  return messages.admin(channels.backoffice, ADMIN.REGISTER_TERMINAL, {
    f48: {
      TID: b.terminalId.toUpperCase(), CLASS: 'POS', MERCHANT: b.merchantId.toUpperCase(),
      MERCHANT_NAME: b.merchantName, SETTLEMENT: b.settlementAccount,
      OFFLINE_LIMIT: b.offlineLimit ? toMinor(b.offlineLimit) : undefined, DESC: b.description,
    },
  });
}));

ops.post('/deposit', op((b) => {
  need(b, 'account', 'amount');
  return messages.deposit(channels.teller, b.account, toMinor(b.amount));
}));

ops.post('/withdrawal', op((b) => {
  need(b, 'account', 'amount');
  return messages.withdrawal(channels.teller, b.account, toMinor(b.amount));
}));

ops.post('/transfer', op((b) => {
  need(b, 'from', 'to', 'amount');
  // Transfers out of GL (internal) accounts are a back-office privilege;
  // customer-to-customer transfers go through the online channel.
  const ch = b.from.startsWith('GL') || b.to.startsWith('GL') ? channels.backoffice : channels.online;
  return messages.transfer(ch, b.from, b.to, toMinor(b.amount), b.memo);
}));

ops.post('/balance', op((b) => {
  need(b, 'account');
  return messages.balance(channels.teller, { account: b.account });
}));

ops.post('/reversal', op(async (b) => {
  need(b, 'transactionId');
  const [t] = await q<{ mti: string; stan: string; transmission_at: string; rrn: string; terminal_id: string; acquirer_id: string; processing_code: string; amount: number; status: string }>(
    `SELECT mti, stan, transmission_at, rrn, terminal_id, acquirer_id, processing_code, amount, status FROM transactions WHERE transaction_id = $1`,
    [Number(b.transactionId)],
  );
  if (!t) throw new Error('no such transaction');
  if (!t.stan || !t.transmission_at) throw new Error('transaction has no STAN / transmission time to reference');
  // An operator reversal: the back-office sends 0400 on behalf of the
  // original terminal, pointing at the original through field 90.
  return messages.reversal(channels.backoffice, {
    mti: t.mti, stan: t.stan, transmissionAt: t.transmission_at, rrn: t.rrn, terminalId: t.terminal_id,
    acquirerId: t.acquirer_id ?? '0', processingCode: t.processing_code, amountMinor: t.amount,
  });
}));

ops.post('/reconcile', op(() => messages.admin(channels.backoffice, ADMIN.RECONCILE, {})));

ops.post('/echo', op(() => messages.echo(channels.backoffice)));
