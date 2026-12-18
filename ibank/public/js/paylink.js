// PBOS pay links: the one format behind QR codes, shared links and NFC stickers.
//
//   https://pbos.example/pay/@omar
//   https://pbos.example/pay/@omar?amount=12.50&note=Pizza
//
// A link only fills in the Send screen. It never pays anything by itself: the
// bank still confirms the name behind the tag, the payer can change the amount,
// and the PIN approves the payment. That is also the defence against a fake
// QR code or sticker pasted over a real one ("quishing"): the app accepts
// links for its own address only, so a look-alike site can't hand it a payee,
// and the PIN is only ever typed inside the app.
//
// Plain browser JavaScript (an ES module), also imported by the Node tests.

export const TAG_RE = /^[a-z0-9](?:[a-z0-9]|[._](?![._])){1,18}[a-z0-9]$/;
export const NOTE_MAX = 100;
const AMOUNT_RE = /^\d{1,7}(\.\d{1,2})?$/;

/** "@Omar " -> "omar" */
export const normTag = (s) => String(s ?? '').trim().toLowerCase().replace(/^@/, '').trim();

/** "12.5" -> 1250 minor units; anything else (0, negative, 3 decimals, text) -> 0 */
export function amountToMinor(s) {
  const v = String(s ?? '').trim().replace(',', '.');
  if (!AMOUNT_RE.test(v)) return 0;
  return Math.round(Number(v) * 100);
}

/** 1250 -> "12.50" */
export const minorToAmount = (m) => (Number(m) / 100).toFixed(2);

/** Control characters out, spaces squeezed, at most NOTE_MAX characters. */
export function cleanNote(s) {
  // eslint-disable-next-line no-control-regex
  return String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
}

/**
 * Build a pay link. origin is the app's own address (location.origin).
 * Throws on a bad tag; a missing or zero amount just leaves it out.
 */
export function buildPayLink(origin, { tag, amountMinor, note } = {}) {
  const t = normTag(tag);
  if (!TAG_RE.test(t)) throw new Error('Not a PBOS tag');
  const u = new URL(`/pay/@${t}`, origin);
  if (Number.isInteger(amountMinor) && amountMinor > 0) u.searchParams.set('amount', minorToAmount(amountMinor));
  const n = cleanNote(note);
  if (n) u.searchParams.set('note', n);
  return u.href; // ASCII only: URL percent-encodes the rest, which keeps the QR code small and readable
}

/**
 * Read a pay link (from a QR code, a sticker or the address bar).
 * Returns { tag, amountMinor, note } or null when it isn't a PBOS pay link
 * for this origin. An amount that doesn't parse is dropped, not guessed.
 */
export function parsePayLink(text, origin) {
  let u;
  try { u = new URL(String(text ?? '').trim(), origin); } catch { return null; }
  if (u.origin !== new URL(origin).origin) return null;
  const m = /^\/pay\/@?([^/]+)\/?$/.exec(u.pathname);
  if (!m) return null;
  let tag;
  try { tag = normTag(decodeURIComponent(m[1])); } catch { return null; }
  if (!TAG_RE.test(tag)) return null;
  const amountMinor = amountToMinor(u.searchParams.get('amount'));
  return { tag, amountMinor: amountMinor || 0, note: cleanNote(u.searchParams.get('note')) };
}
