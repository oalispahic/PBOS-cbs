// Customer authentication, the way bank apps do it:
//
//   activation   staff give the customer a one-time code (24 h, single use);
//                the customer enters CIF + code on a device and chooses a PIN.
//                The device gets a random secret in an HttpOnly cookie.
//   login        PIN + that device's secret. A PIN typed on any other device
//                is worthless; 5 wrong PINs lock the device.
//   session      opaque random token in an HttpOnly, SameSite=Strict cookie,
//                kept server-side (revocable at once): 5 minutes idle, 30
//                minutes absolute, as PSD2 asks of banks in the EU.
//   device       binding lasts 90 days from the last login (rolling).

import type { Request, Response, NextFunction } from 'express';
import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { q, asCustomer, config } from './core.ts';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;

export const PIN_LENGTH = 4;
export const IDLE_SECONDS = 5 * 60;
export const ABSOLUTE_SECONDS = 30 * 60;
export const DEVICE_DAYS = 90;
export const CODE_HOURS = 24;
export const MAX_PIN_FAILS = 5;
const DEVICE_COOKIE = 'pbos_dev';
const SESSION_COOKIE = 'pbos_sid';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const token = (bytes = 32) => randomBytes(bytes).toString('base64url');

async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(pin, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`;
}
async function checkPin(pin: string, stored: string): Promise<boolean> {
  const [, salt, hash] = stored.split('$');
  const h = await scrypt(pin, Buffer.from(salt, 'base64'), 32, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(hash, 'base64');
  return want.length === h.length && timingSafeEqual(want, h);
}

// Activation codes: 8 characters without look-alikes (no 0/O, 1/I/L).
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function newActivationCode(): string {
  const b = randomBytes(8);
  const c = [...b].map((x) => ALPHABET[x % ALPHABET.length]).join('');
  return `${c.slice(0, 4)}-${c.slice(4)}`;
}
export const normaliseCode = (c: string) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function setCookie(res: Response, name: string, value: string, maxAgeSeconds: number) {
  res.append('Set-Cookie', `${name}=${encodeURIComponent(value)}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${config.cookieSecure ? '; Secure' : ''}`);
}
export function clearCookie(res: Response, name: string) {
  res.append('Set-Cookie', `${name}=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0${config.cookieSecure ? '; Secure' : ''}`);
}

export type Device = { device_id: string; cif: string; name: string; status: string; failed_attempts: number; expires_at: Date; pin_hash: string };

/** The device this browser is bound to, if its cookie is genuine. */
export async function deviceOf(req: Request): Promise<Device | null> {
  const raw = cookies(req)[DEVICE_COOKIE];
  if (!raw || !raw.includes('.')) return null;
  const [id, secret] = raw.split('.');
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const [d] = await q<Device & { secret_hash: string }>(`SELECT * FROM ibank.devices WHERE device_id = $1`, [id]);
  if (!d) return null;
  const a = Buffer.from(sha256(secret));
  const b = Buffer.from(d.secret_hash);
  return a.length === b.length && timingSafeEqual(a, b) ? d : null;
}

async function startSession(req: Request, res: Response, d: { device_id: string; cif: string }) {
  const t = token();
  await q(`INSERT INTO ibank.sessions (token_hash, device_id, cif, expires_at, ip)
           VALUES ($1, $2, $3, now() + make_interval(secs => $4), $5)`,
  [sha256(t), d.device_id, d.cif, ABSOLUTE_SECONDS, clientIp(req)]);
  setCookie(res, SESSION_COOKIE, t, ABSOLUTE_SECONDS);
}

/** Enrol this device: CIF + one-time code + a new PIN. */
export async function activate(req: Request, res: Response) {
  const cif = String(req.body?.cif ?? '').replace(/\D/g, '').padStart(8, '0');
  const code = normaliseCode(req.body?.code);
  const pin = String(req.body?.pin ?? '');
  const name = String(req.body?.deviceName ?? 'Device').slice(0, 80);
  if (!/^\d{8}$/.test(cif) || code.length !== 8) return res.status(400).json({ error: 'Enter your customer number and the 8-character code from the bank.' });
  if (!new RegExp(`^\\d{${PIN_LENGTH}}$`).test(pin)) return res.status(400).json({ error: `Your PIN must be ${PIN_LENGTH} digits.` });
  if (/^(\d)\1+$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin)) return res.status(400).json({ error: 'That PIN is too easy to guess. Avoid repeated or consecutive digits.' });
  const [row] = await q(`SELECT code_hash FROM ibank.activation_codes
                          WHERE code_hash = $1 AND cif = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()`, [sha256(code), cif]);
  if (!row) return res.status(400).json({ error: 'That code is not valid for this customer number, or it has expired. Ask the bank for a new one.' });
  const customer = await asCustomer(cif, async (sql) => (await sql(`SELECT first_name, last_name, status FROM v_ibank_customer`))[0]);
  if (!customer || customer.status !== 'ACTIVE') return res.status(403).json({ error: 'This customer cannot use the app. Please contact the bank.' });

  const deviceId = randomUUID();
  const secret = token();
  await q(`UPDATE ibank.activation_codes SET used_at = now() WHERE code_hash = $1`, [row.code_hash]);
  await q(`INSERT INTO ibank.devices (device_id, cif, name, secret_hash, pin_hash, expires_at)
           VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6))`,
  [deviceId, cif, name, sha256(secret), await hashPin(pin), DEVICE_DAYS]);
  setCookie(res, DEVICE_COOKIE, `${deviceId}.${secret}`, DEVICE_DAYS * 86400);
  await startSession(req, res, { device_id: deviceId, cif });
  res.json({ ok: true });
}

/** PIN login on an enrolled device. */
export async function login(req: Request, res: Response) {
  const d = await deviceOf(req);
  if (!d) return res.status(401).json({ error: 'This device is not set up. Activate it with a code from the bank.', code: 'NO_DEVICE' });
  if (d.status !== 'ACTIVE') return res.status(403).json({ error: d.status === 'LOCKED' ? 'Too many wrong PINs: this device is locked. Ask the bank for a new activation code.' : 'This device was signed out by the bank. Activate it again.', code: d.status });
  if (new Date(d.expires_at) < new Date()) return res.status(403).json({ error: 'It has been 90 days: please activate this device again.', code: 'EXPIRED' });
  const pin = String(req.body?.pin ?? '');
  if (!(await checkPin(pin, d.pin_hash))) {
    const fails = d.failed_attempts + 1;
    await q(`UPDATE ibank.devices SET failed_attempts = $1::int, status = CASE WHEN $1::int >= $2::int THEN 'LOCKED' ELSE status END WHERE device_id = $3`, [fails, MAX_PIN_FAILS, d.device_id]);
    const left = Math.max(0, MAX_PIN_FAILS - fails);
    return res.status(401).json({ error: left ? `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong PINs: this device is now locked.', attemptsLeft: left, code: left ? 'WRONG_PIN' : 'LOCKED' });
  }
  await q(`UPDATE ibank.devices SET failed_attempts = 0, last_login_at = now(), expires_at = now() + make_interval(days => $1) WHERE device_id = $2`, [DEVICE_DAYS, d.device_id]);
  const raw = cookies(req)[DEVICE_COOKIE];
  setCookie(res, DEVICE_COOKIE, raw, DEVICE_DAYS * 86400);
  await startSession(req, res, d);
  res.json({ ok: true });
}

