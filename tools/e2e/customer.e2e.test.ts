// End-to-end: the customer channel.
//
//   core rules (always)   terminal IBANK001 (class CUSTOMER) must name the
//                         customer, and may only touch that customer's cards
//                         and accounts; a freeze by the bank can't be lifted
//                         by the customer.
//   app API (when the ibank service is reachable: IBANK_URL plus
//   IBANK_INTERNAL_URL / IBANK_INTERNAL_TOKEN)   activation, PIN login,
//                         sessions, freeze through the app.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { IsoLink, IsoMessage, messages, sender, ADMIN, parseKv, type Exchange } from '@pbos/iso8583';
import { ensureInstalled, type BankIdentity } from './bank-install.ts';

const cbs = new IsoLink({ name: 'e2e-customer', host: process.env.CBS_HOST ?? '127.0.0.1', port: Number(process.env.CBS_PORT ?? 7000), timeoutMs: 8000 });
const backoffice = sender('BACKOFF1', '2');
const teller = sender('TELLER01', '2');
const app = sender('IBANK001', '3');
const sfx = randomBytes(2).toString('hex').toUpperCase();
const rc = (e: Exchange) => e.response.f(39);
const send = (m: IsoMessage) => cbs.request(m);

type Party = { cif: string; acct: string; pan: string };
const A = {} as Party;
const B = {} as Party;
let bank: BankIdentity;
let tid = '';

async function party(p: Party, first: string) {
  p.cif = parseKv((await send(messages.admin(backoffice, ADMIN.CREATE_CUSTOMER, { f48: { FIRST: first, LAST: `APP${sfx}` } }))).response.f(48)).CIF;
  p.acct = (await send(messages.admin(backoffice, ADMIN.OPEN_ACCOUNT, { f48: { CIF: p.cif } }))).response.f(102);
  p.pan = (await send(messages.admin(backoffice, ADMIN.ISSUE_CARD, { account: p.acct }))).response.f(2);
}
const cardStatus = (cif: string | null, pan: string, status: string) =>
  send(messages.admin(app, ADMIN.CARD_STATUS, { pan, f48: { ...(cif ? { CIF: cif } : {}), STATUS: status } }));

before(async () => {
  cbs.connect();
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('cannot connect to the CBS')), 5000);
    cbs.once('up', () => { clearTimeout(t); resolve(); });
  });
  bank = await ensureInstalled(cbs);
  await party(A, 'ALICE');
  await party(B, 'BOB');
  assert.equal(rc(await send(messages.deposit(teller, A.acct, 5000))), '00');
  assert.equal(rc(await send(messages.deposit(teller, B.acct, 700, 'Pizza money from Alice'))), '00');
  tid = `C${sfx}`;
  await send(messages.admin(backoffice, ADMIN.REGISTER_TERMINAL, { f48: { TID: tid, CLASS: 'POS', MERCHANT: `CM${sfx}`, MERCHANT_NAME: `APP SHOP ${sfx}`, SETTLEMENT: B.acct } }));
});
after(() => cbs.close());

test('core: the customer channel must say which customer it acts for', async () => {
  assert.equal(rc(await cardStatus(null, A.pan, 'BLOCKED')), '63');
});

test('core: a customer freezes and unfreezes their own card; a frozen card is declined', async () => {
  assert.equal(rc(await cardStatus(A.cif, A.pan, 'BLOCKED')), '00');
  const pos = sender(tid, '1', `CM${sfx}`);
  assert.equal(rc(await send(messages.purchase(pos, { pan: A.pan }, 100))), '62');
  assert.equal(rc(await cardStatus(A.cif, A.pan, 'ACTIVE')), '00');
  assert.equal(rc(await send(messages.purchase(pos, { pan: A.pan }, 100))), '00');
});

test("core: nobody touches another customer's card or account", async () => {
  assert.equal(rc(await cardStatus(B.cif, A.pan, 'BLOCKED')), '57');
  const steal = messages.transfer(app, A.acct, B.acct, 100);
  steal.set(48, `CIF=${B.cif}`);
  assert.equal(rc(await send(steal)), '57');
  // Even from her own account, the app pays other people only by payment
  // tag (payments.e2e.test.ts), never by account number.
  const own = messages.transfer(app, A.acct, B.acct, 100);
  own.set(48, `CIF=${A.cif}`);
  assert.equal(rc(await send(own)), '57');
});

