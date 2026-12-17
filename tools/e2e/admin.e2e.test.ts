// End-to-end: operators, sessions, roles and system control (the core side
// of the operator console). Safe against a real stack: it creates its own
// operators and restores every switch it flips. It never scraps the bank;
// it only checks that a wrong confirmation is refused.
//
//   CBS_HOST=127.0.0.1 CBS_PORT=7000 npm run test:e2e

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { IsoLink, IsoMessage, messages, sender, ADMIN, parseKv, type Exchange } from '@pbos/iso8583';
import { ensureInstalled, type BankIdentity } from './bank-install.ts';

const cbs = new IsoLink({ name: 'e2e-admin', host: process.env.CBS_HOST ?? '127.0.0.1', port: Number(process.env.CBS_PORT ?? 7000), timeoutMs: 8000 });
const backoffice = sender('BACKOFF1', '2');
const consoleTerm = sender('CONSOLE1', '2');
const teller = sender('TELLER01', '2');
const online = sender('WEB00001', '2');

const sfx = randomBytes(2).toString('hex').toUpperCase();
const opr = `O${sfx}`;
const adm = `A${sfx}`;
const pwd = randomBytes(9).toString('hex');
let bank: BankIdentity;
let account = '';

const rc = (e: Exchange) => e.response.f(39);
const send = (m: IsoMessage) => cbs.request(m);
/** A console message under an operator session. */
function withSession(m: IsoMessage, ses: string): IsoMessage {
  const f48 = m.f(48);
  return m.set(48, f48 ? `${f48};SES=${ses}` : `SES=${ses}`);
}
async function signOn(id: string, password: string): Promise<Exchange> {
  return send(messages.admin(consoleTerm, ADMIN.SIGN_ON, { f48: { OPR: id, PWD: password } }));
}

before(async () => {
  cbs.connect();
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('cannot connect to the CBS')), 5000);
    cbs.once('up', () => { clearTimeout(t); resolve(); });
  });
  bank = await ensureInstalled(cbs);
  const c = await send(messages.admin(backoffice, ADMIN.CREATE_CUSTOMER, { f48: { FIRST: 'ADMIN', LAST: `E2E${sfx}` } }));
  const a = await send(messages.admin(backoffice, ADMIN.OPEN_ACCOUNT, { f48: { CIF: parseKv(c.response.f(48)).CIF } }));
  account = a.response.f(102);
});
after(() => cbs.close());

test('status: the core reports itself (0600 / 992000)', async () => {
  const e = await send(messages.admin(backoffice, ADMIN.STATUS, {}));
  assert.equal(rc(e), '00');
  const s = parseKv(e.response.f(48));
  assert.equal(s.BANK_STATUS, 'OPEN');
  assert.equal(s.BANK, bank.bank);
  assert.ok(Number(s.CONNS) >= 1);
});

test('installation is refused once the bank is open', async () => {
  const e = await send(messages.admin(backoffice, ADMIN.INSTALL_BANK, { f48: { BANK_NAME: 'X', BANK_CODE: '123', COUNTRY: 'BA', BRANCH_CODE: '001', BRANCH_NAME: 'X', CARD_BIN: '412345', OPR: 'XX', PWD: 'longenough' } }));
  assert.equal(rc(e), '12');
});

test('the console channel needs a signed-on operator', async () => {
  const e = await send(messages.admin(consoleTerm, ADMIN.CREATE_CUSTOMER, { f48: { FIRST: 'NO', LAST: 'SESSION' } }));
  assert.equal(rc(e), '63');
});

test('operators: added from the back-office, wrong password refused, roles enforced', async () => {
  for (const [id, role] of [[opr, 'OPERATOR'], [adm, 'ADMIN']]) {
    const e = await send(messages.admin(backoffice, ADMIN.OPERATORS, { f48: { ACTION: 'ADD', OPR: id, ROLE: role, PWD: pwd } }));
    assert.equal(rc(e), '00', `add ${id}`);
  }
  assert.equal(rc(await signOn(opr, 'not-the-password')), '63');
  const s = await signOn(opr, pwd);
  assert.equal(rc(s), '00');
  const ses = parseKv(s.response.f(48)).SES;
  assert.match(ses, /^[0-9a-f]{32}$/);

  // OPERATOR may do the daily work ...
  const d = await send(withSession(messages.deposit(consoleTerm, account, 500), ses));
  assert.equal(rc(d), '00');
  // ... but not control the system
  const stop = await send(withSession(messages.admin(consoleTerm, ADMIN.AUTH_SWITCH, { f48: { MODE: 'STOP', REASON: 'e2e' } }), ses));
  assert.equal(rc(stop), '63');

  // sign-off ends the session for good
  assert.equal(rc(await send(withSession(messages.admin(consoleTerm, ADMIN.SIGN_OFF, {}), ses))), '00');
  assert.equal(rc(await send(withSession(messages.admin(consoleTerm, ADMIN.STATUS, {}), ses))), '63');
});

