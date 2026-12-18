// Read-only views of the bank, straight from PostgreSQL (role pbos_backoffice).

import { Router } from 'express';
import { q } from '../core.ts';
import { fieldSpecs, codes, maskPan } from '@pbos/iso8583';

export const bank = Router();

bank.get('/spec', (_req, res) => {
  res.json({ fields: fieldSpecs, codes });
});

bank.get('/overview', async (_req, res) => {
  const [info] = await q(`
    SELECT b.bank_code, b.name, b.country, b.base_currency,
           (SELECT value FROM bank_parameters WHERE name = 'BUSINESS_DATE') AS business_date,
           (SELECT value FROM bank_parameters WHERE name = 'BANK_STATUS') AS bank_status,
           (SELECT value FROM bank_parameters WHERE name = 'AUTHORIZATION') AS authorization,
           (SELECT value FROM bank_parameters WHERE name = 'AUTHORIZATION_REASON') AS authorization_reason,
           (SELECT count(*) FROM branches) AS branches,
           (SELECT count(*) FROM customers) AS customers,
           (SELECT count(*) FROM accounts WHERE account_class = 'CUSTOMER') AS customer_accounts,
           (SELECT count(*) FROM cards WHERE status = 'ACTIVE') AS active_cards,
           (SELECT count(*) FROM cards) AS cards,
           (SELECT count(*) FROM terminals WHERE terminal_class = 'POS') AS pos_terminals,
           (SELECT COALESCE(SUM(balance), 0) FROM v_account_overview WHERE account_class = 'CUSTOMER') AS customer_deposits,
           (SELECT count(*) FROM transactions WHERE received_at > now() - interval '24 hours') AS tx_24h,
           (SELECT count(*) FROM transactions WHERE received_at > now() - interval '24 hours' AND status = 'REJECTED') AS rejected_24h,
           (SELECT count(*) FROM v_reconciliation WHERE difference <> 0) AS recon_breaks,
           (SELECT COALESCE(SUM(amount), 0) FROM ledger_entries) AS ledger_total,
           (SELECT count(*) FROM ledger_entries) AS ledger_entries
      FROM bank b LIMIT 1`);
  const trialBalance = await q(`SELECT nature, account_class, accounts, total FROM v_trial_balance ORDER BY nature, account_class`);
  const glAccounts = await q(`SELECT account_number, gl_code, gl_nature, title, balance FROM v_account_overview WHERE account_class = 'GL' ORDER BY gl_code`);
  res.json({ info, trialBalance, glAccounts });
});

bank.get('/hierarchy', async (_req, res) => {
  const [bankRow] = await q(`SELECT bank_code, name, country, base_currency FROM bank LIMIT 1`);
  const branches = await q(`SELECT branch_code, name, status FROM branches ORDER BY branch_code`);
  const customers = await q(`SELECT c.customer_id, c.cif, c.first_name, c.last_name, c.status, c.branch_code, pa.alias AS tag
                               FROM customers c LEFT JOIN payment_aliases pa ON pa.customer_id = c.customer_id AND pa.status = 'ACTIVE'
                              ORDER BY c.cif`);
  const accounts = await q(`SELECT account_id, account_number, account_class, customer_id, branch_code, gl_code, gl_nature, title, status, balance FROM v_account_overview ORDER BY account_number`);
  const cards = await q<{ card_id: number; pan: string; uid: string | null; account_id: number; cardholder_name: string; expiry: string; status: string }>(
    `SELECT card_id, pan, uid, account_id, cardholder_name, expiry, status FROM cards ORDER BY card_id`);
  const merchants = await q(`SELECT m.merchant_id, m.name, a.account_number AS settlement_account FROM merchants m JOIN accounts a ON a.account_id = m.settlement_account_id ORDER BY m.merchant_id`);
  const terminals = await q(`SELECT terminal_id, terminal_class, merchant_id, branch_code, description, status, offline_limit, signed_on, last_seen_at FROM terminals ORDER BY terminal_class, terminal_id`);

  const maskedCards = cards.map(({ pan, ...c }) => ({ ...c, pan: maskPan(pan) }));
  res.json({
    bank: bankRow,
    branches: branches.map((b) => ({
      ...b,
      customers: customers
        .filter((c) => c.branch_code === b.branch_code)
        .map((c) => ({
          ...c,
          accounts: accounts
            .filter((a) => a.customer_id === c.customer_id)
            .map((a) => ({ ...a, cards: maskedCards.filter((k) => k.account_id === a.account_id) })),
        })),
      glAccounts: accounts.filter((a) => a.account_class === 'GL' && a.branch_code === b.branch_code),
      channels: terminals.filter((t) => t.terminal_class !== 'POS' && t.branch_code === b.branch_code),
    })),
    merchants: merchants.map((m) => ({ ...m, terminals: terminals.filter((t) => t.merchant_id === m.merchant_id) })),
  });
});

