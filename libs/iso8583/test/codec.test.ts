import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IsoMessage, IsoFormatError, FrameDecoder, encodeFrame, parseBalances, toMinor, formatMinor, makeRrn, maskedValue, kv, parseKv } from '../src/index.ts';

test('0800 echo packs to the same bytes as the Pascal CBS (classic 8220/0400 bitmap)', () => {
  const m = new IsoMessage('0800', { 7: '1216224420', 11: '42', 70: '301' });
  assert.equal(m.pack(), '0800' + '8220000000000000' + '0400000000000000' + '1216224420' + '000042' + '301');
});

test('pack/unpack round trip with LLVAR, padding and secondary bitmap', () => {
  const m = new IsoMessage('0200', { 2: '7770010000000425', 3: '000000', 4: 1250, 41: 'POS003', 102: 'BA391290079401028494' });
  const u = IsoMessage.unpack(m.pack());
  assert.equal(u.fields.get(41), 'POS003  ');
  assert.equal(u.f(4), '000000001250');
  assert.equal(u.f(2), '7770010000000425');
  assert.equal(u.f(102), 'BA391290079401028494');
  assert.equal(u.toObject().fields['2'], '777001******0425');
  assert.equal(u.responseMti(), '0210');
});

test('rejects malformed messages', () => {
  const ok = new IsoMessage('0800', { 11: '1', 70: '301' }).pack();
  assert.throws(() => IsoMessage.unpack(ok + 'X'), IsoFormatError);
  assert.throws(() => new IsoMessage('0200', { 4: '12.50' }).pack(), IsoFormatError);
  assert.throws(() => IsoMessage.unpack('0200ZZZZZZZZZZZZZZZZ'), IsoFormatError);
});

test('frames survive TCP splitting', () => {
  const d = new FrameDecoder();
  const a = encodeFrame('hello');
  const b = encodeFrame('world!');
  const all = Buffer.concat([a, b]);
  assert.deepEqual(d.push(all.subarray(0, 3)), []);
  assert.deepEqual(d.push(all.subarray(3, 9)), ['hello']);
  assert.deepEqual(d.push(all.subarray(9)), ['world!']);
});

test('helpers', () => {
  assert.equal(toMinor('12.50'), 1250);
  assert.equal(toMinor('7'), 700);
  assert.throws(() => toMinor('-1'));
  assert.equal(formatMinor(-1250), '-12.50');
  assert.equal(makeRrn('42', new Date(2026, 11, 16)), '261216000042');
  assert.deepEqual(parseBalances('0001977C0000000087500002977D000000000100'), [
    { type: 'ledger', minor: 8750 },
    { type: 'available', minor: -100 },
  ]);
});

test('secrets in field 48 are masked for logs and the UI', () => {
  assert.equal(maskedValue(48, 'OPR=OMAR;PWD=hunter22;SES=0123abcd'), 'OPR=OMAR;PWD=****;SES=****');
  assert.equal(maskedValue(48, 'FIRST=OMAR'), 'FIRST=OMAR');
  const m = new IsoMessage('0600', { 3: '990000', 48: 'OPR=OMAR;PWD=hunter22' });
  assert.equal(m.toObject().fields['48'], 'OPR=OMAR;PWD=****');
});

test('a ; in a field 48 value cannot smuggle in another key', () => {
  const f48 = kv({ CIF: '00000001', TO_ALIAS: 'adnan', MEMO: 'pizza;CIF=00000002;TO_ALIAS=thief' });
  assert.equal(f48, 'CIF=00000001;TO_ALIAS=adnan;MEMO=pizza,CIF=00000002,TO_ALIAS=thief');
  assert.deepEqual(parseKv(f48), { CIF: '00000001', TO_ALIAS: 'adnan', MEMO: 'pizza,CIF=00000002,TO_ALIAS=thief' });
});