test('payment switch: STOP answers 91 to money requests, reversals and RESUME still work', async () => {
  const ses = parseKv((await signOn(adm, pwd)).response.f(48)).SES;
  const dep = await send(messages.deposit(teller, account, 300));
  assert.equal(rc(dep), '00');
  try {
    assert.equal(rc(await send(withSession(messages.admin(consoleTerm, ADMIN.AUTH_SWITCH, { f48: { MODE: 'STOP', REASON: 'e2e test' } }), ses))), '00');
    assert.equal(rc(await send(messages.deposit(teller, account, 100))), '91');
    // the deposit above can still be reversed: reversals give money back
    const rev = await send(messages.reversal(teller, {
      mti: '0200', stan: dep.request.f(11), transmissionAt: dep.request.f(7), rrn: dep.request.f(37),
      terminalId: 'TELLER01', acquirerId: '2', processingCode: '210000', amountMinor: 300,
    }));
    assert.equal(rc(rev), '00');
  } finally {
    assert.equal(rc(await send(withSession(messages.admin(consoleTerm, ADMIN.AUTH_SWITCH, { f48: { MODE: 'RESUME' } }), ses))), '00');
  }
  assert.equal(rc(await send(messages.deposit(teller, account, 100))), '00');
});

test('terminal control: a closed terminal gets 58 until it is opened again', async () => {
  const ses = parseKv((await signOn(adm, pwd)).response.f(48)).SES;
  const other = await send(messages.admin(backoffice, ADMIN.OPEN_ACCOUNT, { f48: { CIF: parseKv((await send(messages.admin(backoffice, ADMIN.CREATE_CUSTOMER, { f48: { FIRST: 'TWO', LAST: `E2E${sfx}` } }))).response.f(48)).CIF } }));
  try {
    assert.equal(rc(await send(withSession(messages.admin(consoleTerm, ADMIN.TERMINAL_CONTROL, { f48: { TID: 'WEB00001', ACTION: 'CLOSE', REASON: 'e2e' } }), ses))), '00');
    assert.equal(rc(await send(messages.transfer(online, account, other.response.f(102), 50))), '58');
  } finally {
    assert.equal(rc(await send(withSession(messages.admin(consoleTerm, ADMIN.TERMINAL_CONTROL, { f48: { TID: 'WEB00001', ACTION: 'OPEN' } }), ses))), '00');
  }
  assert.equal(rc(await send(messages.transfer(online, account, other.response.f(102), 50))), '00');
});

test('card purchase limit (parameter CARD_TXN_LIMIT): above it is declined with 61', async () => {
  const merchantCif = parseKv((await send(messages.admin(backoffice, ADMIN.CREATE_CUSTOMER, { f48: { FIRST: 'SHOP', LAST: `E2E${sfx}` } }))).response.f(48)).CIF;
  const settle = (await send(messages.admin(backoffice, ADMIN.OPEN_ACCOUNT, { f48: { CIF: merchantCif } }))).response.f(102);
  const pan = (await send(messages.admin(backoffice, ADMIN.ISSUE_CARD, { account }))).response.f(2);
  const tid = `L${sfx}`;
  assert.equal(rc(await send(messages.admin(backoffice, ADMIN.REGISTER_TERMINAL, {
    f48: { TID: tid, CLASS: 'POS', MERCHANT: `LM${sfx}`, MERCHANT_NAME: `LIMIT SHOP ${sfx}`, SETTLEMENT: settle },
  }))), '00');
  const pos = sender(tid, '1', `LM${sfx}`);
  const set = await send(messages.admin(backoffice, ADMIN.SET_PARAMETER, { f48: { PARAM: 'CARD_TXN_LIMIT', VALUE: 100 } }));
  assert.equal(rc(set), '00');
  const before = parseKv(set.response.f(48)).BEFORE;
  try {
    assert.equal(rc(await send(messages.purchase(pos, { pan }, 101))), '61');
    assert.equal(rc(await send(messages.purchase(pos, { pan }, 100))), '00');
  } finally {
    await send(messages.admin(backoffice, ADMIN.SET_PARAMETER, { f48: { PARAM: 'CARD_TXN_LIMIT', VALUE: before } }));
  }
});

test('too many wrong passwords revoke an operator; an admin can enable them again', async () => {
  for (let i = 0; i < 5; i++) assert.equal(rc(await signOn(opr, 'wrong-password')), '63');
  assert.equal(rc(await signOn(opr, pwd)), '63', 'revoked: even the right password is refused');
  assert.equal(rc(await send(messages.admin(backoffice, ADMIN.OPERATORS, { f48: { ACTION: 'ENABLE', OPR: opr } }))), '00');
  assert.equal(rc(await signOn(opr, pwd)), '00');
});

test('danger zone: a wrong confirmation never scraps the bank', async () => {
  const e = await send(messages.admin(backoffice, ADMIN.SCRAP_BANK, { f48: { CONFIRM: `not the name ${sfx}` } }));
  assert.ok(['12', '58'].includes(rc(e)), `expected 12 (wrong name) or 58 (danger zone off), got ${rc(e)}`);
  const s = parseKv((await send(messages.admin(backoffice, ADMIN.STATUS, {}))).response.f(48));
  assert.equal(s.BANK_STATUS, 'OPEN');
});

test('operators are cleaned up: disabled at the end', async () => {
  for (const id of [opr, adm]) {
    assert.equal(rc(await send(messages.admin(backoffice, ADMIN.OPERATORS, { f48: { ACTION: 'DISABLE', OPR: id } }))), '00');
  }
});
