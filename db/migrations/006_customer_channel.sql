-- 006_customer_channel.sql
-- The customer channel: the PBOS app (ibank service) for the bank's
-- customers, as opposed to staff.
--
--   * Terminal class CUSTOMER and the app's own terminal IBANK001. Every
--     message from it must name the customer (field 48 CIF=), and the core
--     refuses anything on an account or card the customer does not own.
--   * Schema ibank: the channel's own data (activation codes, enrolled
--     devices, sessions). Not financial data, so not the core's: the
--     channel writes it with its own role, pbos_ibank.
--   * Customer views in schema cbs that only ever return the rows of the
--     customer named in the transaction-local setting ibank.cif. The
--     channel sets it per request; a bug that forgets the WHERE clause
--     still cannot show anyone else's money.

SET search_path = cbs;

ALTER TABLE terminals DROP CONSTRAINT terminals_terminal_class_check;
ALTER TABLE terminals ADD CONSTRAINT terminals_terminal_class_check
  CHECK (terminal_class IN ('POS', 'TELLER', 'ONLINE', 'BACKOFFICE', 'CONSOLE', 'CUSTOMER'));

CREATE OR REPLACE FUNCTION seed_branch_static(p_branch char(3)) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO accounts (account_number, account_class, branch_code, gl_code, gl_nature, title, allow_negative)
  VALUES ('GL10001' || p_branch, 'GL', p_branch, '10001', 'ASSET',  'CASH IN VAULT',   true),
         ('GL30001' || p_branch, 'GL', p_branch, '30001', 'EQUITY', 'OPENING CAPITAL', true),
         ('GL46001' || p_branch, 'GL', p_branch, '46001', 'INCOME', 'FEE INCOME',      true);
  INSERT INTO account_balances (account_id, posted_balance)
  SELECT account_id, 0 FROM accounts WHERE account_class = 'GL' AND branch_code = p_branch;
  INSERT INTO terminals (terminal_id, terminal_class, branch_code, description) VALUES
    ('TELLER01', 'TELLER',     p_branch, 'Head office teller counter'),
    ('BACKOFF1', 'BACKOFFICE', p_branch, 'Back-office operations'),
    ('WEB00001', 'ONLINE',     p_branch, 'Online banking channel'),
    ('CONSOLE1', 'CONSOLE',    p_branch, 'Operator console (marex)'),
    ('IBANK001', 'CUSTOMER',   p_branch, 'Customer app (ibank)');
END $$;

INSERT INTO terminals (terminal_id, terminal_class, branch_code, description)
SELECT 'IBANK001', 'CUSTOMER', (SELECT min(branch_code) FROM branches), 'Customer app (ibank)'
 WHERE NOT EXISTS (SELECT 1 FROM terminals WHERE terminal_id = 'IBANK001');

-- ---------------------------------------------------------------------------
-- The channel's own data
-- ---------------------------------------------------------------------------
CREATE SCHEMA ibank;

-- One-time codes staff hand to a customer to enrol a device. Only the
-- SHA-256 of the code is kept; the code itself is shown to staff once.
CREATE TABLE ibank.activation_codes (
  code_hash   char(64)    PRIMARY KEY,
  cif         char(8)     NOT NULL,
  issued_by   varchar(40) NOT NULL,
  issued_at   timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  revoked_at  timestamptz
);
CREATE INDEX activation_codes_cif_idx ON ibank.activation_codes (cif);

-- A phone or browser bound to a customer. The device secret lives in an
-- HttpOnly cookie on the device; the PIN only works together with it.
CREATE TABLE ibank.devices (
  device_id        uuid        PRIMARY KEY,
  cif              char(8)     NOT NULL,
  name             varchar(80) NOT NULL,
  secret_hash      char(64)    NOT NULL,
  pin_hash         text        NOT NULL,
  status           varchar(10) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'LOCKED', 'REVOKED')),
  failed_attempts  integer     NOT NULL DEFAULT 0,
  enrolled_at      timestamptz NOT NULL DEFAULT now(),
  last_login_at    timestamptz,
  expires_at       timestamptz NOT NULL
);
CREATE INDEX devices_cif_idx ON ibank.devices (cif);

CREATE TABLE ibank.sessions (
  token_hash    char(64)    PRIMARY KEY,
  device_id     uuid        NOT NULL REFERENCES ibank.devices,
  cif           char(8)     NOT NULL,
  started_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  ended_at      timestamptz,
  ip            varchar(64)
);

-- ---------------------------------------------------------------------------
-- What a customer may see of the core: only their own rows
-- ---------------------------------------------------------------------------
CREATE VIEW v_ibank_bank AS
SELECT b.bank_code, b.name, b.base_currency,
       (SELECT value FROM bank_parameters WHERE name = 'BUSINESS_DATE') AS business_date,
       (SELECT value FROM bank_parameters WHERE name = 'BANK_STATUS') AS bank_status
  FROM bank b;

CREATE VIEW v_ibank_customer WITH (security_barrier) AS
SELECT c.cif, c.first_name, c.last_name, c.status, c.branch_code, c.created_at
  FROM customers c
 WHERE c.cif = current_setting('ibank.cif', true);

CREATE VIEW v_ibank_accounts WITH (security_barrier) AS
SELECT a.account_number, a.title, a.status, a.currency, a.opened_at, COALESCE(b.posted_balance, 0) AS balance
  FROM accounts a
  JOIN customers c ON c.customer_id = a.customer_id
  LEFT JOIN account_balances b ON b.account_id = a.account_id
 WHERE c.cif = current_setting('ibank.cif', true);