export async function logout(req: Request, res: Response) {
  const t = cookies(req)[SESSION_COOKIE];
  if (t) await q(`UPDATE ibank.sessions SET ended_at = now() WHERE token_hash = $1 AND ended_at IS NULL`, [sha256(t)]);
  clearCookie(res, SESSION_COOKIE);
  res.json({ ok: true });
}

/** "Not you?": forget this device here and on the server. */
export async function forgetDevice(req: Request, res: Response) {
  const d = await deviceOf(req);
  if (d) {
    await q(`UPDATE ibank.devices SET status = 'REVOKED' WHERE device_id = $1`, [d.device_id]);
    await q(`UPDATE ibank.sessions SET ended_at = now() WHERE device_id = $1 AND ended_at IS NULL`, [d.device_id]);
  }
  clearCookie(res, SESSION_COOKIE);
  clearCookie(res, DEVICE_COOKIE);
  res.json({ ok: true });
}

export type Authed = Request & { cif: string; deviceId: string; sessionExpires: Date };

/** Every customer API call: a live session on a live device. */
export async function requireSession(req: Request, res: Response, next: NextFunction) {
  const t = cookies(req)[SESSION_COOKIE];
  const fail = () => { clearCookie(res, SESSION_COOKIE); res.status(401).json({ error: 'Your session ended. Enter your PIN to continue.', code: 'SESSION' }); };
  if (!t) return fail();
  const [s] = await q(`
    UPDATE ibank.sessions s SET last_seen_at = now()
      FROM ibank.devices d
     WHERE s.token_hash = $1 AND d.device_id = s.device_id AND d.status = 'ACTIVE'
       AND s.ended_at IS NULL AND s.expires_at > now() AND s.last_seen_at > now() - make_interval(secs => $2)
    RETURNING s.cif, s.device_id, s.expires_at`, [sha256(t), IDLE_SECONDS]);
  if (!s) return fail();
  Object.assign(req, { cif: s.cif, deviceId: s.device_id, sessionExpires: s.expires_at });
  next();
}

