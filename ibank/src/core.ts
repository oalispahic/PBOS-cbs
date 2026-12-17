// The channel's connections: the CBS over ISO 8583 (as terminal IBANK001,
// class CUSTOMER) and PostgreSQL as role pbos_ibank, which can only read
// the customer views and write the channel's own schema.

import pg from 'pg';
import { IsoLink, sender } from '@pbos/iso8583';

const env = (k: string, d: string) => process.env[k] ?? d;

export const config = {
  port: Number(env('IBANK_PORT', '8100')),
  host: env('IBANK_HOST', '0.0.0.0'),
  internalPort: Number(env('IBANK_INTERNAL_PORT', '8101')),
  internalHost: env('IBANK_INTERNAL_HOST', '0.0.0.0'),
  internalToken: env('IBANK_INTERNAL_TOKEN', ''),
  cookieSecure: env('IBANK_COOKIE_SECURE', '1') !== '0',
  cbsHost: env('CBS_HOST', '127.0.0.1'),
  cbsPort: Number(env('CBS_PORT', '7000')),
  terminalId: env('IBANK_TERMINAL', 'IBANK001'),
};

export const db = new pg.Pool({
  host: env('IBANK_DB_HOST', '127.0.0.1'),
  port: Number(env('IBANK_DB_PORT', '5432')),
  database: env('IBANK_DB_NAME', 'pbos'),
  user: env('IBANK_DB_USER', 'pbos_ibank'),
  password: env('IBANK_DB_PASSWORD', ''),
  application_name: 'pbos-ibank',
  max: 8,
});
pg.types.setTypeParser(20, (v) => Number(v));

export async function q<T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await db.query(sql, params)).rows as T[];
}

/**
 * Runs fn in a read-only transaction that can only see one customer: the
 * customer views filter on the transaction-local setting ibank.cif.
 */
export async function asCustomer<T>(cif: string, fn: (query: <R = Record<string, any>>(sql: string, params?: unknown[]) => Promise<R[]>) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN READ ONLY');
    await c.query(`SELECT set_config('ibank.cif', $1, true)`, [cif]);
    const out = await fn(async (sql, params = []) => (await c.query(sql, params)).rows);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

export const cbsLink = new IsoLink({ name: 'cbs', host: config.cbsHost, port: config.cbsPort, timeoutMs: 8000 });
export const channel = sender(config.terminalId, '3');