test('core: a block the bank put on a card cannot be lifted by the customer', async () => {
  assert.equal(rc(await send(messages.admin(backoffice, ADMIN.CARD_STATUS, { pan: A.pan, f48: { STATUS: 'BLOCKED', REASON: 'FRAUD CHECK' } }))), '00');
  assert.equal(rc(await cardStatus(A.cif, A.pan, 'ACTIVE')), '57');
  assert.equal(rc(await send(messages.admin(backoffice, ADMIN.CARD_STATUS, { pan: A.pan, f48: { STATUS: 'ACTIVE' } }))), '00');
});

// ---------------------------------------------------------------------------
// The app API, through the ibank service
// ---------------------------------------------------------------------------

const IBANK = process.env.IBANK_URL;
const INTERNAL = process.env.IBANK_INTERNAL_URL;
const TOKEN = process.env.IBANK_INTERNAL_TOKEN;
const apiTests = IBANK && INTERNAL && TOKEN ? test : test.skip;

/** A browser: keeps cookies, sends the app header. */
function browser() {
  const jar = new Map<string, string>();
  return async (path: string, body?: unknown) => {
    const r = await fetch(`${IBANK}/api${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'x-pbos-app': '1', cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of r.headers.getSetCookie()) {
      const [kv, ...attrs] = c.split(';');
      const [k, v] = kv.split('=');
      if (attrs.some((a) => a.trim() === 'Max-Age=0')) jar.delete(k.trim()); else jar.set(k.trim(), v);
    }
    return { status: r.status, body: await r.json().catch(() => ({})) as any };
  };
}

apiTests('app: activation code, PIN, home, freeze, logout, wrong PIN, other customers invisible', async () => {
  const code = await (await fetch(`${INTERNAL}/internal/activation-codes`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ cif: A.cif, issuedBy: 'e2e' }),
  })).json() as { code: string };
  assert.match(code.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  const b = browser();
  assert.equal((await b('/device')).body.enrolled, false);
  assert.equal((await b('/activate', { cif: A.cif, code: code.code, pin: '1234' })).status, 400, 'too easy a PIN');
  assert.equal((await b('/activate', { cif: A.cif, code: code.code, pin: '4826', deviceName: 'e2e' })).body.ok, true);
  assert.equal((await b('/activate', { cif: A.cif, code: code.code, pin: '4826' })).status, 400, 'codes work once');

  const home = (await b('/home')).body;
  assert.equal(home.customer.cif, A.cif);
  assert.equal(home.accounts[0].number, A.acct);
  const card = home.cards[0];
  assert.equal((await b(`/cards/${card.id}/freeze`, {})).body.status, 'BLOCKED');
  assert.equal((await b('/home')).body.cards[0].frozenByMe, true);
  assert.equal((await b(`/cards/${card.id}/unfreeze`, {})).body.status, 'ACTIVE');

  const mine = (await b('/activity')).body;
  assert.ok(mine.length >= 2);
  assert.ok(mine.every((t: any) => t.account === A.acct));

  await b('/logout', {});
  assert.equal((await b('/home')).status, 401);
  const wrong = await b('/login', { pin: '0000' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.attemptsLeft, 4);
  assert.equal((await b('/login', { pin: '4826' })).body.ok, true);

  // Bob's transactions do not exist for Alice
  const bob = browser();
  const bobCode = await (await fetch(`${INTERNAL}/internal/activation-codes`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ cif: B.cif }),
  })).json() as { code: string };
  await bob('/activate', { cif: B.cif, code: bobCode.code, pin: '5937' });
  const bobTx = (await bob('/activity')).body.find((t: any) => t.kind === 'cash');   // Bob's alone
  assert.equal(bobTx.sub, 'Pizza money from Alice', 'the teller\'s reason reaches the customer');
  const detail = (await bob(`/tx/${bobTx.txId}`)).body;
  assert.equal(detail.note, 'Pizza money from Alice');
  assert.equal(detail.by, 'A teller at the counter');
  assert.equal((await b(`/tx/${bobTx.txId}`)).status, 404);

  // without the app header, nothing changes
  const r = await fetch(`${IBANK}/api/cards/${card.id}/freeze`, { method: 'POST' });
  assert.equal(r.status, 403);
});
