-- 002_ledger_guards.sql
-- Invariants enforced by the database itself, so that even a buggy CBS
-- cannot corrupt the books. "Defense in depth": the CBS checks these too.

SET search_path = cbs;

-- 1. The ledger is append-only. Corrections are made with new (reversal)
--    transactions, never by editing or deleting history.
CREATE FUNCTION forbid_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'P0001';
END $$;

CREATE TRIGGER ledger_entries_no_update_delete
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TRIGGER ledger_entries_no_truncate
  BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();

CREATE TRIGGER transactions_no_delete
  BEFORE DELETE ON transactions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TRIGGER message_log_no_update_delete
  BEFORE UPDATE OR DELETE ON message_log
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- 2. Double entry: the legs of every transaction sum to zero. The check is
--    DEFERRED, so it runs at COMMIT, after all legs have been inserted.
--    An unbalanced transaction makes the whole COMMIT fail: nothing posts.
CREATE FUNCTION check_transaction_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  total bigint;
BEGIN
  SELECT COALESCE(SUM(amount), 0) INTO total
    FROM ledger_entries
   WHERE transaction_id = NEW.transaction_id;
  IF total <> 0 THEN
    RAISE EXCEPTION 'transaction % is unbalanced: its entries sum to %', NEW.transaction_id, total
      USING ERRCODE = 'P0002';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_transaction_balanced();

-- ---------------------------------------------------------------------------
-- Views used by reconciliation and the back-office
-- ---------------------------------------------------------------------------

-- Cached balance vs. what the ledger says. Any row with difference <> 0 is a
-- reconciliation break that must be investigated, never silently fixed.
CREATE VIEW v_reconciliation AS
SELECT a.account_id,
       a.account_number,
       a.title,
       COALESCE(b.posted_balance, 0)              AS cached_balance,
       COALESCE(l.ledger_sum, 0)                  AS ledger_balance,
       COALESCE(b.posted_balance, 0) - COALESCE(l.ledger_sum, 0) AS difference
  FROM accounts a
  LEFT JOIN account_balances b ON b.account_id = a.account_id
  LEFT JOIN (SELECT account_id, SUM(amount) AS ledger_sum
               FROM ledger_entries GROUP BY account_id) l ON l.account_id = a.account_id;

-- Trial balance: totals per account nature. Across the whole bank, all
-- ledger entries sum to zero; if they don't, double entry was broken.
CREATE VIEW v_trial_balance AS
SELECT CASE WHEN a.account_class = 'GL' THEN a.gl_nature ELSE 'LIABILITY' END AS nature,
       a.account_class,
       COUNT(DISTINCT a.account_id)  AS accounts,
       COALESCE(SUM(l.amount), 0)    AS total
  FROM accounts a
  LEFT JOIN ledger_entries l ON l.account_id = a.account_id
 GROUP BY 1, 2;

-- One row per account with owner and balance, for the back-office.
CREATE VIEW v_account_overview AS
SELECT a.account_id, a.account_number, a.account_class, a.gl_code, a.gl_nature,
       a.title, a.currency, a.status, a.branch_code, a.allow_negative, a.opened_at,
       c.customer_id, c.cif, c.first_name, c.last_name,
       COALESCE(b.posted_balance, 0) AS balance,
       b.updated_at AS balance_updated_at
  FROM accounts a
  LEFT JOIN customers c ON c.customer_id = a.customer_id
  LEFT JOIN account_balances b ON b.account_id = a.account_id;
