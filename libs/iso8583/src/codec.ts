// ISO 8583 codec for the PBOS dialect. Mirrors cbs/src/protocol/iso8583.pas
// and reads the same spec/iso8583/fields.json, so both sides always agree.
//
//   MTI(4) + primary bitmap(16 hex) [+ secondary bitmap(16 hex)] + fields

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type FieldSpec = {
  name: string;
  type: 'n' | 'an' | 'ans';
  length: number;
  prefix?: 'LL' | 'LLL';
  sensitive?: boolean;
};

export type ResponseCodeInfo = { text: string; action: string };

const SPEC_DIR =
  process.env.PBOS_SPEC_DIR ?? fileURLToPath(new URL('../../../spec/iso8583/', import.meta.url));

export const fieldSpecs: Record<string, FieldSpec> = JSON.parse(
  readFileSync(SPEC_DIR + '/fields.json', 'utf8'),
).fields;

export const codes: {
  mti: Record<string, string>;
  processingCodes: Record<string, { name: string; mti: string[]; terminalClass: string }>;
  networkCodes: Record<string, string>;
  responseCodes: Record<string, ResponseCodeInfo>;
} = JSON.parse(readFileSync(SPEC_DIR + '/codes.json', 'utf8'));

export class IsoFormatError extends Error {}

const isDigits = (s: string) => /^[0-9]+$/.test(s);

export function maskPan(pan: string): string {
  const p = pan.trim();
  if (p.length < 10) return '*'.repeat(p.length);
  return p.slice(0, 6) + '*'.repeat(p.length - 10) + p.slice(-4);
}

/** Field 48 may carry an operator password (PWD=) or session token (SES=). */
export function maskSecrets48(value: string): string {
  return value.split(';').map((p) => {
    const i = p.indexOf('=');
    const key = i > 0 ? p.slice(0, i).trim().toUpperCase() : '';
    return key === 'PWD' || key === 'SES' ? `${p.slice(0, i + 1)}****` : p;
  }).join(';');
}

export function maskedValue(n: number, value: string): string {
  if (fieldSpecs[String(n)]?.sensitive) return maskPan(value);
  return n === 48 ? maskSecrets48(value) : value;
}

export class IsoMessage {
  mti: string;
  fields: Map<number, string>;

