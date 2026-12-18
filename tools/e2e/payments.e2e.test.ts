// End-to-end: payment tags and paying friends.
//
//   core rules (always)   0600 / 970000 sets and releases tags (format,
//                         reserved words, taken, 90-day quarantine);
//                         0200 / 400000 with 48 TO_ALIAS= pays a tag; the
//                         customer channel pays other people only by tag,
//                         within P2P_TXN_LIMIT / P2P_DAILY_LIMIT, and a
//                         repeated RRN never pays twice.
//   app API (when the ibank service is reachable)   choose a tag, look up a
//                         friend, pay with the PIN, a double tap pays once,
//                         the friend sees who paid and why.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { IsoLink, IsoMessage, messages, sender, ADMIN, parseKv, parseBalances, type Exchange } from '@pbos/iso8583';
import { ensureInstalled } from './bank-install.ts';

const cbs = new IsoLink({ name: 'e2e-payments', host: process.env.CBS_HOST ?? '127.0.0.1', port: Number(process.env.CBS_PORT ?? 7000), timeoutMs: 8000 });
const backoffice = sender('BACKOFF1', '2');
const teller = sender('TELLER01', '2');
const app = sender('IBANK001', '3');
const sfx = randomBytes(2).toString('hex');
const rc = (e: Exchange) => e.response.f(39);
const f48 = (e: Exchange) => parseKv(e.response.f(48));
const send = (m: IsoMessage) => cbs.request(m);
let rrnSeq = Math.floor(Math.random() * 1e6);
const rrn = () => `T${sfx}${String(++rrnSeq).padStart(7, '0')}`.slice(0, 12).toUpperCase();

type Party = { cif: string; acct: string; tag: string };
const A = { tag: `alice.${sfx}` } as Party;
const B = { tag: `bob_${sfx}` } as Party;
const C = { tag: `carol${sfx}` } as Party;

async function party(p: Party, first: string) {
  p.cif = parseKv((await send(messages.admin(backoffice, ADMIN.CREATE_CUSTOMER, { f48: { FIRST: first, LAST: `PAY${sfx}` } }))).response.f(48)).CIF;
  p.acct = (await send(messages.admin(backoffice, ADMIN.OPEN_ACCOUNT, { f48: { CIF: p.cif } }))).response.f(102);
}
const setTag = (s: ReturnType<typeof sender>, cif: string, tag: string) =>
  send(messages.admin(s, ADMIN.PAYMENT_TAG, { f48: { CIF: cif, ACTION: 'SET', ALIAS: tag } }));
const releaseTag = (cif: string) => send(messages.admin(backoffice, ADMIN.PAYMENT_TAG, { f48: { CIF: cif, ACTION: 'RELEASE' } }));
const pay = (from: Party, tag: string, amountMinor: number, ref = rrn(), memo?: string) =>
  send(messages.payByTag(app, { cif: from.cif, from: from.acct, tag, amountMinor, memo, rrn: ref }));
const balance = async (acct: string) => parseBalances((await send(messages.balance(teller, { account: acct }))).response.f(54))[0].minor;
async function withParam<T>(name: string, value: number, fn: () => Promise<T>): Promise<T> {
  const set = await send(messages.admin(backoffice, ADMIN.SET_PARAMETER, { f48: { PARAM: name, VALUE: value } }));
  assert.equal(rc(set), '00');
  try {
    return await fn();
  } finally {
    await send(messages.admin(backoffice, ADMIN.SET_PARAMETER, { f48: { PARAM: name, VALUE: f48(set).BEFORE } }));
  }
}

before(async () => {
  cbs.connect();
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('cannot connect to the CBS')), 5000);
    cbs.once('up', () => { clearTimeout(t); resolve(); });
  });
  await ensureInstalled(cbs);
  await party(A, 'ALICE');
  await party(B, 'BOB');
  await party(C, 'CAROL');
  assert.equal(rc(await send(messages.deposit(teller, A.acct, 10_000))), '00');
});
after(() => cbs.close());

test('core: tags are checked: format, reserved words, one owner', async () => {
  const ok = await setTag(backoffice, B.cif, `@${B.tag.toUpperCase()}`);
  assert.equal(rc(ok), '00');
  assert.equal(f48(ok).ALIAS, B.tag, 'stored without @, in lower case');
  assert.equal(f48(ok).ACCOUNT, B.acct, 'pays into the first account');

  const bad = await setTag(backoffice, C.cif, 'no..dots');
  assert.equal(rc(bad), '30');
  assert.equal(f48(bad).REASON, 'FORMAT');
  const reserved = await setTag(backoffice, C.cif, 'bank');
  assert.equal(f48(reserved).REASON, 'RESERVED');
  const taken = await setTag(app, C.cif, B.tag);
  assert.equal(rc(taken), '12');
  assert.equal(f48(taken).REASON, 'TAKEN');

  // the customer app sets its own customer's tag
  assert.equal(rc(await setTag(app, A.cif, A.tag)), '00');
  assert.equal(rc(await setTag(app, C.cif, C.tag)), '00');
});

