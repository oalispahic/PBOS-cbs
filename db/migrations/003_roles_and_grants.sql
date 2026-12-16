-- 003_roles_and_grants.sql
-- Least privilege. The roles themselves are created by db/migrate.sh (their
-- passwords come from the environment); this file only grants.
--
--   pbos_cbs         the core banking process: may INSERT financial data and
--                    UPDATE a few status columns. No DELETE anywhere.
--   pbos_backoffice  the admin dashboard: SELECT only. Every change it wants
--                    to make goes to the CBS as an ISO 8583 message.

SET search_path = cbs;

REVOKE ALL ON SCHEMA cbs FROM PUBLIC;
GRANT USAGE ON SCHEMA cbs TO pbos_cbs, pbos_backoffice;

GRANT SELECT ON ALL TABLES IN SCHEMA cbs TO pbos_cbs, pbos_backoffice;

GRANT INSERT ON customers, accounts, account_balances, cards, merchants, terminals,
                transactions, ledger_entries, message_log
  TO pbos_cbs;

GRANT UPDATE ON account_balances TO pbos_cbs;
GRANT UPDATE (status)                                      ON customers       TO pbos_cbs;
GRANT UPDATE (status, closed_at)                           ON accounts        TO pbos_cbs;
GRANT UPDATE (status, status_reason, status_changed_at)    ON cards           TO pbos_cbs;
GRANT UPDATE (status, signed_on, last_seen_at, offline_limit, description) ON terminals TO pbos_cbs;
GRANT UPDATE (status, reversed_by_id)                      ON transactions    TO pbos_cbs;
GRANT UPDATE (value, updated_at)                           ON bank_parameters TO pbos_cbs;

GRANT USAGE ON ALL SEQUENCES IN SCHEMA cbs TO pbos_cbs;
