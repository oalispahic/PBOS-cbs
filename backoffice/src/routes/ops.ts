// Back-office operations. None of these touch the database directly: each
// one is turned into an ISO 8583 message and sent to the CBS, which is the
// only component allowed to change the books. The response comes back with
// the CBS's processing trace so the UI can show what the bank did.

import { Router, type Request, type Response } from 'express';
import { messages, ADMIN, toMinor, IsoMessage } from '@pbos/iso8583';
import { call, channels, q, ibank, config } from '../core.ts';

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

ops.post('/tag', op((b) => {
  need(b, 'cif');
  if (String(b.release) === 'true') return messages.admin(channels.backoffice, ADMIN.PAYMENT_TAG, { f48: { CIF: b.cif, ACTION: 'RELEASE' } });
  need(b, 'tag');
  return messages.admin(channels.backoffice, ADMIN.PAYMENT_TAG, { f48: { CIF: b.cif, ACTION: 'SET', ALIAS: b.tag, ACCOUNT: b.account } });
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
  return messages.deposit(channels.teller, b.account, toMinor(b.amount), b.memo?.trim());
}));

ops.post('/withdrawal', op((b) => {
  need(b, 'account', 'amount');
  return messages.withdrawal(channels.teller, b.account, toMinor(b.amount), b.memo?.trim());
}));

ops.post('/transfer', op((b) => {
  need(b, 'from', 'to', 'amount');
  // Transfers out of GL (internal) accounts are a back-office privilege;
  // customer-to-customer transfers go through the online channel.
  const ch = b.from.startsWith('GL') || b.to.startsWith('GL') ? channels.backoffice : channels.online;
  return messages.transfer(ch, b.from, b.to, toMinor(b.amount), b.memo?.trim());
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

// ---------------------------------------------------------------------------
// Installation, administration and the danger zone (0600 / 9x0000). The
// back-office channel (BACKOFF1) acts with ADMIN rights: its users already
// passed the back-office login. Its actions are audited as "(web)".
// ---------------------------------------------------------------------------

ops.post('/setup', op((b) => {
  need(b, 'bankName', 'bankCode', 'country', 'branchCode', 'branchName', 'cardBin', 'operatorId', 'password');
  if (b.password !== b.password2) throw new Error('the two passwords do not match');
  return messages.admin(channels.backoffice, ADMIN.INSTALL_BANK, {
    f48: {
      BANK_NAME: b.bankName, BANK_CODE: b.bankCode, COUNTRY: b.country, BRANCH_CODE: b.branchCode,
      BRANCH_NAME: b.branchName, BUSINESS_DATE: b.businessDate, CARD_BIN: b.cardBin,
      CARD_VALIDITY_MONTHS: b.cardValidityMonths,
      CARD_TXN_LIMIT: b.cardTxnLimit ? toMinor(b.cardTxnLimit) : 0,
      DEFAULT_OFFLINE_LIMIT: b.defaultOfflineLimit ? toMinor(b.defaultOfflineLimit) : undefined,
      OPR: b.operatorId.toUpperCase(), OPR_NAME: b.operatorName, PWD: b.password,
    },
  });
}));

ops.post('/scrap', op((b) => {
  need(b, 'confirm');
  return messages.admin(channels.backoffice, ADMIN.SCRAP_BANK, { f48: { CONFIRM: b.confirm } });
}));

ops.post('/status', op(() => messages.admin(channels.backoffice, ADMIN.STATUS, {})));

ops.post('/auth-switch', op((b) => {
  need(b, 'mode');
  return messages.admin(channels.backoffice, ADMIN.AUTH_SWITCH, { f48: { MODE: b.mode, REASON: b.reason } });
}));

ops.post('/terminal-control', op((b) => {
  need(b, 'terminalId', 'action');
  return messages.admin(channels.backoffice, ADMIN.TERMINAL_CONTROL, { f48: { TID: b.terminalId.toUpperCase(), ACTION: b.action, REASON: b.reason } });
}));

ops.post('/log-level', op((b) => {
  need(b, 'level');
  return messages.admin(channels.backoffice, ADMIN.LOG_LEVEL, { f48: { LEVEL: b.level } });
}));

ops.post('/parameter', op((b) => {
  need(b, 'param', 'value');
  const money = ['CARD_TXN_LIMIT', 'DEFAULT_OFFLINE_LIMIT', 'P2P_TXN_LIMIT', 'P2P_DAILY_LIMIT'].includes(b.param);
  return messages.admin(channels.backoffice, ADMIN.SET_PARAMETER, { f48: { PARAM: b.param, VALUE: money ? toMinor(b.value) : b.value } });
}));

ops.post('/operator', op((b) => {
  need(b, 'action', 'operatorId');
  if ((b.action === 'ADD' || b.action === 'PASSWORD') && b.password !== b.password2) throw new Error('the two passwords do not match');
  return messages.admin(channels.backoffice, ADMIN.OPERATORS, {
    f48: { ACTION: b.action, OPR: b.operatorId.toUpperCase(), ROLE: b.role, NAME: b.name, PWD: b.password },
  });
}));

// ---------------------------------------------------------------------------
// The customer app (ibank channel): staff hand out activation codes and can
// sign a device out. These go to the channel's internal API, not the CBS:
// enrolment is the channel's business, money is the core's.
// ---------------------------------------------------------------------------

ops.post('/ibank/activation', async (req, res) => {
  try {
    res.json(await ibank('/activation-codes', { cif: req.body?.cif, issuedBy: `WEB:${config.user || 'admin'}` }));
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

ops.post('/ibank/devices/:id/revoke', async (req, res) => {
  try {
    res.json(await ibank(`/devices/${encodeURIComponent(req.params.id)}/revoke`, {}));
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});
