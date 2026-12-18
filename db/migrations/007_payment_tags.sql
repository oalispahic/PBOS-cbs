-- 007_payment_tags.sql
-- Paying friends from the app: payment tags (@omar) and limits.
--
--   * payment_aliases is the bank's alias directory, the small version of
--     the ones behind Brazil's PIX keys, India's UPI IDs or the Wisetag:
--     a short public name that stands for an account nobody has to know.
--     Only the core writes it (0600 / 970000). One ACTIVE tag per customer;
--     a released tag stays unavailable to anyone else for 90 days, so money
--     sent to a friend's old tag never lands with a stranger.
--   * The customer channel never reads the directory: it may only look up
--     one exact tag at a time (ibank_find_payee) and gets a name back,
--     never an account number. That name is the "confirmation of payee"
--     shown before the customer pays.
--   * P2P_TXN_LIMIT and P2P_DAILY_LIMIT (minor units, 0 = none) cap what a
--     customer can send from the app, per payment and per business day.
--   * ibank.payments is the channel's own record of every payment a
--     customer approved: the app's idempotency key, how it was approved
--     (PIN) and the core's answer.

SET search_path = cbs;

CREATE TABLE payment_aliases (
  alias_id     bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  alias        varchar(20) NOT NULL
               CHECK (alias ~ '^[a-z0-9][a-z0-9._]{1,18}[a-z0-9]$' AND alias !~ '[._]{2}'),
  customer_id  bigint      NOT NULL REFERENCES customers,
  account_id   bigint      NOT NULL REFERENCES accounts,
  status       varchar(10) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RELEASED')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   varchar(20) NOT NULL,
  released_at  timestamptz,
  released_by  varchar(20),
  CHECK ((status = 'RELEASED') = (released_at IS NOT NULL))
);
CREATE UNIQUE INDEX payment_aliases_active_alias ON payment_aliases (alias) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX payment_aliases_active_customer ON payment_aliases (customer_id) WHERE status = 'ACTIVE';
CREATE INDEX payment_aliases_released_idx ON payment_aliases (alias, released_at) WHERE status = 'RELEASED';

-- ---------------------------------------------------------------------------
-- Parameters
-- ---------------------------------------------------------------------------
INSERT INTO bank_parameters (name, value) VALUES ('P2P_TXN_LIMIT', '50000'), ('P2P_DAILY_LIMIT', '100000')
ON CONFLICT (name) DO NOTHING;

CREATE OR REPLACE FUNCTION seed_default_bank() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO bank (bank_code, name, country, base_currency, currency_numeric)
  VALUES ('777', 'MAREX BANKING SYSTEM', 'BA', 'BAM', '977');
  INSERT INTO branches (branch_code, bank_code, name) VALUES ('001', '777', 'MAREX HEAD OFFICE');
  PERFORM set_parameter('BUSINESS_DATE', to_char(current_date, 'YYYY-MM-DD'));
  PERFORM set_parameter('BANK_CODE', '777');
  PERFORM set_parameter('BRANCH_CODE', '001');
  PERFORM set_parameter('BANK_STATUS', 'NEW');
  PERFORM set_parameter('CARD_BIN', '777001');
  PERFORM set_parameter('CARD_VALIDITY_MONTHS', '48');
  PERFORM set_parameter('CARD_TXN_LIMIT', '0');
  PERFORM set_parameter('DEFAULT_OFFLINE_LIMIT', '2000');
  PERFORM set_parameter('P2P_TXN_LIMIT', '50000');
  PERFORM set_parameter('P2P_DAILY_LIMIT', '100000');
  PERFORM set_parameter('AUTHORIZATION', 'OPEN');
  PERFORM set_parameter('AUTHORIZATION_REASON', '-');
  PERFORM seed_branch_static('001');
END $$;

