-- 001_core_schema.sql
-- PBOS core banking schema (PostgreSQL).
--
-- Conventions
--   * Money is BIGINT in minor units (fening): 12.50 BAM = 1250. Never floats.
--   * Ledger sign convention: positive = CREDIT, negative = DEBIT.
--     A customer's balance is SUM(amount) of their entries, so a deposit is
--     positive. Asset GL accounts (e.g. cash in vault) therefore carry
--     negative numbers; the back-office flips the sign for display by nature.
--   * account_id / customer_id are internal surrogate keys. The outside world
--     only ever sees account_number (IBAN-shaped), CIF and PAN.
--   * Only the CBS process writes here (role pbos_cbs, see 003). The
--     back-office reads through pbos_backoffice, which is SELECT-only.

CREATE SCHEMA IF NOT EXISTS cbs;
SET search_path = cbs;

-- ---------------------------------------------------------------------------
-- Institution hierarchy: bank -> branches -> customers -> accounts -> cards
-- ---------------------------------------------------------------------------

CREATE TABLE bank (
  bank_code         char(3)     PRIMARY KEY,
  name              varchar(60) NOT NULL,
  country           char(2)     NOT NULL,
  base_currency     char(3)     NOT NULL,
  currency_numeric  char(3)     NOT NULL,          -- ISO 4217 numeric, BAM = 977
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE branches (
  branch_code  char(3)     PRIMARY KEY,
  bank_code    char(3)     NOT NULL REFERENCES bank,
  name         varchar(60) NOT NULL,
  status       varchar(12) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- System-wide parameters. BUSINESS_DATE is the bank's accounting date: it
-- only moves forward when end-of-day runs, not when the clock passes midnight.
CREATE TABLE bank_parameters (
  name        varchar(40)  PRIMARY KEY,
  value       varchar(200) NOT NULL,
  updated_at  timestamptz  NOT NULL DEFAULT now()
);

-- CIF = Customer Information File number, the bank-wide customer identifier.
CREATE SEQUENCE cif_seq START 1;

CREATE TABLE customers (
  customer_id  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cif          char(8)     NOT NULL UNIQUE,
  branch_code  char(3)     NOT NULL REFERENCES branches,
  first_name   varchar(50) NOT NULL,
  last_name    varchar(50) NOT NULL,
  status       varchar(12) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'BLOCKED', 'CLOSED')),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Sequential part of customer account numbers (see cbs/src/accounts/accountnumbers.pas).
CREATE SEQUENCE account_seq START 1;

-- Customer accounts AND general-ledger (GL) accounts live in one table so that
-- every ledger entry, customer or internal, points at the same kind of thing.
CREATE TABLE accounts (
  account_id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_number  varchar(34) NOT NULL UNIQUE,
  account_class   varchar(10) NOT NULL CHECK (account_class IN ('CUSTOMER', 'GL')),
  customer_id     bigint      REFERENCES customers,
  branch_code     char(3)     NOT NULL REFERENCES branches,
  gl_code         char(5),
  gl_nature       varchar(10) CHECK (gl_nature IN ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE')),
  title           varchar(80) NOT NULL,
  currency        char(3)     NOT NULL DEFAULT 'BAM',
  status          varchar(12) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DORMANT', 'BLOCKED', 'CLOSED')),
  allow_negative  boolean     NOT NULL DEFAULT false,
  opened_at       timestamptz NOT NULL DEFAULT now(),
  closed_at       timestamptz,
  CHECK (
    (account_class = 'CUSTOMER' AND customer_id IS NOT NULL AND gl_code IS NULL)
    OR
    (account_class = 'GL' AND customer_id IS NULL AND gl_code IS NOT NULL AND gl_nature IS NOT NULL)
  )
);
CREATE INDEX accounts_customer_idx ON accounts (customer_id);

-- Cached ("materialized") balance. The ledger is the source of truth; this is
-- a convenience that reconciliation checks against SUM(ledger_entries).
CREATE TABLE account_balances (
  account_id      bigint      PRIMARY KEY REFERENCES accounts,
  posted_balance  bigint      NOT NULL DEFAULT 0,
  last_entry_id   bigint,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Cards. The RFID/NFC UID identifies the physical token; the PAN is the card
-- number. NOTE: real issuers never store PANs in clear (PCI DSS requires
-- encryption or tokenization). We keep it in clear for learning, and mask it
-- everywhere it is logged.
CREATE SEQUENCE card_seq START 1;

CREATE TABLE cards (
  card_id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pan                char(16)    NOT NULL UNIQUE,
  uid                varchar(32) UNIQUE,
  account_id         bigint      NOT NULL REFERENCES accounts,
  cardholder_name    varchar(26) NOT NULL,
  expiry             char(4)     NOT NULL,           -- YYMM, as on a real card
  status             varchar(12) NOT NULL DEFAULT 'ACTIVE'
                     CHECK (status IN ('ACTIVE', 'BLOCKED', 'LOST', 'STOLEN', 'EXPIRED', 'CLOSED')),
  status_reason      varchar(100),
  issued_at          timestamptz NOT NULL DEFAULT now(),
  status_changed_at  timestamptz
);
CREATE INDEX cards_account_idx ON cards (account_id);

-- ---------------------------------------------------------------------------
-- Acquiring side: merchants own terminals; purchases settle to the merchant
-- ---------------------------------------------------------------------------

CREATE TABLE merchants (
  merchant_id            varchar(15) PRIMARY KEY,     -- ISO field 42
  name                   varchar(40) NOT NULL,
  settlement_account_id  bigint      NOT NULL REFERENCES accounts,
  created_at             timestamptz NOT NULL DEFAULT now()
);

-- terminal_class decides what a terminal may do:
--   POS        card purchases at a merchant
--   TELLER     cash deposits / withdrawals at a branch counter
--   ONLINE     internet-banking style transfers
--   BACKOFFICE administrative messages (0600) and operator actions
CREATE TABLE terminals (
  terminal_id     varchar(8)  PRIMARY KEY,           -- ISO field 41
  terminal_class  varchar(10) NOT NULL CHECK (terminal_class IN ('POS', 'TELLER', 'ONLINE', 'BACKOFFICE')),
  merchant_id     varchar(15) REFERENCES merchants,
  branch_code     char(3)     REFERENCES branches,
  description     varchar(60),
  status          varchar(14) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'BLOCKED', 'DECOMMISSIONED')),
  offline_limit   bigint      NOT NULL DEFAULT 2000 CHECK (offline_limit >= 0),
  signed_on       boolean     NOT NULL DEFAULT false,
  last_seen_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (terminal_class <> 'POS' OR merchant_id IS NOT NULL)
);

-- ---------------------------------------------------------------------------
-- Transactions and the ledger
-- ---------------------------------------------------------------------------

-- Every financial request leaves a row here, approved or declined. A bank
-- must be able to answer "what happened to the request with RRN X?" forever.
CREATE TABLE transactions (
  transaction_id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idempotency_key          varchar(40) NOT NULL UNIQUE,   -- terminal_id:rrn[:R]
  mti                      char(4)     NOT NULL,
  processing_code          char(6)     NOT NULL,
  tx_type                  varchar(20) NOT NULL,
  status                   varchar(12) NOT NULL CHECK (status IN ('POSTED', 'REJECTED', 'REVERSED')),
  response_code            char(2)     NOT NULL,
  auth_code                char(6),
  amount                   bigint      NOT NULL DEFAULT 0 CHECK (amount >= 0),
  currency                 char(3)     NOT NULL DEFAULT 'BAM',
  offline                  boolean     NOT NULL DEFAULT false,
  terminal_id              varchar(8),            -- not a FK: requests from unknown terminals are recorded too
  acquirer_id              varchar(11),
  stan                     char(6),
  rrn                      char(12),
  transmission_at          char(10),
  card_id                  bigint REFERENCES cards,
  debit_account_id         bigint REFERENCES accounts,
  credit_account_id        bigint REFERENCES accounts,
  original_transaction_id  bigint REFERENCES transactions,
  reversed_by_id           bigint REFERENCES transactions,
  business_date            date        NOT NULL,
  narrative                varchar(120),
  received_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
  posted_at                timestamptz
);
CREATE INDEX transactions_terminal_idx ON transactions (terminal_id, stan, transmission_at);
CREATE INDEX transactions_received_idx ON transactions (received_at DESC);

-- The ledger. Append-only (enforced in 002). Each row is one leg of a
-- double-entry posting; the legs of one transaction always sum to zero.
CREATE TABLE ledger_entries (
  entry_id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id  bigint      NOT NULL REFERENCES transactions,
  account_id      bigint      NOT NULL REFERENCES accounts,
  amount          bigint      NOT NULL CHECK (amount <> 0),   -- + credit / - debit
  balance_after   bigint      NOT NULL,                       -- running balance, as on a statement
  business_date   date        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ledger_entries_account_idx ON ledger_entries (account_id, entry_id);
CREATE INDEX ledger_entries_tx_idx ON ledger_entries (transaction_id);

-- ---------------------------------------------------------------------------
-- Message log: every ISO 8583 message in and out of the CBS, decoded, with
-- the PAN masked. This is what the monitor's message trace reads.
-- ---------------------------------------------------------------------------

CREATE TABLE message_log (
  message_id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  logged_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  direction         char(3)     NOT NULL CHECK (direction IN ('IN', 'OUT')),
  peer              varchar(60),
  mti               char(4),
  processing_code   char(6),
  stan              char(6),
  rrn               char(12),
  terminal_id       varchar(8),
  acquirer_id       varchar(11),
  response_code     char(2),
  fields            jsonb,
  processing_trace  text,          -- OUT only: the steps the CBS performed
  elapsed_us        bigint,        -- OUT only: time spent inside the CBS
  transaction_id    bigint
);
CREATE INDEX message_log_time_idx ON message_log (logged_at DESC);
CREATE INDEX message_log_key_idx ON message_log (terminal_id, stan);