export const clientIp = (req: Request) => String(req.get('cf-connecting-ip') ?? req.ip ?? '').slice(0, 64);

/**
 * Strong customer authentication for one action: the PIN again, on this
 * device, in the same request that carries what is being approved (amount
 * and payee). The approval cannot be reused for anything else, which is
 * what PSD2 calls dynamic linking. Wrong PINs count towards the same lock
 * as the login: 5 and the device is locked and signed out.
 * Returns null when the PIN is right, otherwise the answer to send.
 */
export async function confirmPin(deviceId: string, pin: string): Promise<null | { status: number; body: Record<string, unknown> }> {
  const [d] = await q<Device>(`SELECT * FROM ibank.devices WHERE device_id = $1`, [deviceId]);
  if (!d || d.status !== 'ACTIVE') return { status: 401, body: { error: 'Your session ended. Enter your PIN to continue.', code: 'SESSION' } };
  if (new RegExp(`^\\d{${PIN_LENGTH}}$`).test(pin) && (await checkPin(pin, d.pin_hash))) {
    if (d.failed_attempts) await q(`UPDATE ibank.devices SET failed_attempts = 0 WHERE device_id = $1`, [deviceId]);
    return null;
  }
  const fails = d.failed_attempts + 1;
  await q(`UPDATE ibank.devices SET failed_attempts = $1::int, status = CASE WHEN $1::int >= $2::int THEN 'LOCKED' ELSE status END WHERE device_id = $3`, [fails, MAX_PIN_FAILS, deviceId]);
  const left = Math.max(0, MAX_PIN_FAILS - fails);
  if (!left) {
    await q(`UPDATE ibank.sessions SET ended_at = now() WHERE device_id = $1 AND ended_at IS NULL`, [deviceId]);
    return { status: 403, body: { error: 'Too many wrong PINs: this device is now locked. Ask the bank for a new activation code.', code: 'LOCKED' } };
  }
  return { status: 403, body: { error: `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.`, code: 'WRONG_PIN', attemptsLeft: left } };
}

/**
 * Very small in-memory rate limit for the endpoints people could guess at.
 * name groups requests (e.g. every payee lookup) so a changing path cannot
 * dodge the limit; it defaults to the path.
 */
const hits = new Map<string, number[]>();
export function rateLimit(max: number, windowMs: number, name?: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    // Behind Cloudflare the real client is CF-Connecting-IP (set by Cloudflare,
    // not forgeable through it); X-Forwarded-For can carry whatever the client sent.
    const key = `${name ?? req.path}|${clientIp(req)}`;
    const now = Date.now();
    const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    list.push(now);
    hits.set(key, list);
    if (list.length > max) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
    next();
  };
}