-- ---------------------------------------------------------------------------
-- The channel's record of customer payments
-- ---------------------------------------------------------------------------
CREATE TABLE ibank.payments (
  payment_id     bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cif            char(8)     NOT NULL,
  device_id      uuid        NOT NULL REFERENCES ibank.devices,
  client_key     uuid        NOT NULL,          -- made by the app once per payment
  to_alias       varchar(20) NOT NULL,
  from_account   varchar(34) NOT NULL,
  amount         bigint      NOT NULL CHECK (amount > 0),
  note           varchar(100),
  rrn            char(12)    NOT NULL UNIQUE,   -- field 37: the core's idempotency key with IBANK001
  sca_method     varchar(10) NOT NULL,          -- how the customer approved it (PIN)
  status         varchar(10) NOT NULL DEFAULT 'SENT' CHECK (status IN ('SENT', 'APPROVED', 'DECLINED', 'UNKNOWN')),
  response_code  char(2),
  transaction_id bigint,
  created_at     timestamptz NOT NULL DEFAULT now(),
  answered_at    timestamptz,
  UNIQUE (cif, client_key)
);

-- ---------------------------------------------------------------------------
-- What the customer channel may see
-- ---------------------------------------------------------------------------

-- The app shows the payment limits.
CREATE OR REPLACE VIEW v_ibank_bank AS
SELECT b.bank_code, b.name, b.base_currency,
       (SELECT value FROM bank_parameters WHERE name = 'BUSINESS_DATE') AS business_date,
       (SELECT value FROM bank_parameters WHERE name = 'BANK_STATUS') AS bank_status,
       (SELECT value::bigint FROM bank_parameters WHERE name = 'P2P_TXN_LIMIT') AS p2p_txn_limit,
       (SELECT value::bigint FROM bank_parameters WHERE name = 'P2P_DAILY_LIMIT') AS p2p_daily_limit
  FROM bank b;

-- The customer's own tag.
CREATE VIEW v_ibank_my_tag WITH (security_barrier) AS
SELECT pa.alias, a.account_number, pa.created_at
  FROM payment_aliases pa
  JOIN customers c ON c.customer_id = pa.customer_id
  JOIN accounts a ON a.account_id = pa.account_id
 WHERE pa.status = 'ACTIVE' AND c.cif = current_setting('ibank.cif', true);