bank.get('/customers', async (_req, res) => {
  res.json(await q(`
    SELECT c.cif, c.first_name, c.last_name, c.status, c.branch_code,
           (SELECT pa.alias FROM payment_aliases pa WHERE pa.customer_id = c.customer_id AND pa.status = 'ACTIVE') AS tag,
           COALESCE(json_agg(json_build_object('account_number', a.account_number, 'balance', a.balance)
                    ORDER BY a.account_number) FILTER (WHERE a.account_number IS NOT NULL), '[]') AS accounts
      FROM customers c LEFT JOIN v_account_overview a ON a.customer_id = c.customer_id
     GROUP BY c.customer_id ORDER BY c.cif`));
});

bank.get('/accounts', async (_req, res) => {
  res.json(await q(`SELECT account_number, account_class, title, status, balance, cif, first_name, last_name, gl_nature FROM v_account_overview ORDER BY account_class DESC, account_number`));
});

bank.get('/accounts/:number', async (req, res) => {
  const [account] = await q(`SELECT * FROM v_account_overview WHERE account_number = $1`, [req.params.number]);
  if (!account) return res.status(404).json({ error: 'no such account' });
  const entries = await q(`
    SELECT l.entry_id, l.transaction_id, l.amount, l.balance_after, l.business_date::text AS business_date, l.created_at,
           t.tx_type, t.status, t.narrative, t.terminal_id, t.rrn, t.auth_code
      FROM ledger_entries l JOIN transactions t ON t.transaction_id = l.transaction_id
     WHERE l.account_id = $1 ORDER BY l.entry_id DESC LIMIT 300`, [account.account_id]);
  const cards = await q<{ pan: string }>(`SELECT card_id, pan, uid, cardholder_name, expiry, status, status_reason FROM cards WHERE account_id = $1`, [account.account_id]);
  const [recon] = await q(`SELECT cached_balance, ledger_balance, difference FROM v_reconciliation WHERE account_id = $1`, [account.account_id]);
  res.json({ account, entries, cards: cards.map((c) => ({ ...c, pan: maskPan(c.pan) })), recon });
});

bank.get('/transactions', async (req, res) => {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); };
  if (req.query.status) add('t.status = ?', req.query.status);
  if (req.query.type) add('t.tx_type = ?', req.query.type);
  if (req.query.terminal) add('t.terminal_id = ?', String(req.query.terminal).toUpperCase());
  if (req.query.account) add('(da.account_number = ? OR ca.account_number = ?)', req.query.account);
  const limit = Math.min(Number(req.query.limit ?? 100), 500);
  const rows = await q<{ pan: string | null }>(`
    SELECT t.transaction_id, t.mti, t.processing_code, t.tx_type, t.status, t.response_code, t.auth_code, t.amount,
           t.offline, t.terminal_id, t.stan, t.rrn, t.business_date::text AS business_date, t.narrative, t.received_at,
           t.original_transaction_id, t.reversed_by_id, da.account_number AS debit_account, ca.account_number AS credit_account,
           k.pan
      FROM transactions t
      LEFT JOIN accounts da ON da.account_id = t.debit_account_id
      LEFT JOIN accounts ca ON ca.account_id = t.credit_account_id
      LEFT JOIN cards k ON k.card_id = t.card_id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY t.transaction_id DESC LIMIT ${limit}`, params);
  res.json(rows.map((r) => ({ ...r, pan: r.pan ? maskPan(r.pan) : null })));
});

