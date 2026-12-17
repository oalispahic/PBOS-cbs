// End-to-end banking scenarios against a running CBS (and, if GATEWAY_PORT is
// set, through the gateway's terminal channel for the POS messages).
//
//   CBS_HOST=127.0.0.1 CBS_PORT=7000 npm run test:e2e
//
// Every run creates fresh customers, cards and a terminal, so it can be run
// repeatedly against the same database.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import {
  IsoLink, IsoMessage, messages, sender, ADMIN, parseKv, parseBalances, encodeFrame, FrameDecoder,
  type Exchange,
} from '@pbos/iso8583';
import { ensureInstalled, type BankIdentity } from './bank-install.ts';

const CBS_HOST = process.env.CBS_HOST ?? '127.0.0.1';
const CBS_PORT = Number(process.env.CBS_PORT ?? 7000);
const GATEWAY_PORT = process.env.GATEWAY_PORT ? Number(process.env.GATEWAY_PORT) : undefined;

const cbs = new IsoLink({ name: 'e2e-cbs', host: CBS_HOST, port: CBS_PORT, timeoutMs: 5000 });
const pos = GATEWAY_PORT
  ? new IsoLink({ name: 'e2e-gateway', host: process.env.GATEWAY_HOST ?? '127.0.0.1', port: GATEWAY_PORT, timeoutMs: 8000 })
  : cbs;

const backoffice = sender('BACKOFF1', '2');
const teller = sender('TELLER01', '2');
const online = sender('WEB00001', '2');

const suffix = randomBytes(2).toString('hex').toUpperCase();
const tid = `E2E${suffix}`.slice(0, 8);
const state: Record<string, string> = {};
let bank: BankIdentity;

async function send(link: IsoLink, m: IsoMessage): Promise<Exchange> {
  return link.request(m);
}
function rc(e: Exchange): string {
  return e.response.f(39);
}
async function admin(code: string, data: Parameters<typeof messages.admin>[2]): Promise<Exchange> {
  const e = await send(cbs, messages.admin(backoffice, code, data));
  assert.equal(rc(e), '00', `admin ${code} failed with ${rc(e)}`);
  return e;
}
async function balanceOf(account: string): Promise<number> {
  const e = await send(cbs, messages.balance(teller, { account }));
  assert.equal(rc(e), '00');
  return parseBalances(e.response.f(54))[0].minor;
}
function waitUp(link: IsoLink): Promise<void> {
  return new Promise((resolve, reject) => {
    if (link.stats.connected) return resolve();
    const t = setTimeout(() => reject(new Error(`cannot connect to ${link.stats.name}`)), 5000);
    link.once('up', () => { clearTimeout(t); resolve(); });
  });
}

before(async () => {
  cbs.connect();
  await waitUp(cbs);
  if (pos !== cbs) { pos.connect(); await waitUp(pos); }
  bank = await ensureInstalled(cbs);
});
after(() => { cbs.close(); if (pos !== cbs) pos.close(); });

test('echo: the core is up and its database is reachable', async () => {
  const e = await send(cbs, messages.echo(backoffice));
  assert.equal(e.response.mti, '0810');
  assert.equal(rc(e), '00');
  assert.match(e.response.f(48), /DB=UP/);
});

