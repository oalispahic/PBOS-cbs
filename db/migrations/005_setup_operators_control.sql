-- 005_setup_operators_control.sql
-- Bank installation, operators and the operator console.
--
--   * BANK_STATUS: NEW until the bank is installed (0600 / 900000), then OPEN.
--     A NEW bank answers nothing but installation, status and sign-on.
--   * Parameters the core reads at run time (card BIN, limits, ...).
--   * Operators: named staff who sign on to the console with a password;
--     every action they take is attributed to them (transactions.operator_id
--     and the append-only audit_log).
--   * Two SECURITY DEFINER functions, the only way to rewrite static data:
--       install_bank(jsonb)  first-time setup of a NEW, empty bank
--       scrap_bank(text)     the danger zone: wipe everything, back to NEW
--     Only pbos_cbs may call them, so they still go through the core.

SET search_path = cbs;

-- Password hashing (bcrypt via crypt()) and secure random session tokens.
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA cbs;

-- ---------------------------------------------------------------------------
-- Channels: CONSOLE is the operator console (marex). It can do what a teller
-- and the back-office can, but only with a signed-on operator.
-- ---------------------------------------------------------------------------
ALTER TABLE terminals DROP CONSTRAINT terminals_terminal_class_check;
ALTER TABLE terminals ADD CONSTRAINT terminals_terminal_class_check
  CHECK (terminal_class IN ('POS', 'TELLER', 'ONLINE', 'BACKOFFICE', 'CONSOLE'));

-- ---------------------------------------------------------------------------
-- Operators and their sessions
-- ---------------------------------------------------------------------------

-- Roles, checked by the core for every message:
--   AUDITOR   look only: inquiries, status, reconciliation
--   OPERATOR  day-to-day work: customers, accounts, cards, cash, transfers,
--             reversals, opening and closing terminals
--   ADMIN     everything, including the payment switch, operators,
--             parameters and the danger zone
CREATE TABLE operators (
  operator_id      varchar(8)  PRIMARY KEY CHECK (operator_id ~ '^[A-Z][A-Z0-9]{1,7}$'),
  name             varchar(40) NOT NULL,
  role             varchar(10) NOT NULL CHECK (role IN ('AUDITOR', 'OPERATOR', 'ADMIN')),
  password_hash    text        NOT NULL,
  status           varchar(10) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED', 'REVOKED')),
  failed_attempts  integer     NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_signon_at   timestamptz
);

-- The token itself is only ever held by the console; we keep its SHA-256.
CREATE TABLE operator_sessions (
  token_hash    char(64)    PRIMARY KEY,
  operator_id   varchar(8)  NOT NULL REFERENCES operators,
  terminal_id   varchar(8)  NOT NULL,
  started_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz NOT NULL DEFAULT now(),
  ended_at      timestamptz
);

-- Who did what. One row per administrative message and per message sent
-- under an operator session, approved or declined. Append-only.
CREATE TABLE audit_log (
  audit_id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  logged_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  business_date    date,
  operator_id      varchar(8),
  terminal_id      varchar(8),
  mti              char(4),
  processing_code  char(6),
  action           varchar(40) NOT NULL,
  detail           varchar(400),
  response_code    char(2)
);
CREATE INDEX audit_log_time_idx ON audit_log (logged_at DESC);

CREATE TRIGGER audit_log_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();

ALTER TABLE transactions ADD COLUMN operator_id varchar(8);