-- Confirmation of payee: one exact tag in, a name out. No wildcards, no
-- listing, no account number: the directory cannot be browsed from the app.
CREATE FUNCTION ibank_find_payee(p_tag text)
RETURNS TABLE (alias text, first_name text, last_name text, is_self boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = cbs, pg_temp AS $$
  SELECT pa.alias::text, c.first_name::text, c.last_name::text, c.cif = current_setting('ibank.cif', true)
    FROM payment_aliases pa
    JOIN customers c ON c.customer_id = pa.customer_id
    JOIN accounts a ON a.account_id = pa.account_id
   WHERE pa.alias = lower(ltrim(trim(p_tag), '@'))
     AND pa.status = 'ACTIVE' AND c.status = 'ACTIVE' AND a.status = 'ACTIVE';
$$;

-- People the customer already sent money to or got money from, if they
-- have a tag: the "recent" row of the Send screen. Only people whose names
-- the customer already sees in their own activity.
CREATE VIEW v_ibank_recent_payees WITH (security_barrier) AS
SELECT pa.alias, c2.first_name, c2.last_name, max(t.received_at) AS last_at, count(*) AS times
  FROM customers me
  JOIN accounts a1 ON a1.customer_id = me.customer_id
  JOIN transactions t ON t.tx_type = 'TRANSFER' AND t.status IN ('POSTED', 'REVERSED')
                     AND (t.debit_account_id = a1.account_id OR t.credit_account_id = a1.account_id)
  JOIN accounts a2 ON a2.account_id = CASE WHEN t.debit_account_id = a1.account_id
                                           THEN t.credit_account_id ELSE t.debit_account_id END
  JOIN customers c2 ON c2.customer_id = a2.customer_id AND c2.customer_id <> me.customer_id AND c2.status = 'ACTIVE'
  JOIN payment_aliases pa ON pa.customer_id = c2.customer_id AND pa.status = 'ACTIVE'
 WHERE me.cif = current_setting('ibank.cif', true)
 GROUP BY pa.alias, c2.first_name, c2.last_name;

-- Activity gains the other side's tag ("From Omar · @omar").
CREATE OR REPLACE VIEW v_ibank_activity WITH (security_barrier) AS
SELECT e.entry_id, e.transaction_id, a.account_number, e.amount, e.balance_after, e.created_at, e.business_date,
       t.tx_type, t.status, t.narrative, t.terminal_id, t.rrn, t.auth_code, t.offline, t.response_code, t.mti,
       m.name AS merchant_name, right(k.pan, 4) AS card_last4,
       (SELECT COALESCE(c2.first_name || ' ' || c2.last_name, a2.title)
          FROM ledger_entries e2
          JOIN accounts a2 ON a2.account_id = e2.account_id
          LEFT JOIN customers c2 ON c2.customer_id = a2.customer_id
         WHERE e2.transaction_id = e.transaction_id AND e2.entry_id <> e.entry_id
         ORDER BY e2.entry_id LIMIT 1) AS counterparty,
       (SELECT pa.alias
          FROM ledger_entries e2
          JOIN accounts a2 ON a2.account_id = e2.account_id
          JOIN payment_aliases pa ON pa.customer_id = a2.customer_id AND pa.status = 'ACTIVE'
         WHERE e2.transaction_id = e.transaction_id AND e2.entry_id <> e.entry_id
           AND a2.customer_id IS DISTINCT FROM a.customer_id
         ORDER BY e2.entry_id LIMIT 1) AS counterparty_tag
  FROM ledger_entries e
  JOIN accounts a ON a.account_id = e.account_id
  JOIN customers c ON c.customer_id = a.customer_id
  JOIN transactions t ON t.transaction_id = e.transaction_id
  LEFT JOIN terminals tm ON tm.terminal_id = t.terminal_id
  LEFT JOIN merchants m ON m.merchant_id = tm.merchant_id
  LEFT JOIN cards k ON k.card_id = t.card_id
 WHERE c.cif = current_setting('ibank.cif', true);

-- ---------------------------------------------------------------------------
-- The scrap also forgets every tag and channel payment.
-- ---------------------------------------------------------------------------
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
  TRUNCATE ledger_entries, transactions, account_balances, payment_aliases, cards, terminals, merchants, accounts,
           customers, operator_sessions, operators, audit_log, message_log, bank_parameters,
           branches, bank, ibank.payments, ibank.sessions, ibank.devices, ibank.activation_codes
    RESTART IDENTITY;
  ALTER TABLE ledger_entries ENABLE TRIGGER ledger_entries_no_truncate;
  ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_truncate;
  ALTER SEQUENCE cif_seq RESTART;
  ALTER SEQUENCE account_seq RESTART;
  ALTER SEQUENCE card_seq RESTART;
  PERFORM seed_default_bank();
  RETURN v_name;
END $$;
REVOKE ALL ON FUNCTION scrap_bank(text), seed_default_bank() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION scrap_bank(text) TO pbos_cbs;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
GRANT SELECT, INSERT ON payment_aliases TO pbos_cbs;
GRANT UPDATE (account_id, status, released_at, released_by) ON payment_aliases TO pbos_cbs;
GRANT SELECT ON payment_aliases TO pbos_backoffice;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA cbs TO pbos_cbs;

REVOKE ALL ON FUNCTION ibank_find_payee(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ibank_find_payee(text) TO pbos_ibank;
GRANT SELECT ON v_ibank_my_tag, v_ibank_recent_payees, v_ibank_activity TO pbos_ibank;
GRANT SELECT, INSERT, UPDATE ON ibank.payments TO pbos_ibank;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ibank TO pbos_ibank;
GRANT SELECT ON ibank.payments TO pbos_backoffice;
