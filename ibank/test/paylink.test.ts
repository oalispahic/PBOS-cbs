// Pay links and the QR code round trip: the app draws codes with
// qrcode-generator and reads them with jsQR, so prove the two agree on the
// links we actually make.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
// @ts-expect-error plain JS module shared with the browser
import { buildPayLink, parsePayLink, amountToMinor, cleanNote } from '../public/js/paylink.js';

const require = createRequire(import.meta.url);
const qrcode = require('qrcode-generator');
const jsQR = require('jsqr');

const O = 'https://pbos.example';

test('a pay link round-trips tag, amount and note', () => {
  const link = buildPayLink(O, { tag: '@Omar', amountMinor: 1250, note: 'Friday pizza' });
  assert.equal(link, 'https://pbos.example/pay/@omar?amount=12.50&note=Friday+pizza');
  assert.deepEqual(parsePayLink(link, O), { tag: 'omar', amountMinor: 1250, note: 'Friday pizza' });
  assert.deepEqual(parsePayLink(`${O}/pay/adnan`, O), { tag: 'adnan', amountMinor: 0, note: '' });
  assert.deepEqual(parsePayLink('/pay/@emir/', O), { tag: 'emir', amountMinor: 0, note: '' });
});

test('non-ASCII notes stay ASCII in the link and come back intact', () => {
  const link = buildPayLink(O, { tag: 'adem', note: 'Ćevapi i pivo 🍺' });
  assert.match(link, /^[\x21-\x7e]+$/);
  assert.equal(parsePayLink(link, O)?.note, 'Ćevapi i pivo 🍺');
});

test('anything that is not our own pay link is refused', () => {
  for (const bad of [
    'https://pbos-example.evil/pay/@omar',     // a look-alike site
    'http://pbos.example/pay/@omar',           // another origin (scheme)
    `${O}/pay/@admin;CIF=1`,                    // not a valid tag
    `${O}/pay/@a`,                              // too short
    `${O}/pay/@omar/extra`,
    `${O}/send/@omar`,
    'javascript:alert(1)',
    'WIFI:S:home;T:WPA;P:secret;;',
    '',
  ]) assert.equal(parsePayLink(bad, O), null, bad);
});

test('bad amounts are dropped, never guessed', () => {
  for (const a of ['-5', '0', '1.234', '1e3', 'abc', '99999999', ' ']) assert.equal(amountToMinor(a), 0, a);
  assert.equal(amountToMinor('12,5'), 1250);
  assert.equal(parsePayLink(`${O}/pay/@omar?amount=-20`, O)?.amountMinor, 0);
  assert.equal(parsePayLink(`${O}/pay/@omar?amount=0.01`, O)?.amountMinor, 1);
});

test('notes lose control characters and are capped', () => {
  assert.equal(cleanNote('a\nb\tc\u0000d'), 'a b c d');
  assert.equal(cleanNote('x'.repeat(300)).length, 100);
  assert.throws(() => buildPayLink(O, { tag: 'no' }));
});

test('the QR code we draw is read back by the scanner library', () => {
  const link = buildPayLink(O, { tag: 'omar.a', amountMinor: 123456, note: 'Rent for December, flat 3B' });
  const qr = qrcode(0, 'M');
  qr.addData(link);
  qr.make();
  const n = qr.getModuleCount();
  const cell = 4, quiet = 4, size = (n + quiet * 2) * cell;
  const rgba = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!qr.isDark(r, c)) continue;
    for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++) {
      const i = (((r + quiet) * cell + y) * size + (c + quiet) * cell + x) * 4;
      rgba[i] = rgba[i + 1] = rgba[i + 2] = 0;
    }
  }
  const got = jsQR(rgba, size, size);
  assert.ok(got, 'jsQR found no code');
  assert.equal(got.data, link);
  assert.deepEqual(parsePayLink(got.data, O), { tag: 'omar.a', amountMinor: 123456, note: 'Rent for December, flat 3B' });
});
