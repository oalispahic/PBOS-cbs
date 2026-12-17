// Small helpers every ISO 8583 sender needs.

/** Field 7: transmission date & time, MMDDhhmmss, UTC (as networks use GMT). */
export function transmissionDateTime(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds());
}

/** Field 12 (hhmmss) and 13 (MMDD), local time of the terminal. */
export function localTime(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}
export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + p(d.getDate());
}

/**
 * System trace audit number: 000001..999999, then wraps. Each sender keeps
 * its own counter. It starts at a random point, so a restarted sender, or a
 * second process sending as the same terminal ID (the back-office and a test
 * run both use TELLER01), does not reuse numbers the other just sent: the
 * RRN is built from the STAN, and a reused RRN is a duplicate (94).
 * (Clock seeding failed exactly that way: two processes started a second
 * apart walked onto each other's numbers.)
 */
export class StanCounter {
  private value: number;
  constructor(seed = Math.floor(Math.random() * 999999)) {
    this.value = seed;
  }
  next(): string {
    this.value = (this.value % 999999) + 1;
    return String(this.value).padStart(6, '0');
  }
}

/**
 * Retrieval reference number (field 37), 12 chars: YYMMDD + STAN.
 * Together with the terminal ID it identifies a transaction forever
 * (POS003-261216-000042 in the architecture notes).
 */
export function makeRrn(stan: string, d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return p(d.getFullYear() % 100) + p(d.getMonth() + 1) + p(d.getDate()) + stan.padStart(6, '0');
}

/** "12.50" -> 1250. Rejects anything that is not a plain positive amount. */
export function toMinor(amount: string | number): number {
  const s = String(amount).trim().replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error(`invalid amount "${amount}"`);
  const [whole, frac = ''] = s.split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

export function formatMinor(minor: number | string | bigint): string {
  const n = BigInt(minor);
  const sign = n < 0n ? '-' : '';
  const abs = n < 0n ? -n : n;
  return `${sign}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}
