# Roadmap

## Done

- Monorepo, PostgreSQL schema with ledger guards and least-privilege roles
- Pascal CBS: ISO 8583 server, validation, authorization, double-entry
  posting, idempotency, reversals, offline advices, admin messages,
  reconciliation, journal, message log with processing trace
- Shared ISO 8583 spec loaded at runtime by Pascal and TypeScript
- Gateway: terminal channel, channel policy, hop timing, timeout reversals with
  store-and-forward, Prometheus metrics, chaos switches
- Back-office: overview, bank structure, statements, transactions, operations,
  system monitor, message log, playground with virtual POS and scenarios
- Tests: Pascal unit tests, JS codec tests (cross-checked bytes), 13 end-to-end
  banking scenarios

## Next, in order

1. **End of day (EOD).** A 0600 command (and a nightly schedule) that closes the
   business date: refuses to close with reconciliation breaks, writes a
   fixed-width end-of-day extract of the day's ledger, rolls `BUSINESS_DATE`.
   Late transactions get the next value date.
2. **Cardputer POS firmware** (`pos/`, C), built against
   [pos-integration.md](pos-integration.md) and its certification checklist.
3. **Card hot list** for terminals (blocked UIDs at sign-on and every 15 min).
4. **TLS and MAC on the terminal channel** (per-terminal keys, field 64).
5. **SOAP service channel** on the gateway for the friends-facing web app
   (balance, statement, transfer), as the original design intended.
6. **Maker-checker.** Sensitive back-office actions (reversals, GL transfers,
   card reactivation) need a second staff member to approve, as in every real
   bank. Needs staff users and roles.
7. **COBOL batch** (`batch/`, GnuCOBOL) reading the EOD extract: daily
   statements per customer, a trial balance report, an interest accrual run
   (for fun). Never touches the database; files in, files out
   ([adr/0006](adr/0006-cobol-batch-via-files.md)).
8. **Fees** (`GL46001001` fee income), **limits** (daily spend per card), and
   **dormancy** (accounts with no movement for N days).

## Ideas

- A fake HSM process that holds terminal keys and verifies MACs, so the CBS
  never sees a key.
- Grafana dashboard JSON in `deploy/`.
- A second "bank" (another BIN) and a tiny switch that routes between them by
  BIN: real interbank card flows.