test('core: paying a tag moves money to the right account, and a repeated RRN pays once', async () => {
  const [a0, b0] = [await balance(A.acct), await balance(B.acct)];
  const ref = rrn();
  const first = await pay(A, `@${B.tag}`, 250, ref, 'Pizza');
  assert.equal(rc(first), '00');
  assert.equal(rc(await pay(A, B.tag, 250, ref, 'Pizza')), '00', 'the retry gets the first answer');
  assert.equal(await balance(A.acct), a0 - 250, 'debited once');
  assert.equal(await balance(B.acct), b0 + 250, 'credited once');
});

test('core: the app pays other people only by tag, never itself, never an unknown tag', async () => {
  assert.equal(rc(await pay(A, `nobody${sfx}`, 100)), '52');
  assert.equal(rc(await pay(A, A.tag, 100)), '12', 'own tag pays into the same account');
  const byNumber = messages.transfer(app, A.acct, B.acct, 100);
  byNumber.set(48, `CIF=${A.cif}`);
  assert.equal(rc(await send(byNumber)), '57', 'by account number only between own accounts');
  const notMine = messages.payByTag(app, { cif: B.cif, from: A.acct, tag: C.tag, amountMinor: 100, rrn: rrn() });
  assert.equal(rc(await send(notMine)), '57', "Bob cannot pay from Alice's account");
  assert.equal(rc(await pay(B, A.tag, 10_000)), '51', 'funds are checked as for any transfer');
});

test('core: per-payment and daily app limits, with what is left', async () => {
  await withParam('P2P_TXN_LIMIT', 1000, async () => {
    const r = await pay(A, B.tag, 1001);
    assert.equal(rc(r), '61');
    assert.equal(f48(r).REASON, 'TXN_LIMIT');
    assert.equal(rc(await pay(A, B.tag, 1000)), '00');
  });
  // Alice sent 250 + 1000 today; allow 1300 a day: 50 left
  await withParam('P2P_DAILY_LIMIT', 1300, async () => {
    const r = await pay(A, B.tag, 100);
    assert.equal(rc(r), '61');
    assert.equal(f48(r).REASON, 'DAILY_LIMIT');
    assert.equal(f48(r).LEFT, '50');
    assert.equal(rc(await pay(A, B.tag, 50)), '00');
  });
  // staff channels are not bound by the app's limits
  await withParam('P2P_TXN_LIMIT', 1000, async () => {
    const staff = messages.transfer(teller, A.acct, B.acct, 5000);
    assert.equal(rc(await send(staff)), '00');
  });
});

test('core: a released tag stops working and cannot go to someone else for 90 days', async () => {
  assert.equal(rc(await releaseTag(C.cif)), '00');
  assert.equal(rc(await pay(A, C.tag, 100)), '52');
  const grab = await setTag(backoffice, B.cif, C.tag);
  assert.equal(f48(grab).REASON, 'QUARANTINED');
  assert.equal(rc(await setTag(backoffice, C.cif, C.tag)), '00', 'its owner may take it back');
  assert.equal(rc(await pay(A, C.tag, 100)), '00');
});

test('core: a new tag replaces the old one', async () => {
  const renamed = await setTag(backoffice, C.cif, `${C.tag}x`);
  assert.equal(rc(renamed), '00');
  assert.equal(f48(renamed).PREVIOUS, C.tag);
  assert.equal(rc(await pay(A, C.tag, 100)), '52');
  assert.equal(rc(await pay(A, `${C.tag}x`, 100)), '00');
});

// ---------------------------------------------------------------------------
// The app API, through the ibank service
// ---------------------------------------------------------------------------

const IBANK = process.env.IBANK_URL;
const INTERNAL = process.env.IBANK_INTERNAL_URL;
const TOKEN = process.env.IBANK_INTERNAL_TOKEN;
const apiTests = IBANK && INTERNAL && TOKEN ? test : test.skip;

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
async function enrol(p: Party, pin: string) {
  const { code } = await (await fetch(`${INTERNAL}/internal/activation-codes`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ cif: p.cif, issuedBy: 'e2e' }),
  })).json() as { code: string };
  const b = browser();
  assert.equal((await b('/activate', { cif: p.cif, code, pin, deviceName: 'e2e' })).body.ok, true);
  return b;
}