  constructor(mti = '0000', fields: Record<number, string | number | undefined> = {}) {
    this.mti = mti;
    this.fields = new Map();
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined && v !== '') this.set(Number(k), String(v));
    }
  }

  set(n: number, value: string | number): this {
    if (n < 2 || n > 128) throw new IsoFormatError(`field ${n} out of range`);
    this.fields.set(n, String(value));
    return this;
  }

  has(n: number): boolean {
    return this.fields.has(n);
  }

  /** Trimmed value, '' when absent. */
  f(n: number): string {
    return (this.fields.get(n) ?? '').trim();
  }

  responseMti(): string {
    return this.mti.slice(0, 2) + String(Number(this.mti[2]) + 1) + this.mti[3];
  }

  pack(): string {
    if (!/^[0-9]{4}$/.test(this.mti)) throw new IsoFormatError('MTI must be 4 digits');
    const present = [...this.fields.keys()].sort((a, b) => a - b);
    const bits = new Array<boolean>(129).fill(false);
    for (const n of present) bits[n] = true;
    if (present.some((n) => n > 64)) bits[1] = true;

    let body = '';
    for (const n of present) {
      const spec = fieldSpecs[String(n)];
      if (!spec) throw new IsoFormatError(`field ${n} is not defined in the spec`);
      let value = this.fields.get(n)!;
      if (value.length > spec.length)
        throw new IsoFormatError(`field ${n} is ${value.length} long, max ${spec.length}`);
      if (spec.type === 'n' && value !== '' && !isDigits(value))
        throw new IsoFormatError(`field ${n} must be numeric`);
      if (!spec.prefix) {
        value = spec.type === 'n' ? value.padStart(spec.length, '0') : value.padEnd(spec.length, ' ');
      } else {
        const width = spec.prefix === 'LL' ? 2 : 3;
        value = String(value.length).padStart(width, '0') + value;
      }
      body += value;
    }

    let bitmap = '';
    const nibbles = bits[1] ? 32 : 16;
    for (let nib = 0; nib < nibbles; nib++) {
      let v = 0;
      for (let k = 0; k < 4; k++) if (bits[nib * 4 + k + 1]) v |= 8 >> k;
      bitmap += v.toString(16).toUpperCase();
    }
    return this.mti + bitmap + body;
  }

  static unpack(data: string): IsoMessage {
    if (data.length < 20) throw new IsoFormatError('message too short');
    const msg = new IsoMessage(data.slice(0, 4));
    if (!isDigits(msg.mti)) throw new IsoFormatError('MTI must be 4 digits');
    const bits = new Array<boolean>(129).fill(false);
    let p = 4;
    const readBitmap = (offset: number) => {
      const hex = data.slice(p, p + 16);
      if (!/^[0-9A-Fa-f]{16}$/.test(hex)) throw new IsoFormatError('bitmap is not hexadecimal');
      for (let nib = 0; nib < 16; nib++) {
        const v = parseInt(hex[nib], 16);
        for (let k = 0; k < 4; k++) bits[offset + nib * 4 + k + 1] = (v & (8 >> k)) !== 0;
      }
      p += 16;
    };
    readBitmap(0);
    if (bits[1]) readBitmap(64);

    for (let n = 2; n <= 128; n++) {
      if (!bits[n]) continue;
      const spec = fieldSpecs[String(n)];
      if (!spec) throw new IsoFormatError(`field ${n} is not supported`);
      let len = spec.length;
      if (spec.prefix) {
        const width = spec.prefix === 'LL' ? 2 : 3;
        const lenText = data.slice(p, p + width);
        if (lenText.length !== width || !isDigits(lenText))
          throw new IsoFormatError(`field ${n}: bad length prefix`);
        len = Number(lenText);
        if (len > spec.length) throw new IsoFormatError(`field ${n}: length ${len} exceeds max ${spec.length}`);
        p += width;
      }
      if (p + len > data.length) throw new IsoFormatError(`message truncated in field ${n}`);
      const value = data.slice(p, p + len);
      p += len;
      if (spec.type === 'n' && len > 0 && !isDigits(value)) throw new IsoFormatError(`field ${n} must be numeric`);
      msg.fields.set(n, value);
    }
    if (p < data.length) throw new IsoFormatError(`${data.length - p} unexpected bytes after last field`);
    return msg;
  }

  /** Plain object for logs and the UI. Sensitive fields masked unless asked. */
  toObject(masked = true): { mti: string; fields: Record<string, string> } {
    const fields: Record<string, string> = {};
    for (const [n, v] of [...this.fields.entries()].sort((a, b) => a[0] - b[0])) {
      fields[String(n)] = masked ? maskedValue(n, v) : v;
    }
    return { mti: this.mti, fields };
  }
}

/** Field 48 convention: KEY=VALUE;KEY=VALUE */
/**
 * Field 48 KEY=VALUE;KEY=VALUE. A ';' inside a value would start a new pair,
 * so a note typed by a customer could smuggle in a key (";CIF=..."):
 * values never keep one, it becomes ','.
 */
export function kv(pairs: Record<string, string | number | undefined>): string {
  return Object.entries(pairs)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${String(v).replace(/;/g, ',')}`)
    .join(';');
}

export function parseKv(data: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of data.split(';')) {
    const i = item.indexOf('=');
    if (i > 0) out[item.slice(0, i).trim().toUpperCase()] = item.slice(i + 1).trim();
  }
  return out;
}

export function describeResponse(rc: string): string {
  return codes.responseCodes[rc]?.text ?? 'Unknown response code';
}

/** Field 54: 20-char entries: acct type(2) amount type(2) currency(3) C/D(1) amount(12). */
export function parseBalances(f54: string): { type: string; minor: number }[] {
  const out: { type: string; minor: number }[] = [];
  for (let i = 0; i + 20 <= f54.length; i += 20) {
    const entry = f54.slice(i, i + 20);
    const sign = entry[7] === 'D' ? -1 : 1;
    out.push({ type: entry.slice(2, 4) === '01' ? 'ledger' : 'available', minor: sign * Number(entry.slice(8)) });
  }
  return out;
}