test('back-office opens the bank: customers, accounts, cards, a merchant terminal', async () => {
  for (const [who, first, last] of [['omar', 'Omar', 'E2E' + suffix], ['adnan', 'Adnan', 'E2E' + suffix]]) {
    const c = await admin(ADMIN.CREATE_CUSTOMER, { f48: { FIRST: first, LAST: last } });
    state[`${who}Cif`] = parseKv(c.response.f(48)).CIF;
    const a = await admin(ADMIN.OPEN_ACCOUNT, { f48: { CIF: state[`${who}Cif`] } });
    state[`${who}Acct`] = a.response.f(102);
    assert.match(state[`${who}Acct`], new RegExp(`^BA\\d{2}${bank.bank}${bank.branch}\\d{10}$`));
  }
  state.omarUid = randomBytes(4).toString('hex').toUpperCase();
  const card = await admin(ADMIN.ISSUE_CARD, { account: state.omarAcct, f48: { UID: state.omarUid } });
  state.omarPan = card.response.f(2);
  assert.match(state.omarPan, new RegExp(`^${bank.bin}\\d{10}$`));

  await admin(ADMIN.REGISTER_TERMINAL, {
    f48: { TID: tid, CLASS: 'POS', MERCHANT: `M${suffix}`, MERCHANT_NAME: `ADNAN BAR ${suffix}`, SETTLEMENT: state.adnanAcct, OFFLINE_LIMIT: 2000 },
  });
});

test('money enters the bank: opening capital transfer and a teller cash deposit', async () => {
  const t = await send(cbs, messages.transfer(backoffice, bank.capitalGl, state.omarAcct, 10000, 'OPENING ALLOWANCE'));
  assert.equal(rc(t), '00');
  const d = await send(cbs, messages.deposit(teller, state.adnanAcct, 2000));
  assert.equal(rc(d), '00');
  assert.equal(await balanceOf(state.omarAcct), 10000);
  assert.equal(await balanceOf(state.adnanAcct), 2000);
});

const posTerminal = sender(tid, '1', `M${suffix}`);
const posSender = () => posTerminal;
let purchase: Exchange;

test('POS purchase by RFID UID: approved, double entry moves 12.50 from Omar to the merchant', async () => {
  const s = posSender();
  await send(pos, messages.signOn(s));
  purchase = await send(pos, messages.purchase(s, { uid: state.omarUid }, 1250));
  assert.equal(rc(purchase), '00');
  assert.match(purchase.response.f(38), /^\d{6}$/, 'auth code');
  assert.equal(parseBalances(purchase.response.f(54))[0].minor, 8750);
  assert.equal(await balanceOf(state.adnanAcct), 3250);
});

test('idempotency: the same request resent is answered from history, not charged twice', async () => {
  const again = IsoMessage.unpack(purchase.rawRequest);
  const e = await send(pos, again);
  assert.equal(rc(e), '00');
  assert.equal(e.response.f(38), purchase.response.f(38), 'same auth code replayed');
  assert.equal(await balanceOf(state.omarAcct), 8750);
});

test('insufficient funds is declined with 51 and nothing moves', async () => {
  // one fening more than the balance: still under any sensible card limit (61)
  const e = await send(pos, messages.purchase(posSender(), { pan: state.omarPan }, 8751));
  assert.equal(rc(e), '51');
  assert.equal(await balanceOf(state.omarAcct), 8750);
});

test('reversal puts the money back; reversing twice is harmless', async () => {
  const original = {
    mti: '0200', stan: purchase.request.f(11), transmissionAt: purchase.request.f(7),
    rrn: purchase.request.f(37), terminalId: tid, acquirerId: '1',
  };
  const r1 = await send(pos, messages.reversal(posSender(), original));
  assert.equal(r1.response.mti, '0410');
  assert.equal(rc(r1), '00');
  assert.equal(await balanceOf(state.omarAcct), 10000);
  assert.equal(await balanceOf(state.adnanAcct), 2000);
  const r2 = await send(pos, messages.reversal(posSender(), original));
  assert.equal(rc(r2), '00');
  assert.equal(await balanceOf(state.omarAcct), 10000);
});

const GATEWAY_HTTP = process.env.GATEWAY_HTTP; // e.g. http://127.0.0.1:8080