-- ---------------------------------------------------------------------------
-- Parameters. Identity parameters (bank code, branch, BIN) are fixed at
-- installation; the policy ones can be changed later with 0600 / 998000.
-- ---------------------------------------------------------------------------
CREATE FUNCTION set_parameter(p_name text, p_value text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO bank_parameters (name, value) VALUES (p_name, p_value)
  ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
$$;

-- The bank as it is before anyone installs it: bank 777, head office 001,
-- the chart of accounts and the bank's own channels. Used by scrap_bank;
-- 004 seeded the same for databases created before this migration.
CREATE FUNCTION seed_default_bank() RETURNS void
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
  PERFORM set_parameter('AUTHORIZATION', 'OPEN');
  PERFORM set_parameter('AUTHORIZATION_REASON', '-');
  PERFORM seed_branch_static('001');
END $$;

-- Chart of accounts and channels for a branch (GL numbers carry the branch).
CREATE FUNCTION seed_branch_static(p_branch char(3)) RETURNS void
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
    ('CONSOLE1', 'CONSOLE',    p_branch, 'Operator console (marex)');
END $$;

-- Bring databases created before this migration up to date.
INSERT INTO terminals (terminal_id, terminal_class, branch_code, description)
SELECT 'CONSOLE1', 'CONSOLE', (SELECT min(branch_code) FROM branches), 'Operator console (marex)'
 WHERE NOT EXISTS (SELECT 1 FROM terminals WHERE terminal_id = 'CONSOLE1');
DO $$
BEGIN
  PERFORM set_parameter('BRANCH_CODE', (SELECT min(branch_code) FROM branches));
  PERFORM set_parameter('BANK_STATUS', CASE WHEN EXISTS (SELECT 1 FROM customers) OR EXISTS (SELECT 1 FROM transactions)
                                            THEN 'OPEN' ELSE 'NEW' END);
END $$;
INSERT INTO bank_parameters (name, value) VALUES
  ('CARD_BIN', '777001'), ('CARD_VALIDITY_MONTHS', '48'), ('CARD_TXN_LIMIT', '0'),
  ('DEFAULT_OFFLINE_LIMIT', '2000'), ('AUTHORIZATION', 'OPEN'), ('AUTHORIZATION_REASON', '-')
ON CONFLICT (name) DO NOTHING;

-- ---------------------------------------------------------------------------
-- install_bank: first-time setup. Rewrites the bank's identity, opens the
-- business day and creates the first ADMIN operator. Refuses unless the bank
-- is NEW and empty, so it can never rewrite a bank that has customers.
-- ---------------------------------------------------------------------------
CREATE FUNCTION install_bank(p jsonb) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = cbs, pg_temp AS $$
DECLARE
  v_bank    text := upper(trim(p->>'BANK_CODE'));
  v_branch  text := upper(trim(p->>'BRANCH_CODE'));
  v_name    text := upper(trim(p->>'BANK_NAME'));
  v_bname   text := upper(trim(p->>'BRANCH_NAME'));
  v_country text := upper(trim(p->>'COUNTRY'));
  v_bin     text := trim(p->>'CARD_BIN');
  v_date    date;
  v_opr     text := upper(trim(p->>'OPR'));
BEGIN
  IF (SELECT value FROM bank_parameters WHERE name = 'BANK_STATUS') IS DISTINCT FROM 'NEW' THEN
    RAISE EXCEPTION 'the bank is already installed; scrap it first to start over' USING ERRCODE = 'P0010';
  END IF;
  IF EXISTS (SELECT 1 FROM customers) OR EXISTS (SELECT 1 FROM transactions) OR EXISTS (SELECT 1 FROM merchants) THEN
    RAISE EXCEPTION 'the bank is not empty; scrap it first' USING ERRCODE = 'P0010';
  END IF;
  IF v_bank !~ '^[0-9]{3}$'   THEN RAISE EXCEPTION 'BANK_CODE must be 3 digits'   USING ERRCODE = 'P0011'; END IF;
  IF v_branch !~ '^[0-9]{3}$' THEN RAISE EXCEPTION 'BRANCH_CODE must be 3 digits' USING ERRCODE = 'P0011'; END IF;
  IF v_country !~ '^[A-Z]{2}$' THEN RAISE EXCEPTION 'COUNTRY must be 2 letters (ISO 3166)' USING ERRCODE = 'P0011'; END IF;
  IF v_bin !~ '^[1-9][0-9]{5}$' THEN RAISE EXCEPTION 'CARD_BIN must be 6 digits, not starting with 0' USING ERRCODE = 'P0011'; END IF;
  IF coalesce(v_name, '') = '' OR length(v_name) > 60 THEN RAISE EXCEPTION 'BANK_NAME is required (max 60)' USING ERRCODE = 'P0011'; END IF;
  IF coalesce(v_bname, '') = '' OR length(v_bname) > 60 THEN RAISE EXCEPTION 'BRANCH_NAME is required (max 60)' USING ERRCODE = 'P0011'; END IF;
  IF v_opr !~ '^[A-Z][A-Z0-9]{1,7}$' THEN RAISE EXCEPTION 'OPR must be 2-8 letters/digits, starting with a letter' USING ERRCODE = 'P0011'; END IF;
  IF length(coalesce(p->>'PWD', '')) < 8 THEN RAISE EXCEPTION 'the operator password must be at least 8 characters' USING ERRCODE = 'P0011'; END IF;
  v_date := coalesce(nullif(p->>'BUSINESS_DATE', '')::date, current_date);

  -- Out with the default static data (nothing references it yet) ...
  DELETE FROM operator_sessions;
  DELETE FROM operators;
  DELETE FROM terminals;
  DELETE FROM account_balances;
  DELETE FROM accounts;
  DELETE FROM branches;
  DELETE FROM bank;
  -- ... and in with this bank's.
  INSERT INTO bank (bank_code, name, country, base_currency, currency_numeric)
  VALUES (v_bank, v_name, v_country, 'BAM', '977');
  INSERT INTO branches (branch_code, bank_code, name) VALUES (v_branch, v_bank, v_bname);
  PERFORM seed_branch_static(v_branch);

  PERFORM set_parameter('BANK_CODE', v_bank);
  PERFORM set_parameter('BRANCH_CODE', v_branch);
  PERFORM set_parameter('BUSINESS_DATE', to_char(v_date, 'YYYY-MM-DD'));
  PERFORM set_parameter('CARD_BIN', v_bin);
  PERFORM set_parameter('CARD_VALIDITY_MONTHS', coalesce(nullif(p->>'CARD_VALIDITY_MONTHS', ''), '48'));
  PERFORM set_parameter('CARD_TXN_LIMIT', coalesce(nullif(p->>'CARD_TXN_LIMIT', ''), '0'));
  PERFORM set_parameter('DEFAULT_OFFLINE_LIMIT', coalesce(nullif(p->>'DEFAULT_OFFLINE_LIMIT', ''), '2000'));
  PERFORM set_parameter('AUTHORIZATION', 'OPEN');
  PERFORM set_parameter('AUTHORIZATION_REASON', '-');
  PERFORM set_parameter('BANK_STATUS', 'OPEN');

  INSERT INTO operators (operator_id, name, role, password_hash)
  VALUES (v_opr, upper(coalesce(nullif(trim(p->>'OPR_NAME'), ''), v_opr)), 'ADMIN',
          crypt(p->>'PWD', gen_salt('bf', 8)));
  RETURN v_bank || '/' || v_branch;
END $$;

-- ---------------------------------------------------------------------------
-- scrap_bank: the danger zone. Wipes every table (ledger included), resets
-- the number sequences and puts the default, NEW bank back. Requires the
-- bank's name as confirmation. The core additionally refuses unless
-- CBS_DANGER_ZONE=1 is set on the server.
-- ---------------------------------------------------------------------------
CREATE FUNCTION scrap_bank(p_confirm text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = cbs, pg_temp AS $$
DECLARE
  v_name text := (SELECT name FROM bank LIMIT 1);
BEGIN
  IF upper(trim(coalesce(p_confirm, ''))) IS DISTINCT FROM upper(v_name) THEN
    RAISE EXCEPTION 'confirmation does not match the bank name "%"', v_name USING ERRCODE = 'P0012';
  END IF;
  SET LOCAL lock_timeout = '10s';
  -- The append-only guards are switched off for this one statement only;
  -- the ALTERs are part of the transaction, so a failure restores them.
  ALTER TABLE ledger_entries DISABLE TRIGGER ledger_entries_no_truncate;
  ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_truncate;
  TRUNCATE ledger_entries, transactions, account_balances, cards, terminals, merchants, accounts,
           customers, operator_sessions, operators, audit_log, message_log, bank_parameters,
           branches, bank
    RESTART IDENTITY;
  ALTER TABLE ledger_entries ENABLE TRIGGER ledger_entries_no_truncate;
  ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_truncate;
  ALTER SEQUENCE cif_seq RESTART;
  ALTER SEQUENCE account_seq RESTART;
  ALTER SEQUENCE card_seq RESTART;
  PERFORM seed_default_bank();
  RETURN v_name;
END $$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION install_bank(jsonb), scrap_bank(text), seed_default_bank(), seed_branch_static(char),
                       set_parameter(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION install_bank(jsonb), scrap_bank(text) TO pbos_cbs;

GRANT SELECT ON operator_sessions, audit_log TO pbos_cbs, pbos_backoffice;
GRANT SELECT ON operators TO pbos_cbs;
-- The back-office and console may see who the operators are, never the hashes.
GRANT SELECT (operator_id, name, role, status, failed_attempts, created_at, last_signon_at) ON operators TO pbos_backoffice;

GRANT INSERT ON operators, operator_sessions, audit_log TO pbos_cbs;
GRANT UPDATE (name, role, password_hash, status, failed_attempts, last_signon_at) ON operators TO pbos_cbs;
GRANT UPDATE (last_used_at, ended_at) ON operator_sessions TO pbos_cbs;
GRANT UPDATE (status, signed_on) ON terminals TO pbos_cbs;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA cbs TO pbos_cbs;
