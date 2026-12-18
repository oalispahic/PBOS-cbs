// Builders for every PBOS message type. One place that knows which fields
// each request needs; used by the back-office, the playground, the tests and
// (as the reference) by POS firmware authors. See docs/iso8583.md.

import { IsoMessage, kv } from './codec.ts';
import { StanCounter, localDate, localTime, makeRrn, transmissionDateTime } from './util.ts';

export const BAM = '977';

/** Who is sending: the terminal (field 41) and acquiring institution (field 32). */
export type Sender = {
  terminalId: string;
  acquirerId: string;
  merchantId?: string;
  stan: StanCounter;
};

export function sender(terminalId: string, acquirerId: string, merchantId?: string): Sender {
  return { terminalId, acquirerId, merchantId, stan: new StanCounter() };
}

/** Fields every request carries: 7, 11, 12, 13, 32, 37, 41 (+42). */
function base(mti: string, s: Sender, rrn?: string): IsoMessage {
  const now = new Date();
  const stan = s.stan.next();
  const m = new IsoMessage(mti, {
    7: transmissionDateTime(now),
    11: stan,
    12: localTime(now),
    13: localDate(now),
    32: s.acquirerId,
    37: rrn ?? makeRrn(stan, now),
    41: s.terminalId,
  });
  if (s.merchantId) m.set(42, s.merchantId);
  return m;
}

export type CardData = { pan?: string; uid?: string };

function cardFields(m: IsoMessage, card: CardData, extra: Record<string, string> = {}): IsoMessage {
  if (card.pan) m.set(2, card.pan);
  const f48 = kv({ UID: card.pan ? undefined : card.uid, ...extra });
  if (f48) m.set(48, f48);
  return m;
}

export const messages = {
  echo(s: Sender): IsoMessage {
    return base('0800', s).set(70, '301');
  },
  signOn(s: Sender): IsoMessage {
    return base('0800', s).set(70, '001');
  },
  signOff(s: Sender): IsoMessage {
    return base('0800', s).set(70, '002');
  },

  /** 0200 / 000000: card purchase at a POS terminal. */
  purchase(s: Sender, card: CardData, amountMinor: number): IsoMessage {
    return cardFields(base('0200', s).set(3, '000000').set(4, amountMinor).set(49, BAM), card);
  },

  /**
   * 0220 / 000000: an offline purchase the terminal already approved while
   * disconnected. Uses the RRN assigned at capture time so a re-upload is
   * recognised as a duplicate.
   */
  offlineAdvice(s: Sender, card: CardData, amountMinor: number, capturedRrn?: string): IsoMessage {
    return cardFields(base('0220', s, capturedRrn).set(3, '000000').set(4, amountMinor).set(49, BAM), card);
  },

  /** 0200 / 210000: teller cash deposit into field 103; memo = the reason the customer sees. */
  deposit(s: Sender, account: string, amountMinor: number, memo?: string): IsoMessage {
    const m = base('0200', s).set(3, '210000').set(4, amountMinor).set(49, BAM).set(103, account);
    if (memo) m.set(48, kv({ MEMO: memo.slice(0, 100) }));
    return m;
  },

  /** 0200 / 010000: teller cash withdrawal from field 102; memo = the reason the customer sees. */
  withdrawal(s: Sender, account: string, amountMinor: number, memo?: string): IsoMessage {
    const m = base('0200', s).set(3, '010000').set(4, amountMinor).set(49, BAM).set(102, account);
    if (memo) m.set(48, kv({ MEMO: memo.slice(0, 100) }));
    return m;
  },

  /** 0200 / 400000: account transfer 102 -> 103. */
  transfer(s: Sender, from: string, to: string, amountMinor: number, memo?: string): IsoMessage {
    const m = base('0200', s).set(3, '400000').set(4, amountMinor).set(49, BAM).set(102, from).set(103, to);
    if (memo) m.set(48, kv({ MEMO: memo.slice(0, 100) }));
    return m;
  },

  /**
   * 0200 / 400000 from the customer app: pay a friend by payment tag
   * (field 48 TO_ALIAS=) on behalf of customer CIF. The channel keeps the
   * RRN it chose for this payment and sends it again on a retry, so the
   * core answers a retry with the first answer instead of paying twice.
   */
  payByTag(s: Sender, p: { cif: string; from: string; tag: string; amountMinor: number; memo?: string; rrn: string }): IsoMessage {
    return base('0200', s, p.rrn).set(3, '400000').set(4, p.amountMinor).set(49, BAM).set(102, p.from)
      .set(48, kv({ CIF: p.cif, TO_ALIAS: p.tag, MEMO: p.memo?.slice(0, 100) }));
  },

  /** 0200 / 310000: balance inquiry by card or by account (field 102). */
  balance(s: Sender, target: CardData & { account?: string }): IsoMessage {
    const m = base('0200', s).set(3, '310000').set(49, BAM);
    if (target.account) return m.set(102, target.account);
    return cardFields(m, target);
  },

  /**
   * 0400: reversal. Field 90 points at the original:
   *   original MTI(4) + STAN(6) + transmission date/time(10) + acquirer(11) + forwarder(11)
   * The reversal reuses the original RRN, as ISO 8583 networks do.
   */
  reversal(
    s: Sender,
    original: { mti: string; stan: string; transmissionAt: string; rrn: string; terminalId: string; acquirerId?: string; processingCode?: string; amountMinor?: number },
  ): IsoMessage {
    const m = base('0400', { ...s, terminalId: original.terminalId }, original.rrn);
    const acq = (original.acquirerId ?? s.acquirerId).padStart(11, '0');
    m.set(90, original.mti + original.stan.padStart(6, '0') + original.transmissionAt + acq + '00000000000');
    if (original.processingCode) m.set(3, original.processingCode);
    if (original.amountMinor !== undefined) m.set(4, original.amountMinor);
    return m;
  },

  /** 0600: administrative request (back-office only). */
  admin(s: Sender, processingCode: string, data: { f48?: Record<string, string | number | undefined>; pan?: string; account?: string }): IsoMessage {
    const m = base('0600', s).set(3, processingCode);
    if (data.pan) m.set(2, data.pan);
    if (data.account) m.set(102, data.account);
    const f48 = data.f48 ? kv(data.f48) : '';
    if (f48) m.set(48, f48);
    return m;
  },
};

export const ADMIN = {
  CREATE_CUSTOMER: '910000',
  OPEN_ACCOUNT: '920000',
  ISSUE_CARD: '930000',
  CARD_STATUS: '940000',
  REGISTER_TERMINAL: '950000',
  RECONCILE: '960000',
  PAYMENT_TAG: '970000',
  INSTALL_BANK: '900000',
  SCRAP_BANK: '909000',
  SIGN_ON: '990000',
  SIGN_OFF: '991000',
  STATUS: '992000',
  TERMINAL_CONTROL: '993000',
  AUTH_SWITCH: '994000',
  LOG_LEVEL: '995000',
  OPERATORS: '997000',
  SET_PARAMETER: '998000',
} as const;