bank.get('/transactions/:id', async (req, res) => {
  const id = Number(req.params.id);
  const [tx] = await q<{ pan: string | null; terminal_id: string; stan: string; rrn: string }>(`
    SELECT t.*, t.business_date::text AS business_date, da.account_number AS debit_account, ca.account_number AS credit_account, k.pan
      FROM transactions t
      LEFT JOIN accounts da ON da.account_id = t.debit_account_id
      LEFT JOIN accounts ca ON ca.account_id = t.credit_account_id
      LEFT JOIN cards k ON k.card_id = t.card_id
     WHERE t.transaction_id = $1`, [id]);
  if (!tx) return res.status(404).json({ error: 'no such transaction' });
  const legs = await q(`
    SELECT l.entry_id, a.account_number, a.title, a.account_class, l.amount, l.balance_after
      FROM ledger_entries l JOIN accounts a ON a.account_id = l.account_id
     WHERE l.transaction_id = $1 ORDER BY l.entry_id`, [id]);
  const messages = await q(`
    SELECT message_id, logged_at, direction, peer, mti, response_code, fields, processing_trace, elapsed_us
      FROM message_log
     WHERE transaction_id = $1
        OR (direction = 'IN' AND terminal_id = $2 AND stan = $3 AND rrn = $4)
     ORDER BY message_id`, [id, tx.terminal_id, tx.stan, tx.rrn]);
  res.json({ tx: { ...tx, pan: tx.pan ? maskPan(tx.pan) : null }, legs, messages });
});

bank.get('/messages', async (req, res) => {
  const limit = Math.min(Number(req.query.limit ?? 100), 500);
  const params: unknown[] = [];
  const where: string[] = [];
  if (req.query.after) { params.push(Number(req.query.after)); where.push(`message_id > $${params.length}`); }
  if (req.query.terminal) { params.push(String(req.query.terminal).toUpperCase()); where.push(`terminal_id = $${params.length}`); }
  if (req.query.errors === '1') where.push(`(direction = 'OUT' AND response_code NOT IN ('00') OR response_code IS NULL AND direction = 'IN' AND fields IS NULL)`);
  res.json(await q(`
    SELECT message_id, logged_at, direction, peer, mti, processing_code, stan, rrn, terminal_id, acquirer_id,
           response_code, fields, processing_trace, elapsed_us, transaction_id
      FROM message_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY message_id DESC LIMIT ${limit}`, params));
});

// Bank parameters, operators and the audit log (installation and administration).
bank.get('/parameters', async (_req, res) => {
  res.json(await q(`SELECT name, value, updated_at FROM bank_parameters ORDER BY name`));
});

bank.get('/operators', async (_req, res) => {
  res.json(await q(`
    SELECT o.operator_id, o.name, o.role, o.status, o.failed_attempts, o.created_at, o.last_signon_at,
           (SELECT count(*) FROM operator_sessions s WHERE s.operator_id = o.operator_id AND s.ended_at IS NULL
               AND s.last_used_at > now() - interval '60 minutes') AS sessions
      FROM operators o ORDER BY o.operator_id`));
});

bank.get('/audit', async (req, res) => {
  const limit = Math.min(Number(req.query.limit ?? 50) || 50, 500);
  res.json(await q(`
    SELECT audit_id, logged_at, business_date, operator_id, terminal_id, mti, processing_code, action, detail, response_code
      FROM audit_log ORDER BY audit_id DESC LIMIT $1`, [limit]));
});

// Who has the PBOS app (customer channel): devices and activation codes.
bank.get('/ibank/:cif', async (req, res) => {
  const cif = String(req.params.cif).replace(/\D/g, '').padStart(8, '0');
  const devices = await q(`SELECT device_id, name, status, failed_attempts, enrolled_at, last_login_at, expires_at
                             FROM ibank.devices WHERE cif = $1 ORDER BY enrolled_at DESC`, [cif]).catch(() => []);
  const codes = await q(`SELECT issued_by, issued_at, expires_at, used_at, revoked_at FROM ibank.activation_codes
                          WHERE cif = $1 ORDER BY issued_at DESC LIMIT 5`, [cif]).catch(() => []);
  res.json({ devices, codes });
});