CREATE VIEW v_ibank_cards WITH (security_barrier) AS
SELECT k.card_id, k.pan, right(k.pan, 4) AS last4, k.uid, k.cardholder_name, k.expiry, k.status,
       k.status_reason, k.status_changed_at, k.issued_at, a.account_number
  FROM cards k
  JOIN accounts a ON a.account_id = k.account_id
  JOIN customers c ON c.customer_id = a.customer_id
 WHERE c.cif = current_setting('ibank.cif', true);

-- Every ledger leg on the customer's accounts, with who was on the other side.
CREATE VIEW v_ibank_activity WITH (security_barrier) AS
SELECT e.entry_id, e.transaction_id, a.account_number, e.amount, e.balance_after, e.created_at, e.business_date,
       t.tx_type, t.status, t.narrative, t.terminal_id, t.rrn, t.auth_code, t.offline, t.response_code, t.mti,
       m.name AS merchant_name, right(k.pan, 4) AS card_last4,
       (SELECT COALESCE(c2.first_name || ' ' || c2.last_name, a2.title)
          FROM ledger_entries e2
          JOIN accounts a2 ON a2.account_id = e2.account_id
          LEFT JOIN customers c2 ON c2.customer_id = a2.customer_id
         WHERE e2.transaction_id = e.transaction_id AND e2.entry_id <> e.entry_id
         ORDER BY e2.entry_id LIMIT 1) AS counterparty
  FROM ledger_entries e
  JOIN accounts a ON a.account_id = e.account_id
  JOIN customers c ON c.customer_id = a.customer_id
  JOIN transactions t ON t.transaction_id = e.transaction_id
  LEFT JOIN terminals tm ON tm.terminal_id = t.terminal_id
  LEFT JOIN merchants m ON m.merchant_id = tm.merchant_id
  LEFT JOIN cards k ON k.card_id = t.card_id
 WHERE c.cif = current_setting('ibank.cif', true);

-- Card payments the bank declined: they moved no money, so they have no
-- ledger legs, but the customer wants to see them ("why didn't it work?").
CREATE VIEW v_ibank_declined WITH (security_barrier) AS
SELECT t.transaction_id, t.received_at AS created_at, t.amount, t.tx_type, t.response_code, t.terminal_id, t.rrn,
       t.narrative, m.name AS merchant_name, right(k.pan, 4) AS card_last4, a.account_number
  FROM transactions t
  JOIN cards k ON k.card_id = t.card_id
  JOIN accounts a ON a.account_id = k.account_id
  JOIN customers c ON c.customer_id = a.customer_id
  LEFT JOIN terminals tm ON tm.terminal_id = t.terminal_id
  LEFT JOIN merchants m ON m.merchant_id = tm.merchant_id
 WHERE t.status = 'REJECTED' AND c.cif = current_setting('ibank.cif', true);

-- The scrap must also forget every device and session of the old bank.
CREATE OR REPLACE FUNCTION scrap_bank(p_confirm text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = cbs, pg_temp AS $$
DECLARE
  v_name text := (SELECT name FROM bank LIMIT 1);
BEGIN
  IF upper(trim(coalesce(p_confirm, ''))) IS DISTINCT FROM upper(v_name) THEN
    RAISE EXCEPTION 'confirmation does not match the bank name "%"', v_name USING ERRCODE = 'P0012';
  END IF;
  SET LOCAL lock_timeout = '10s';
  ALTER TABLE ledger_entries DISABLE TRIGGER ledger_entries_no_truncate;
  ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_truncate;
  TRUNCATE ledger_entries, transactions, account_balances, cards, terminals, merchants, accounts,
           customers, operator_sessions, operators, audit_log, message_log, bank_parameters,
           branches, bank, ibank.sessions, ibank.devices, ibank.activation_codes
    RESTART IDENTITY;
  ALTER TABLE ledger_entries ENABLE TRIGGER ledger_entries_no_truncate;
  ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_truncate;
  ALTER SEQUENCE cif_seq RESTART;
  ALTER SEQUENCE account_seq RESTART;
  ALTER SEQUENCE card_seq RESTART;
  PERFORM seed_default_bank();
  RETURN v_name;
END $$;
REVOKE ALL ON FUNCTION scrap_bank(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION scrap_bank(text) TO pbos_cbs;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
REVOKE ALL ON SCHEMA ibank FROM PUBLIC;
GRANT USAGE ON SCHEMA cbs, ibank TO pbos_ibank;
GRANT SELECT ON v_ibank_bank, v_ibank_customer, v_ibank_accounts, v_ibank_cards, v_ibank_activity, v_ibank_declined TO pbos_ibank;
GRANT SELECT, INSERT, UPDATE ON ibank.activation_codes, ibank.devices, ibank.sessions TO pbos_ibank;

-- Staff see who has the app, never the hashes.
GRANT USAGE ON SCHEMA ibank TO pbos_backoffice;
GRANT SELECT (device_id, cif, name, status, failed_attempts, enrolled_at, last_login_at, expires_at) ON ibank.devices TO pbos_backoffice;
GRANT SELECT (cif, issued_by, issued_at, expires_at, used_at, revoked_at) ON ibank.activation_codes TO pbos_backoffice;
GRANT SELECT (device_id, cif, started_at, last_seen_at, expires_at, ended_at) ON ibank.sessions TO pbos_backoffice;
