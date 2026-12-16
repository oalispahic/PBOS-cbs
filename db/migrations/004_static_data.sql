-- 004_static_data.sql
-- Static data a bank needs before its first customer: the institution, its
-- head-office branch, the chart of accounts (GL) and the bank's own terminals.

SET search_path = cbs;

INSERT INTO bank (bank_code, name, country, base_currency, currency_numeric)
VALUES ('777', 'MAREX BANKING SYSTEM', 'BA', 'BAM', '977');

INSERT INTO branches (branch_code, bank_code, name)
VALUES ('001', '777', 'MAREX HEAD OFFICE');

INSERT INTO bank_parameters (name, value) VALUES
  ('BUSINESS_DATE', to_char(current_date, 'YYYY-MM-DD')),
  ('BANK_CODE',     '777');

-- Chart of accounts. GL account numbers are internal: 'GL' + gl_code + branch.
--   10001 Cash in vault        ASSET     cash the bank physically holds
--   30001 Opening capital      EQUITY    where "free money" for friends comes from
--   46001 Fee income           INCOME    reserved for when the bank charges fees
INSERT INTO accounts (account_number, account_class, branch_code, gl_code, gl_nature, title, allow_negative)
VALUES ('GL10001001', 'GL', '001', '10001', 'ASSET',  'CASH IN VAULT',   true),
       ('GL30001001', 'GL', '001', '30001', 'EQUITY', 'OPENING CAPITAL', true),
       ('GL46001001', 'GL', '001', '46001', 'INCOME', 'FEE INCOME',      true);

INSERT INTO account_balances (account_id, posted_balance)
SELECT account_id, 0 FROM accounts;

-- The bank's own channels. POS terminals are registered later, through the
-- back-office (0600 / 950000), because each one belongs to a merchant.
INSERT INTO terminals (terminal_id, terminal_class, branch_code, description) VALUES
  ('TELLER01', 'TELLER',     '001', 'Head office teller counter'),
  ('BACKOFF1', 'BACKOFFICE', '001', 'Back-office operations'),
  ('WEB00001', 'ONLINE',     '001', 'Online banking channel');