apiTests('app: choose a tag, find a friend, pay with the PIN; a double tap pays once', async () => {
  const D = { tag: '' } as Party;
  await party(D, 'DORA');
  assert.equal(rc(await send(messages.deposit(teller, D.acct, 3000))), '00');
  const dora = await enrol(D, '4826');
  const bob = await enrol(B, '5937');

  // a tag, suggested from the first name
  const t = (await dora('/tag')).body;
  assert.equal(t.tag, null);
  assert.match(t.suggestion ?? '', /^dora/);
  D.tag = `dora.${sfx}`;
  assert.equal((await dora('/tag', { tag: `@${D.tag}` })).body.tag, D.tag);
  assert.equal((await dora('/tag', { tag: B.tag })).status, 409, "Bob's tag is taken");
  assert.equal((await dora('/home')).body.tag, D.tag);

  // confirmation of payee: a name, never an account number
  const found = (await dora(`/payees/${B.tag}`)).body;
  assert.equal(found.name, `Bob Pay${sfx}`);
  assert.equal(found.self, false);
  assert.equal(JSON.stringify(found).includes(B.acct), false);
  assert.equal((await dora(`/payees/${D.tag}`)).body.self, true);
  assert.equal((await dora(`/payees/nobody${sfx}`)).status, 404);

  // pay: wrong PIN, then right; the same key again pays nothing more
  const key = randomUUID();
  const wrong = await dora('/payments', { key, to: B.tag, amount: 1250, note: 'Cinema; CIF=00000001', pin: '0000' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.code, 'WRONG_PIN');
  const before = (await dora('/home')).body.total;
  const paid = await dora('/payments', { key, to: B.tag, amount: 1250, note: 'Cinema; CIF=00000001', pin: '4826' });
  assert.equal(paid.body.ok, true, JSON.stringify(paid.body));
  assert.equal(paid.body.to.firstName, 'Bob');
  const again = await dora('/payments', { key, to: B.tag, amount: 1250, note: 'Cinema; CIF=00000001', pin: '4826' });
  assert.equal(again.body.ok, true);
  assert.equal(again.body.txId, paid.body.txId);
  const home = (await dora('/home')).body;
  assert.equal(home.total, before - 1250, 'paid once');
  assert.equal(home.limits.sentToday, 1250);
  assert.equal((await dora('/payments', { key, to: B.tag, amount: 999, pin: '4826' })).status, 409, 'a key is one payment');

  // Bob sees who paid and why; Dora sees Bob among her recent people
  const bobSees = (await bob('/activity')).body.find((x: any) => x.txId === paid.body.txId);
  assert.equal(bobSees.amount, 1250);
  assert.equal(bobSees.sub, `Cinema, CIF=00000001 · @${D.tag}`, 'the note arrives, the ; cannot add a key');
  const detail = (await bob(`/tx/${paid.body.txId}`)).body;
  assert.equal(detail.tag, D.tag);
  assert.equal(detail.method, 'Payment to a PBOS friend');
  assert.equal(detail.narrative, undefined, 'no raw narrative with account numbers');
  assert.ok((await dora('/payees/recent')).body.some((p: any) => p.tag === B.tag));

  // not enough money: a clear answer, nothing moves
  const broke = await dora('/payments', { key: randomUUID(), to: B.tag, amount: 20_000, pin: '4826' });
  assert.equal(broke.status, 409);
  assert.equal(broke.body.rc, '51');
});

(IBANK ? test : test.skip)('app: pay links open the app, the QR libraries load, only the app may use the camera', async () => {
  const page = await fetch(`${IBANK}/pay/@adnan?amount=12.50&note=Pizza`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await page.text(), /<script type="module" src="\/js\/app\.js">/);
  assert.equal(page.headers.get('permissions-policy'), 'camera=(self), microphone=(), geolocation=()');
  for (const f of ['/vendor/qrcode.mjs', '/vendor/jsqr.js', '/js/paylink.js']) {
    const r = await fetch(`${IBANK}${f}`);
    assert.equal(r.status, 200, f);
    assert.match(r.headers.get('content-type') ?? '', /javascript/, f);
    assert.equal(r.headers.get('cache-control'), 'no-cache', f);
    await r.arrayBuffer();
  }
  // only the two named files: anything else under /vendor is just the app page
  const other = await fetch(`${IBANK}/vendor/express`);
  assert.match(other.headers.get('content-type') ?? '', /text\/html/);
  await other.arrayBuffer();
});
