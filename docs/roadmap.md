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
- Bank installation (`BANK_STATUS` NEW → OPEN) with parameters, from the
  back-office's setup wizard, the console or a file; the danger zone (scrap
  and start over, behind `CBS_DANGER_ZONE`)
- Operator console `marex` ([console.md](console.md)): C1 transaction codes in
  line, one-shot and batch mode; C2 operators with roles, sessions,
  revocation, audit log, system status, payment switch, terminal control,
  log level, parameters; C4 full-screen 3270-style mode. Administration page
  in the back-office with the same controls
- PBOS app for customers, phase 1 ([customer-app.md](customer-app.md)):
  installable web app, separate `ibank` channel service, activation codes,
  device-bound PIN, PSD2-style sessions, home, card freeze and cancel,
  activity, devices; customer-only database views; the core enforces
  ownership for terminal class CUSTOMER
- PBOS app phase 2a ([customer-app.md §10](customer-app.md#10-paying-friends-tags-and-send)):
  payment tags (the core's alias directory, 0600 / 970000, 90-day
  quarantine), paying friends by tag (0200 / 400000 with `TO_ALIAS=`),
  confirmation of payee, the PIN on every payment, one key per payment so a
  retry never pays twice, `P2P_TXN_LIMIT` / `P2P_DAILY_LIMIT`; tags in the
  back-office and the console (`PTAG`, `XFER … @tag`)
- PBOS app QR codes and pay links ([customer-app.md §11](customer-app.md#11-qr-codes-pay-links-and-nfc-stickers)):
  `/pay/@tag?amount=&note=` opens Send pre-filled after the login, *Get paid*
  shows your QR code (with an optional amount and note), *Scan* reads a
  friend's code with the camera or from a photo, NFC stickers written from
  Chrome on Android or any NFC app
- Back-office in the Unix workstation design
- Tests: Pascal unit tests, JS codec tests (cross-checked bytes), 36 end-to-end
  scenarios (banking, administration, customer channel, payments)
- Docs: user guide, internals reference, banking primer, ISO 8583 dialect, POS
  integration, operations, COBOL batch plan

## Next, in order

0. **PBOS app phase 2b**: request money and split the bill (a request is
   approved by the payer with the PIN, then paid like any tag payment; a
   request can travel as a pay link), card details behind the PIN. **Two account modes** side by side: a real
   account (money in and out at the teller) and a "tab" account with a credit
   limit for who-owes-whom between friends (mutual credit; balances may go
   negative, the sum of all tabs is always zero). Then phase 3: passkeys,
   desktop QR login, push notifications.
1. **End of day (EOD).** A 0600 command (and a nightly schedule) that closes the
   business date: refuses to close with reconciliation breaks, writes a
   fixed-width end-of-day extract of the day's ledger, rolls `BUSINESS_DATE`.
   Late transactions get the next value date. Phase B0 of
   [cobol-batch-plan.md](cobol-batch-plan.md).
2. **Persistent SAF queue** in the gateway, so a restart cannot lose a pending
   timeout reversal ([internals §11](internals.md#11-known-limitations-and-sharp-edges)).
3. **Cardputer POS firmware** (`pos/`, C), built against
   [pos-integration.md](pos-integration.md) and its certification checklist.
4. **Card hot list** for terminals (blocked UIDs at sign-on and every 15 min).
5. **TLS and MAC on the terminal channel** (per-terminal keys, field 64).
6. **SOAP service channel** on the gateway for the friends-facing web app
   (balance, statement, transfer), as the original design intended.
7. **Maker-checker (console phase C3).** Sensitive actions (reversals, GL
   transfers, card reactivation, manual corrections through a suspense
   account) are entered by one operator and approved by another, as in every
   real bank. Operators and roles exist now; what is missing is the pending
   queue and the approve/reject codes. The web back-office would also move
   from one shared login to named operators.
8. **COBOL batch** (`batch/`, GnuCOBOL) reading the EOD extract: daily
   statements per customer, a trial balance report, an exceptions report, an
   interest accrual run (for fun). Never touches the database; files in, files
   out ([adr/0006](adr/0006-cobol-batch-via-files.md)). Phases B1 to B5 of
   [cobol-batch-plan.md](cobol-batch-plan.md).
9. **Fees** (`GL46001001` fee income), **daily limits** per card (a
   per-purchase limit exists: `CARD_TXN_LIMIT`), and **dormancy** (accounts
   with no movement for N days).
10. **End of day from the console**: `EOD` and `JOBS` transaction codes once
    phase B0 exists.

## Ideas

- A fake HSM process that holds terminal keys and verifies MACs, so the CBS
  never sees a key.
- Grafana dashboard JSON in `deploy/`.
- A second "bank" (another BIN) and a tiny switch that routes between them by
  BIN: real interbank card flows.