test('lost response: CBS posts but the answer never arrives -> terminal gets 91, gateway auto-reverses', { skip: !GATEWAY_HTTP }, async () => {
  const before = await balanceOf(state.omarAcct);
  await fetch(`${GATEWAY_HTTP}/api/chaos`, { method: 'POST', body: JSON.stringify({ dropCbsResponses: 1 }) });
  const e = await send(pos, messages.purchase(posSender(), { uid: state.omarUid }, 500));
  assert.equal(rc(e), '91', 'terminal is told issuer inoperative');
  let done = false;
  for (let i = 0; i < 40 && !done; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const status = await (await fetch(`${GATEWAY_HTTP}/api/status`)).json();
    done = status.saf.some((s: { originalRrn: string; state: string }) => s.originalRrn === e.request.f(37) && s.state === 'done');
  }
  assert.ok(done, 'store-and-forward delivered the timeout reversal');
  assert.equal(await balanceOf(state.omarAcct), before, 'customer was not charged');
});

test('channel policy: back-office messages are refused on the terminal channel', { skip: pos === cbs }, async () => {
  const e = await send(pos, messages.admin(sender(tid, '1'), ADMIN.RECONCILE, {}));
  assert.equal(rc(e), '58');
});

test('a blocked card is declined with 62; lost cards can never be reactivated', async () => {
  await admin(ADMIN.CARD_STATUS, { pan: state.omarPan, f48: { STATUS: 'BLOCKED', REASON: 'e2e test' } });
  const e = await send(pos, messages.purchase(posSender(), { uid: state.omarUid }, 100));
  assert.equal(rc(e), '62');
  await admin(ADMIN.CARD_STATUS, { pan: state.omarPan, f48: { STATUS: 'ACTIVE' } });
  await admin(ADMIN.CARD_STATUS, { pan: state.omarPan, f48: { STATUS: 'LOST' } });
  const lost = await send(pos, messages.purchase(posSender(), { uid: state.omarUid }, 100));
  assert.equal(rc(lost), '41');
  const back = await send(cbs, messages.admin(backoffice, ADMIN.CARD_STATUS, { pan: state.omarPan, f48: { STATUS: 'ACTIVE' } }));
  assert.equal(rc(back), '57');
});

test('authorization rules: channels can only do what their class allows', async () => {
  const fromGl = await send(cbs, messages.transfer(online, bank.capitalGl, state.omarAcct, 100));
  assert.equal(rc(fromGl), '57', 'online channel may not touch GL accounts');
  const tellerPurchase = await send(cbs, messages.purchase(teller, { pan: state.omarPan }, 100));
  assert.equal(rc(tellerPurchase), '58', 'teller terminal may not do card purchases');
  const unknown = await send(cbs, messages.purchase(sender('NOPE0001', '1'), { pan: state.omarPan }, 100));
  assert.equal(rc(unknown), '58');
  const p2p = await send(cbs, messages.transfer(online, state.omarAcct, state.adnanAcct, 500, 'PIZZA'));
  assert.equal(rc(p2p), '00');
});

test('malformed message: answered with 30 format error, connection stays usable', async () => {
  const raw = await new Promise<string>((resolve, reject) => {
    const sock = net.createConnection({ host: CBS_HOST, port: CBS_PORT }, () => {
      sock.write(encodeFrame('0200' + 'F000000000000000' + '12'));
    });
    const d = new FrameDecoder();
    sock.on('data', (c) => { const [m] = d.push(c); if (m) { sock.destroy(); resolve(m); } });
    sock.on('error', reject);
    setTimeout(() => reject(new Error('no answer')), 3000);
  });
  const m = IsoMessage.unpack(raw);
  assert.equal(m.mti, '0210');
  assert.equal(m.f(39), '30');
});

test('reconciliation: cached balances match the ledger and the whole bank sums to zero', async () => {
  const e = await admin(ADMIN.RECONCILE, {});
  const r = parseKv(e.response.f(48));
  assert.equal(r.STATUS, 'OK');
  assert.equal(r.BREAKS, '0');
  assert.equal(r.LEDGER_TOTAL, '0');
});
