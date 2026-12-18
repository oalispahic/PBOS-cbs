# How PBOS works, in depth

This is the engineering reference: what every process does, in what order,
what it writes where, and why. It follows the code closely and names the files
and functions involved, so you can read it with the source open next to it.

- New to banking terms (ledger, STAN, reversal, acquirer)? Read
  [banking-primer.md](banking-primer.md) first.
- Want the short version? [architecture.md](architecture.md).
- Want to *use* the system rather than read about it? [user-guide.md](user-guide.md)
  (the web back-office) and [console.md](console.md) (the operator console).

Contents

1. [The map](#1-the-map)
2. [Runtime: processes, ports, connections](#2-runtime-processes-ports-connections)
3. [Startup and recovery](#3-startup-and-recovery)
4. [The wire: framing, codec, matching](#4-the-wire-framing-codec-matching)
5. [Inside the CBS](#5-inside-the-cbs)
6. [The database](#6-the-database)
7. [Inside the gateway](#7-inside-the-gateway)
8. [Inside the back-office](#8-inside-the-back-office)
9. [Walkthroughs: four requests, end to end](#9-walkthroughs-four-requests-end-to-end)
10. [Tests](#10-tests)
11. [Known limitations and sharp edges](#11-known-limitations-and-sharp-edges)
12. [How to extend it](#12-how-to-extend-it)

---

## 1. The map

| Component | Entry point | The files that matter |
|---|---|---|
| CBS (Pascal) | [`cbs/src/main.pas`](../cbs/src/main.pas) | `network/server.pas` (TCP, threads, lock) · `transactions/processor.pas` (the bank's decisions) · `authorization/authorize.pas` (may this happen?) · `ledger/posting.pas` (the only code that writes the ledger) · `transactions/adminops.pas` (0600 static data) · `system/sysops.pas` (installation, operators and sessions, system control, scrap, audit) · `system/sysstate.pas` (parameters per request, counters, connections) · `network/msglog.pas` + `common/journal.pas` (logging) · `protocol/iso8583.pas` (codec) |
| Operator console (Pascal) | [`cbs/src/console/marex.pas`](../cbs/src/console/marex.pas) | `concmds.pas` (the transaction-code table and every command) · `conscreen.pas` (full-screen mode) · `conlink.pas` (ISO link, read-only DB) · `conterm.pas` (keyboard). Usage: [console.md](console.md) |
| Database | [`db/migrate.sh`](../db/migrate.sh) | `001_core_schema.sql` (tables) · `002_ledger_guards.sql` (triggers, views) · `003_roles_and_grants.sql` · `004_static_data.sql` · `005_setup_operators_control.sql` (operators, sessions, audit log, parameters, `install_bank`, `scrap_bank`) · `006_customer_channel.sql` (class CUSTOMER, schema `ibank`, customer views) |
| Message dialect | [`spec/iso8583/fields.json`](../spec/iso8583/fields.json) | `codes.json` (MTIs, processing codes, response codes). Loaded at runtime by the CBS and by every Node service. |
| Shared JS library | [`libs/iso8583/src/index.ts`](../libs/iso8583/src/index.ts) | `codec.ts` · `wire.ts` (framing, `IsoLink`) · `messages.ts` (one builder per message type) · `util.ts` (STAN, RRN, money) |
| Customer channel (Node) | [`ibank/src/main.ts`](../ibank/src/main.ts) | `auth.ts` (activation, PIN, sessions) · `routes.ts` (customer API, staff API) · `core.ts` (CBS link, `asCustomer()`) · `public/` (the PWA). Usage: [customer-app.md](customer-app.md) |
| Gateway (Node) | [`gateway/src/main.ts`](../gateway/src/main.ts) | one file: terminal channel, SAF queue, HTTP status and metrics |
| Back-office (Node) | [`backoffice/src/main.ts`](../backoffice/src/main.ts) | `core.ts` (links, DB pool, `call()`) · `routes/bank.ts` (read) · `routes/ops.ts` (write via CBS) · `routes/monitor.ts` · `routes/playground.ts` · `public/js/pages/*.js` (UI) |
| Tests | `cbs/tests/unittests.pas`, `libs/iso8583/test/`, [`tools/e2e/`](../tools/e2e/) | see [§10](#10-tests) |

---

## 2. Runtime: processes, ports, connections

```
                         ┌──────────── LAN ─────────────┐
 Cardputer / playground ─┤ TCP :5000  (2-byte framing)   │
                         └──────────────┬───────────────┘
                                        ▼
                     ┌──────────────── gateway ────────────────┐
                     │ terminal channel :5000   HTTP :8080      │
                     │ IsoLink "cbs" ──────────────────────┐    │
                     └─────────────────────────────────────┼────┘
                                                           ▼
 back-office :8090 ── IsoLink "cbs" ─────────────▶  CBS :7000  ── libpq ──▶ PostgreSQL :5432
   │   └─ IsoLink "gateway-terminal-channel" ─▶ gateway :5000   (2 connections:
   │   └─ HTTP ─▶ gateway :8080                                   pbos-cbs, pbos-cbs-msglog)
   └─ pg pool (max 5, role pbos_backoffice, SELECT only) ────────────────▶ PostgreSQL
```

Every long-lived connection, and how to see it:

| From | To | Kind | Name you will see |
|---|---|---|---|
| gateway | CBS :7000 | one persistent TCP link, many requests in flight | gateway `/api/status` → `cbsLink` |
| back-office | CBS :7000 | persistent TCP link (operations, echo for the monitor) | monitor → Back-office box |
| back-office | gateway :5000 | persistent TCP link that *pretends to be a terminal* (playground) | monitor → "playground link" |
| CBS | PostgreSQL | business connection, role `pbos_cbs` | `pg_stat_activity.application_name = 'pbos-cbs'` |
| CBS | PostgreSQL | logging connection, same role | `pbos-cbs-msglog` |
| back-office | PostgreSQL | pool of up to 5, role `pbos_backoffice` | `pbos-backoffice` |
| operator console | CBS :7000 | one TCP link while it runs, as terminal `CONSOLE1` | `SYST` → connected peers |
| operator console | PostgreSQL | one connection, role `pbos_backoffice` (read-only), for inquiries | `marex-console` |

The CBS logs to a **separate** connection on purpose: when a payment is rolled
back, its message-log row must still be committed (see [§5.9](#59-logging-three-places-at-once)).

Docker Compose exposure (from [`compose.yaml`](../compose.yaml)): only 5000 is
published to the LAN; 8090 and 5432 are published on `127.0.0.1`; 7000 and
8080 are never published, they exist only on the internal Compose network.

---

## 3. Startup and recovery

### Order

```
postgres ──healthy──▶ migrate (one-shot, must exit 0) ──▶ cbs ──▶ gateway ──▶ backoffice
```

`migrate` runs [`db/migrate.sh`](../db/migrate.sh) as the database owner:

1. creates (or alters the password of) roles `pbos_cbs` and `pbos_backoffice`
   from `CBS_DB_PASSWORD` / `BACKOFFICE_DB_PASSWORD`, so rotating a password is
   "edit `.env`, `docker compose up -d`";
2. sets their `search_path` to `cbs`;
3. applies every `db/migrations/NNN_*.sql` not yet listed in
   `public.schema_migrations`, each one in a single transaction
   (`psql --single-transaction`), and records it. A failed file leaves nothing
   half-applied and stops the stack from starting.

### The CBS boot sequence (`main.pas`)

1. Ignore `SIGPIPE`: a terminal hanging up mid-write must not kill the bank.
2. Print the banner, read configuration from environment variables
   (`common/config.pas`; defaults in the table below).
3. Load the ISO 8583 field spec (`CBS_SPEC_PATH`). **Failure here exits with
   code 2**: without a dialect the bank cannot talk.
4. Create the journal directory.
5. If `CBS_LIBPQ_PATH` is set, load that libpq (`libpq.so.5` in Docker, the
   Homebrew dylib on macOS).
6. Create the two `TDb` connections and try to connect the business one.
   **If PostgreSQL is down the CBS starts anyway**: every request is answered
   `91` until the database returns, and the monitor shows "CBS DEGRADED".
7. Create the processor singleton and start listening.

| Variable | Default | Meaning |
|---|---|---|
| `CBS_LISTEN_HOST` / `CBS_PORT` | `127.0.0.1` / `7000` | where the core listens (Docker sets `0.0.0.0` inside the container network) |
| `CBS_DB_HOST` `CBS_DB_PORT` `CBS_DB_NAME` `CBS_DB_USER` `CBS_DB_PASSWORD` | `127.0.0.1` `5432` `pbos` `pbos_cbs` (empty) | business and log connections |
| `CBS_SPEC_PATH` | `../spec/iso8583/fields.json` | the dialect |
| `CBS_JOURNAL_DIR` | `./journal` | journal files (`/var/lib/pbos/journal` in Docker, a named volume) |
| `CBS_DANGER_ZONE` | `0` | `1` allows scrapping the bank (0600 / 909000) |
| `CBS_LIBPQ_PATH` | empty | explicit libpq to load |

The bank's identity (bank code, head-office branch, card BIN) and policy
(limits, card validity, the payment switch) are **not** environment
variables: they live in `bank_parameters`, are set by installation
(0600 / 900000), and are read at the start of every request
(`SysState.LoadParams`), so a change takes effect without a restart.

### Recovery behaviour

| Failure | What recovers it |
|---|---|
| CBS restarts | `IsoLink` in gateway and back-office reconnects on its own: retry after 1 s, doubling to at most 10 s. Requests made while the link is down fail fast (gateway answers `91` without forwarding). |
| PostgreSQL restarts | `TDb.EnsureConnected` reconnects at the start of the next request. Any unexpected exception also drops the connection (`FDb.Disconnect`) so the next request starts clean. |
| CBS crashes mid-posting | The open PostgreSQL transaction dies with the connection and is rolled back. Nothing half-posted can exist. The gateway times out and queues a reversal, which finds nothing (`25`) and is marked done. |
| Gateway restarts | Terminals reconnect. **The SAF queue and exchange history are in memory and are lost**, see [§11](#11-known-limitations-and-sharp-edges). |

---

## 4. The wire: framing, codec, matching

The full dialect is in [iso8583.md](iso8583.md). What matters for the internals:

- **Framing.** Every message is preceded by a 2-byte big-endian length. TCP
  may split or merge frames; `FrameDecoder` (JS) and `ReadFrame` (Pascal)
  accumulate bytes until a whole frame is present. Maximum 65 535 bytes.
- **One spec, two codecs.** `protocol/iso8583.pas` and `libs/iso8583/src/codec.ts`
  both read `fields.json` at startup. A codec test packs the same 0800 in
  both languages and compares the bytes.
- **Field 48** is used as a small `KEY=VALUE;KEY=VALUE` bag (`common/kvdata.pas`,
  `kv()`/`parseKv()` in JS). Keys are case-insensitive. It carries RFID UIDs,
  admin parameters, memos and admin results such as `CIF=00000004`. Two keys
  are secrets: `PWD=` (an operator password) and `SES=` (a session token).
  `MaskedValue(48, ...)` in Pascal and `maskedValue` in JS replace their
  values with `****`, so they never reach the CBS log, the journal, the
  message log, the audit log or the back-office's request view (which also
  hides the raw bytes of any request carrying a password).
- **STAN** (field 11) comes from a `StanCounter` per sender. It starts at a
  random point and wraps at 999 999. Random, not the clock: the back-office
  and a test run (or two consoles) may send as the same terminal ID at the
  same time, and two clock-seeded counters started a second apart walk onto
  each other's numbers, which makes their RRNs collide (`94`).
- **RRN** (field 37) is `YYMMDD + STAN` (`makeRrn`). It is the business
  identity of a request: together with the terminal ID it is the idempotency
  key the CBS stores.
- **Matching responses.** A link can have many requests in flight, so
  `IsoLink` matches each response on `responseMTI:STAN:terminalID` (for
  example `0210:000042:POS00003`). An answer that arrives after its request
  timed out has no match; the gateway logs it as `cbs_late_response`.

---

## 5. Inside the CBS

### 5.1 Threads and the global lock (`network/server.pas`)

```
accept() ──▶ TConnectionThread (one per TCP connection)
               loop:
                 ReadFrame            (blocking; returns false on disconnect)
                 ProcessLock.Acquire  ◀── only one message in the whole bank at a time
                   ProcessOne(raw)
                 ProcessLock.Release
                 WriteFrame(answer)   (outside the lock)
```

`ProcessOne`:

1. `Unpack` the bytes. If that fails (`EIsoFormat`), log it as UNPARSEABLE to
   all three log sinks. If the first four bytes look like a request MTI, answer
   with the matching response MTI and `39=30`; otherwise return nothing, and the
   thread **closes the connection** (there is no way to answer an unreadable
   message).
2. `LogMessage('IN', ...)`.
3. Time `Processor_.Handle(Req)` in microseconds.
4. `Pack` the response; if packing fails (a bug), answer `96` instead.
5. `LogMessage('OUT', ...)` with the processing trace, the elapsed time and the
   transaction ID the processor produced.

Serial processing is a decision, recorded in [adr/0005](adr/0005-serial-processing.md).

### 5.2 Dispatch (`TProcessor.Handle`)

`Handle` never raises. In order:

1. Clear the trace, build the response with `MTI = request MTI + 10`
   (0200 → 0210) and **echo** fields 2, 3, 4, 7, 11, 12, 13, 32, 37, 41, 42,
   49, 70, 90, 102 and 103 from the request. The terminal can always match an
   answer to its question.
2. `EnsureConnected`. If the database is unreachable: trace
   `DATABASE UNAVAILABLE`, answer `91`.
3. `TouchTerminal`: set `terminals.last_seen_at = now()` for field 41 (its own
   small transaction; unknown IDs simply update nothing).
4. **The gates** (`CheckGates`), for everything except 0800:
   - read `bank_parameters` into `SysState.Ctx.Params`;
   - **not installed**: while `BANK_STATUS` is not `OPEN`, only 0600 codes
     900000 (install), 909000 (scrap) and 992000 (status) are served;
     everything else is `91`;
   - **who is asking**: a `SES=` token in field 48 is looked up
     (`ResolveSession`: SHA-256 of the token, not signed off, used within
     60 minutes, operator ACTIVE), and its operator and role go into
     `Ctx`. A `CONSOLE`-class terminal without a session gets `63`, except
     for sign-on (990000) and, on a NEW bank, administration;
   - **role**: `RoleAllows(role, MTI, code)`; refused with `63`;
   - **payment switch**: while `AUTHORIZATION = STOPPED`, 0200 and 0220 get
     `91`. Reversals are not stopped.
5. Route by MTI: `0800` network, `0200`/`0220` financial, `0400` reversal,
   `0600` admin; anything else is `EDecline(12)`.
6. Errors:
   - `EDecline(code)`: a business refusal. Roll back, trace `DECLINE code: why`,
     answer with that code.
   - any other exception: a bug or infrastructure failure. Trace
     `SYSTEM ERROR`, log it, **drop the database connection**, answer `96`.
7. **Audit**: every 0600 except status, and every request made under an
   operator session, gets one `audit_log` row (`WriteAudit`): operator,
   terminal, MTI, processing code, action name, the masked request detail
   (field 48 without the session token, amounts, accounts) and the last trace
   line, approved or not.

### 5.3 Financial requests (`HandleFinancial`)

**Pre-checks** (before any database work):

- Fields 3, 7, 11, 37 and 41 must be present, else `30`.
- `Key = terminal ID + ':' + RRN`, for example `POS00003:251217000042`.
- **Idempotency, `TryReplay`.** Look up `transactions.idempotency_key = Key`.
  - Not found: continue.
  - Found, same processing code and amount: answer with the stored response
    code and auth code, trace `DUPLICATE ... replaying original response`,
    and stop. Nothing is posted again, even if the first attempt was declined.
  - Found, different processing code or amount: answer `94` (duplicate
    transmission). Someone reused an RRN for a different request.

**Validation** (inside one database transaction):

| Check | Response |
|---|---|
| field 49 present and not `977` (BAM) | `12` |
| amount ≤ 0 (except balance inquiry) | `13` |
| `0220` advice for anything but a purchase | `12` |
| terminal unknown, not ACTIVE, or its class may not send this processing code | `58` |

Which terminal class may send what (`ClassAllowed` in `authorize.pas`):

| Processing code | POS | TELLER | ONLINE | BACKOFFICE |
|---|:-:|:-:|:-:|:-:|
| `00xxxx` purchase | ✓ | | | |
| `01xxxx` cash withdrawal, `21xxxx` cash deposit | | ✓ | | |
| `31xxxx` balance inquiry | ✓ | ✓ | ✓ | ✓ |
| `40xxxx` transfer | | ✓ | ✓ | ✓ |
| `9xxxxx` admin (0600) | | | | ✓ |

**Who pays whom.** Each type resolves a debit side and a credit side:

| Type | Debit (money leaves) | Credit (money arrives) | Funds checked on |
|---|---|---|---|
| PURCHASE | cardholder's account (card from field 2 PAN, or `UID=` in field 48) | the terminal's merchant settlement account | cardholder |
| CASH_WITHDRAWAL | customer account in field 102 | GL `10001` cash in vault | customer |
| CASH_DEPOSIT | GL `10001` cash in vault | customer account in field 103 | nobody (GL may go negative) |
| TRANSFER | account in field 102 | account in field 103 | source, unless it is a GL account |
| BALANCE_INQUIRY | none | none | none |

Further checks along the way:

- **Card** (`RequireCardUsable`): not found `14`; BLOCKED `62`; LOST `41`;
  STOLEN `43`; EXPIRED status, or expiry `YYMM` before the current month, `54`;
  any other non-ACTIVE status `14`.
- **Account** (`RequireAccountUsable`): not found `52`; not ACTIVE `78`.
- **GL guard** (`RequireCustomerAccountOrPrivileged`): naming a GL account in
  field 102/103 is allowed only from TELLER and BACKOFFICE terminals, else
  `57`. This is what stops a customer channel from paying itself out of the
  bank's capital account.
- Source and destination the same account: `12`.

**Posting**:

1. `InsertTransaction(... status 'POSTED', response '00', random 6-digit auth
   code ...)`. The transaction row is written *first* because ledger entries
   reference it by foreign key.
2. `FPosting.Post(TxId, [Leg(debit, -amount), Leg(credit, +amount)], businessDate,
   EnforceFunds = not offline)`, described in [§5.4](#54-the-posting-engine-ledgerpostingpas).
3. Read back the auth code into field 38; put the customer-side balance in
   field 54 (`SetBalanceField`).
4. `COMMIT`. At this moment PostgreSQL runs the deferred trigger that re-checks
   the legs sum to zero ([§6.2](#62-guards-triggers)).

**Balance inquiry** is the exception: it writes a POSTED transaction row with
amount 0 and no ledger legs (so it is still on record and still idempotent),
fills field 54 and commits.

**Declines.** Any `EDecline` inside the block rolls the whole transaction back,
clears fields 38 and 54, then `RecordRejected` writes a REJECTED transaction row
in a *new* transaction: response code, the accounts and card if known, and the
narrative `DECLINED: <reason>`. Declines stay on file forever, and a re-sent
declined request is answered from that row.

### 5.4 The posting engine (`ledger/posting.pas`)

The only code in the bank that inserts into `ledger_entries`. It runs inside the
caller's transaction and never commits.

1. **Balanced?** Sum the legs. Not zero raises an internal error (→ `96`). The
   database checks it again at commit.
2. **Sort legs by `account_id`.** Every posting locks rows in the same global
   order, so two postings can never wait on each other in a cycle (deadlock).
3. **Lock and check**, per leg: `SELECT posted_balance, allow_negative,
   account_number FROM account_balances JOIN accounts ... FOR UPDATE OF b`.
   New balance = current + leg. If funds are enforced, the leg is a debit, the
   new balance is negative and the account does not allow negatives: raise
   `EDecline(51)` with the balance and the amount in the message.
   If funds are *not* enforced (reversal, offline advice) the trace says
   `FORCED ... goes negative: posted anyway`.
4. **Write**, per leg: insert the ledger entry with `balance_after` (the
   running balance, as printed on a statement) and the business date; update
   the cached balance and `last_entry_id`.

The trace it leaves for a purchase looks like:

```
LOCK BA39777001000000040713 balance=100.00
LOCK BA14777001000000050810 balance=100.00
DEBIT  BA39777001000000040713 -12.50 -> 87.50 (entry 31)
CREDIT BA14777001000000050810 +12.50 -> 112.50 (entry 32)
```

### 5.5 Reversals (`HandleReversal`)

A reversal never deletes or edits anything. It posts a new transaction whose
legs are the mirror image of the original's, then marks the original REVERSED.

1. Fields 11, 37, 41 and 90 are required (`30`).
2. Field 90 identifies the original: `MTI(4) STAN(6) transmission time(10)
   acquirer(11) forwarder(11)`. The CBS uses the first three plus field 41.
3. `Key = terminal ID + ':' + RRN + ':R'`, then `TryReplay`: a reversal sent
   twice is answered from history.
4. Find the original: `transactions WHERE terminal_id, stan, transmission_at,
   mti match ... FOR UPDATE` (locked so two reversals cannot race).

| What it finds | Answer | Posted |
|---|---|---|
| nothing | `25` unable to locate original (no REJECTED row is written) | nothing |
| original already REVERSED | `00` | nothing, trace `ALREADY REVERSED by tx N` |
| original was REJECTED | `00` | nothing: no money moved, so there is nothing to undo |
| field 4 present and ≠ original amount | `13` (partial reversals are not supported) | nothing |
| a POSTED original | `00` + auth code | REVERSAL transaction with mirrored legs (forced: no funds check); original gets `status = REVERSED`, `reversed_by_id` |

Answering `00` for "already reversed" and "was declined" is what makes the
gateway's retries safe: the SAF queue stops as soon as it gets `00` or `25`.

Note the reversal is forced. If Omar spent the money a merchant received, the
reversal still takes it back from the merchant, even into a negative balance:
the money must be returned.

### 5.6 Offline advices (0220)

A `0220` is processed by the same `HandleFinancial` with two differences:
only purchases are accepted, and the posting is **forced** (`EnforceFunds =
False`). The goods already left the shop; the bank must record the sale even
if it overdraws the cardholder. If the amount is above the terminal's
`offline_limit` the trace warns, but the advice is still booked: the limit is
the terminal's rule, enforced at capture time. Rows are stored with
`offline = true`. Because the terminal reserved the RRN when it captured the
sale, uploading the same advice twice is a duplicate, not a second charge.

### 5.7 Network management (0800)

| Field 70 | Meaning | What the CBS does |
|---|---|---|
| `301` | echo | runs `SELECT` on `bank_parameters` and answers `00` with `48 = DB=UP;BUSINESS_DATE=YYYY-MM-DD`. This is the monitor's health check: it proves the CBS *and* its database work. |
| `001` | sign-on | terminal must exist and be ACTIVE (else `58`); sets `signed_on = true` |
| `002` | sign-off | sets `signed_on = false` |

Sign-on is recorded but not yet required before a terminal may transact.

### 5.8 Administrative messages (0600, `transactions/adminops.pas`)

Only BACKOFFICE and CONSOLE terminals pass `RequireTerminalAllowed` for
`9xxxxx` codes. Each operation runs in its own database transaction.

| Code | Operation | Request | Response | Notable rules |
|---|---|---|---|---|
| `910000` | create customer | 48 `FIRST=;LAST=[;BRANCH=]` | 48 `CIF=00000001` | branch must exist and be OPEN; names upper-cased; CIF from `cif_seq`, 8 digits |
| `920000` | open account | 48 `CIF=[;TITLE=]` | 102 account number | customer must be ACTIVE (`57`); number from `account_seq` via `GenerateAccountNumber`; a zero balance row is created with it |
| `930000` | issue card | 102 account; 48 `[UID=;NAME=]` | 2 PAN; 48 `EXPIRY=YYMM` | customer accounts only; UID must be unused; PAN = parameter `CARD_BIN` + sequence + Luhn digit; expiry `CARD_VALIDITY_MONTHS` ahead |
| `940000` | change card status | 2 PAN or 48 `UID=`; 48 `STATUS=;REASON=` | 48 `STATUS=` | statuses ACTIVE, BLOCKED, LOST, STOLEN, CLOSED; only BLOCKED → ACTIVE can be undone (`57` otherwise) |
| `950000` | register terminal | 48 `TID=;CLASS=;MERCHANT=;MERCHANT_NAME=;SETTLEMENT=;OFFLINE_LIMIT=;DESC=` | 48 `TID=` | POS needs a merchant; an unknown merchant ID is created on the fly with its settlement account; default offline limit = parameter `DEFAULT_OFFLINE_LIMIT` |
| `960000` | reconciliation | | 48 `STATUS=OK|BREAK;ACCOUNTS=;ENTRIES=;BREAKS=;LEDGER_TOTAL=` | read-only, see below |
| `970000` | payment tag (`transactions/paytags.pas`) | 48 `[CIF=;]ACTION=SET;ALIAS=[;ACCOUNT=]` or `ACTION=RELEASE` | 48 `ALIAS=;ACCOUNT=[;PREVIOUS=]` | rules in `common/tagnames.pas` (also unit-tested); one ACTIVE tag per customer and per name (partial unique indexes); a released tag is refused to anyone else for 90 days; declines put `REASON=` in 48. Also allowed from CUSTOMER terminals, always for the customer named in `CIF=` |

Transfers to a tag (0200 / 400000 with 48 `TO_ALIAS=`) resolve the tag with
`ResolveTag` inside the posting transaction, so a tag released a moment
earlier can no longer receive. From a CUSTOMER terminal, `CheckAppLimits`
then compares the amount with `P2P_TXN_LIMIT` and, summing that customer's
POSTED app transfers for the business date, with `P2P_DAILY_LIMIT`.

Installation, operators and system control (`system/sysops.pas`):

| Code | Operation | Request (field 48) | Response (field 48) | Notable rules |
|---|---|---|---|---|
| `900000` | install bank | `BANK_NAME;BANK_CODE;COUNTRY;BRANCH_CODE;BRANCH_NAME;BUSINESS_DATE;CARD_BIN;CARD_VALIDITY_MONTHS;CARD_TXN_LIMIT;DEFAULT_OFFLINE_LIMIT;OPR;OPR_NAME;PWD` | `BANK;BRANCH;BANK_STATUS=OPEN;...` | calls `cbs.install_bank(jsonb)`; refused (`12`) unless NEW and empty; database errors come back as the decline reason |
| `909000` | scrap bank | `CONFIRM=<bank name>` | `BANK_STATUS=NEW;JOURNAL_ARCHIVE=` | needs `CBS_DANGER_ZONE=1` (`58` otherwise); calls `cbs.scrap_bank(text)`; then moves the journal files to `scrapped-<time>/` |
| `990000` | sign-on | `OPR;PWD` | `SES;OPR;NAME;ROLE;BANK;BUSINESS_DATE` | bcrypt check via `crypt()`; a failure counts, the fifth revokes; token from `gen_random_bytes(16)`, stored as SHA-256 |
| `991000` | sign-off | `SES` | | sets `ended_at` |
| `992000` | status | | `VERSION;BANK;BRANCH;CARD_BIN;BANK_NAME;BANK_STATUS;BUSINESS_DATE;AUTH;AUTH_REASON;STARTED;UPTIME;REQUESTS;CONNS;SESSIONS;CUSTOMERS;LOG_LEVEL;DANGER_ZONE;DB;PEERS` | not audited (the monitor-style screens poll it) |
| `993000` | terminal control | `TID;ACTION=OPEN\|CLOSE\|DECOMMISSION;REASON` | `TID;STATUS` | CLOSE: ACTIVE → BLOCKED and signed off; OPEN: BLOCKED → ACTIVE; not the sending terminal |
| `994000` | payment switch | `MODE=STOP\|RESUME;REASON` | `AUTH` | stored in `bank_parameters` (survives restarts) |
| `995000` | log level | `LEVEL` | `LOG_LEVEL` | in memory; DEBUG adds `msg_in_fields` and `msg_out_trace` lines |
| `997000` | operators | `ACTION=ADD\|ENABLE\|DISABLE\|ROLE\|PASSWORD;OPR;NAME;ROLE;PWD` | `OPR;ACTION` | ADMIN (or the back-office channel); others only their own PASSWORD; not yourself, not the last active ADMIN |
| `998000` | set parameter | `PARAM;VALUE` | `PARAM;VALUE;BEFORE` | only `CARD_TXN_LIMIT`, `DEFAULT_OFFLINE_LIMIT`, `CARD_VALIDITY_MONTHS` |

Roles (`RoleAllows`): **ADMIN** anything; **OPERATOR** 0200, 0400, 0600
910000-959999 and 993000; **AUDITOR** balance inquiries (0200/31xxxx);
everyone 0800, 960000, 990000-992000 and 997000 (own password). Messages
without a session (terminals, `BACKOFF1`) are governed by terminal class
only. The back-office channel is trusted as an administrator, because its
users passed the back-office login; its audit rows show `(web)`.

Admin messages do not create `transactions` rows (they move no money); their
record is the audit log, the message log and the journal. Financial requests
sent under a session carry the operator in `transactions.operator_id`.

**The card purchase limit.** In `HandleFinancial`, an online purchase
(0200 / 00xxxx) above `CARD_TXN_LIMIT` (when it is not 0) is declined with
`61`. Offline advices are not checked: the terminal already approved them
against its own offline limit.

**Reconciliation** (`reconciliation/recon.pas`) checks two things: every
account's cached balance equals the sum of its ledger entries
(`v_reconciliation.difference = 0`), and all ledger entries in the bank sum to
zero. Each mismatching account is listed in the trace as a `BREAK`. Nothing is
ever corrected automatically.

### 5.9 Logging: three places at once

`LogMessage` (in `network/msglog.pas`) writes every message, in and out, to:

| Sink | Format | Survives | Read it with |
|---|---|---|---|
| stdout | logfmt: `2026-12-17T20:15:03.121Z level=INFO comp=cbs evt=msg_out peer=172.18.0.4:51234 mti=0210 stan=000042 rrn=251217000042 tid=POS00003 rc=00 elapsed_us=2310 tx=70` | as long as Docker keeps logs | `docker compose logs cbs` |
| journal file | fixed-width line, one file per calendar day, `CBS-YYYYMMDD.jnl` | database loss | `tail -f` on the journal volume |
| `message_log` table | decoded fields as JSONB (PAN masked), processing trace, elapsed µs, transaction ID | | back-office Message log, transaction pages, playground |

A journal line (PAN masked, columns fixed):

```
2026-12-17T20:15:03.118Z IN  0200 POS00003 000042 251217000042    f3=000000 f4=000000001250 f7=1217201503 f11=000042 ...
2026-12-17T20:15:03.121Z OUT 0210 POS00003 000042 251217000042 00 f3=000000 f4=000000001250 ... f38=482913 f39=00 ...
```

The table row goes through the second database connection, in its own
transaction, so a rolled-back payment still leaves its log. A failure to log
(database down) is reported as a warning and never fails the request; the
journal and stdout still have it.

### 5.10 From failure to response code

| Where it fails | Code | Transaction row | Connection |
|---|---|---|---|
| bytes don't parse, MTI readable | `30` | none | stays open |
| bytes don't parse, MTI unreadable | (no answer) | none | closed |
| database unreachable | `91` | none | stays open |
| business rule (`EDecline`) | the rule's code | REJECTED row | stays open |
| unexpected exception | `96` | none (rolled back) | stays open; DB connection reset |

---

## 6. The database

### 6.1 Tables in one paragraph each

All tables live in schema `cbs`.

- **`bank`, `branches`, `bank_parameters`**: the institution (code 777, BAM,
  currency 977), its branches (only `001` today), and key/value parameters.
  `BUSINESS_DATE` is the accounting date stamped on every transaction and
  ledger entry. It is set when the database is created; until end of day is
  built it does not move (see [cobol-batch-plan.md](cobol-batch-plan.md)).
- **`customers`**: the CIF (8 digits) and name. A customer belongs to a branch.
- **`accounts`**: customer accounts *and* GL accounts in one table, so every
  ledger leg points at the same kind of row. A check constraint enforces the
  shape: customer accounts have a customer and no GL code; GL accounts have a
  GL code and nature and no customer. `allow_negative` is true only for GL.
- **`account_balances`**: the cached balance per account, plus the last ledger
  entry that moved it. Convenience only; the ledger is the truth.
- **`cards`**: PAN (16, unique), RFID UID (unique, optional), account, name,
  expiry `YYMM`, status with reason and change time.
- **`merchants`**, **`terminals`**: the acquiring side. A merchant settles to
  one account; a POS terminal must belong to a merchant (check constraint).
- **`transactions`**: one row per financial request, approved or not. Key
  columns: `idempotency_key` (unique), `status` (POSTED/REJECTED/REVERSED),
  `response_code`, `auth_code`, `offline`, ISO references (`stan`, `rrn`,
  `transmission_at`, `terminal_id`, `acquirer_id`), the debit and credit
  accounts, the reversal links (`original_transaction_id`, `reversed_by_id`),
  `business_date`, `received_at` and `posted_at`. `terminal_id` is
  deliberately not a foreign key: requests from unknown terminals are recorded too.
- **`ledger_entries`**: append-only. One row per leg: account, signed amount
  (`+` credit, `-` debit, never 0), `balance_after`, `business_date`.
- **`message_log`**: every ISO message in and out of the CBS.
- **`operators`**, **`operator_sessions`**: staff who sign on to the console
  (ID, name, role AUDITOR/OPERATOR/ADMIN, bcrypt `password_hash`, status
  ACTIVE/DISABLED/REVOKED, failed attempts) and their sessions (the token's
  SHA-256, terminal, start, last use, end).
- **`audit_log`**: append-only, one row per administrative or operator
  action (see [§5.2](#52-dispatch-tprocessorhandle)).
- **`payment_aliases`**: the payment tag directory (migration 007): tag,
  customer, the account it pays into, ACTIVE or RELEASED with who and when.
  Rows are never deleted; a released row keeps the tag in quarantine.

Schema `ibank` belongs to the customer channel: `activation_codes`,
`devices`, `sessions` (migration 006) and `payments` (007: one row per
payment a customer approved, with the app's key, the RRN the channel chose,
how it was approved, and the core's answer).

`bank_parameters` keys: `BANK_STATUS` (NEW/OPEN), `BANK_CODE`,
`BRANCH_CODE`, `BUSINESS_DATE`, `CARD_BIN`, `CARD_VALIDITY_MONTHS`,
`CARD_TXN_LIMIT`, `DEFAULT_OFFLINE_LIMIT`, `P2P_TXN_LIMIT`,
`P2P_DAILY_LIMIT`, `AUTHORIZATION` (OPEN/STOPPED), `AUTHORIZATION_REASON`.

Money is `bigint` minor units everywhere (12.50 BAM = `1250`).

### 6.2 Guards (triggers)

From `002_ledger_guards.sql`:

| Guard | Mechanism | Effect |
|---|---|---|
| ledger is append-only | `BEFORE UPDATE OR DELETE` and `BEFORE TRUNCATE` triggers on `ledger_entries` | error `P0001` |
| transactions are never deleted | `BEFORE DELETE` on `transactions` (status columns may still be updated, for REVERSED) | error `P0001` |
| message log is immutable | `BEFORE UPDATE OR DELETE` on `message_log` | error `P0001` |
| audit log is append-only | `BEFORE UPDATE OR DELETE` and `BEFORE TRUNCATE` on `audit_log` (005) | error `P0001` |
| every transaction balances | `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED` on `ledger_entries` insert | at `COMMIT`, sums the transaction's legs; non-zero fails the whole commit with `P0002` |

The deferred trigger is the database's own copy of the posting engine's first
check. If a code change ever produced unbalanced legs, the payment would fail
with `96` instead of corrupting the books.

### 6.3 Roles and grants

| | `pbos_owner` | `pbos_cbs` | `pbos_backoffice` |
|---|---|---|---|
| used by | migrations only | the CBS | the back-office |
| SELECT | all | all | all |
| INSERT | all | customers, accounts, balances, cards, merchants, terminals, transactions, ledger entries, message log | none |
| UPDATE | all | only listed columns: balances; status columns of customers, accounts, cards, terminals; `status`, `reversed_by_id` of transactions; `bank_parameters.value` | none |
| DELETE | all | none, anywhere | none |

`pbos_cbs` also inserts operators, sessions and audit rows, may update
operator status, role, password hash and counters, and is the only role that
may **execute** the two `SECURITY DEFINER` functions from 005. Those are the
only code that rewrites static data:

- `install_bank(jsonb)`: refuses unless `BANK_STATUS = NEW` and there are no
  customers, transactions or merchants; replaces the default bank, branch,
  chart of accounts and channels with the given ones; sets the parameters;
  creates the first ADMIN with `crypt(pwd, gen_salt('bf'))`.
- `scrap_bank(text)`: refuses unless the text equals the bank's name;
  switches off the two `TRUNCATE` guards **inside its own transaction**,
  truncates every table, restarts the sequences, switches the guards back on
  and re-seeds the default NEW bank (`seed_default_bank()`).

The back-office can read operators except the `password_hash` column.

This is the single-writer rule made physical ([adr/0004](adr/0004-single-writer-cbs.md)):
even a compromised back-office cannot move money except by asking the CBS.

### 6.4 Views

| View | Used by | What |
|---|---|---|
| `v_reconciliation` | CBS 960000, overview, account page | cached vs ledger balance per account, and the difference |
| `v_trial_balance` | overview | ledger total per nature (customer accounts count as LIABILITY) |
| `v_account_overview` | back-office everywhere | account + owner + cached balance |
| `v_ibank_*` | the ibank channel only | the logged-in customer's rows (filtered on the setting `ibank.cif`): customer, accounts, cards, activity (with the other side's tag), declined payments, own tag, recent payees |
| `ibank_find_payee(tag)` | the ibank channel only | a `SECURITY DEFINER` function, not a view: one exact tag → first and last name, never the account; the only way the channel reads the directory |

### 6.5 Identifiers

| Identifier | Shape | Generated by |
|---|---|---|
| CIF | `00000001` | `cif_seq`, in SQL |
| account number | `BA kk 777 001 ssssssss cc`, 20 characters, two MOD 97-10 check-digit layers | `accounts/accountnumbers.pas` from `account_seq` |
| GL account | `GL` + 5-digit GL code + branch, e.g. `GL10001001` | static data (installation) |
| PAN | BIN (`777001` by default) + 9-digit sequence + Luhn digit | `accounts/cardnumbers.pas` from `card_seq` |
| session token | 32 hex characters (128 random bits); only its SHA-256 is stored | `gen_random_bytes` at sign-on |
| terminal ID | 8 characters, chosen by staff | |
| idempotency key | `TID:RRN`, reversals `TID:RRN:R` | the processor |

---

## 7. Inside the gateway

[`gateway/src/main.ts`](../gateway/src/main.ts) is the bank's front door for
terminals. It deliberately decides nothing about money.

### 7.1 A terminal message, step by step

For each frame from a terminal socket (`handleTerminalMessage`), recording a
**hop** with a millisecond offset at each step:

1. `TERMINAL -> GATEWAY`: bytes received.
2. Parse. A failure answers `30` if the MTI is readable, otherwise closes the socket.
3. **Channel policy**: only `0200`, `0220`, `0400` and `0800` are allowed on
   the terminal channel. Anything else (for example a `0600` admin message) is
   answered `58` by the gateway itself and never reaches the core.
4. **Acquirer stamp**: field 32 is overwritten with `GATEWAY_ACQUIRER_ID`
   (default `1`), so the CBS always knows which channel a request came through.
   (The back-office's own messages carry `2`.)
5. If the CBS link is down: answer `91` immediately.
6. `GATEWAY -> CBS`: forward and wait up to `CBS_TIMEOUT_MS` (5 s).
7. `CBS -> GATEWAY`: pass the answer back unchanged.
8. `GATEWAY -> TERMINAL`; remember the exchange (ring buffer of 500), count it
   by MTI and response code, and add the CBS round trip to the latency histogram.

### 7.2 Timeouts and store-and-forward (SAF)

The dangerous case is a request the CBS may have processed but whose answer
never arrived. The gateway cannot know whether money moved, so:

1. it answers the terminal `91`, and
2. if the request was a `0200` that can move money (anything but a `31xxxx`
   balance inquiry), it builds a **timeout reversal** (`0400`, field 90 pointing
   at the original, same RRN) and puts it in the SAF queue.

The queue is drained every second:

```
pending ──send──▶ rc 00 (reversed, or nothing to reverse) ──▶ done
   │              rc 25 (original never reached the CBS)   ──▶ done
   │              other rc / timeout / link down ──▶ retry later
   │                 backoff: 1 s, then 2, 4, 8, 16, 32, 60, 60 ... s
   └── after 20 attempts ──▶ gave_up   (an operator must reverse it by hand)
```

The reversal carries the gateway's own STAN but the original's terminal ID and
RRN, so the CBS stores it under `TID:RRN:R` and replays its answer on a retry.

### 7.3 Chaos switches

With `GATEWAY_CHAOS=1`, `POST /api/chaos` accepts:

- `dropCbsResponses: n` (0 to 10): the next *n* `0200` answers from the CBS are
  thrown away after they arrive, which produces exactly the lost-response case.
- `extraLatencyMs: n` (0 to 30 000): delay before forwarding. Above 5 000 it
  causes a real timeout (and the CBS still processes the request afterwards).

### 7.4 HTTP API (port 8080, internal)

| Endpoint | Returns |
|---|---|
| `GET /health` | 200 `UP` if the CBS link is connected, else 503 `DEGRADED` |
| `GET /api/status` | configuration, CBS link stats, connected terminals, counters, average latency, the SAF queue, chaos state |
| `GET /api/exchanges?limit=&terminal=` | recent exchanges with request/response fields and hops |
| `GET /metrics` | Prometheus text: `pbos_gateway_up`, `pbos_gateway_cbs_link_up`, `pbos_gateway_messages_total{mti,rc}`, `pbos_gateway_cbs_latency_ms` (histogram), `pbos_gateway_cbs_timeouts_total`, `pbos_gateway_saf_pending`, `pbos_gateway_terminal_connections` |
| `POST /api/chaos` | see above; 403 unless enabled |

TLS: set `GATEWAY_TLS_CERT` and `GATEWAY_TLS_KEY` and port 5000 accepts only TLS.

---

## 8. Inside the back-office

### 8.1 Login

HTTP basic auth on every route (`BACKOFFICE_USER`, default `admin`, and
`BACKOFFICE_PASSWORD`), compared in constant time. If no password is
configured, the app serves only requests from localhost.

### 8.2 Reading versus changing

| | Reading | Changing |
|---|---|---|
| how | SQL through the `pbos_backoffice` pool | an ISO 8583 message to the CBS |
| routes | `/api/bank/*`, most of `/api/monitor` | `/api/ops/*`, the playground |
| can it corrupt the books? | no: SELECT only | no: the CBS validates it like any terminal request |

**Which channel each operation uses**, so you know what the CBS sees:

| Operation | Message | Sent as terminal (class) | Path |
|---|---|---|---|
| new customer, open account, issue card, card status, register terminal, reconciliation | `0600` / `9x0000` | `BACKOFF1` (BACKOFFICE) | direct to CBS |
| cash deposit / withdrawal, balance inquiry | `0200` / `21`, `01`, `31` | `TELLER01` (TELLER) | direct to CBS |
| transfer involving a GL account | `0200` / `40` | `BACKOFF1` | direct to CBS |
| transfer between customers | `0200` / `40` | `WEB00001` (ONLINE) | direct to CBS |
| operator reversal (Reverse button) | `0400` | the *original* terminal ID, acquirer `2` | direct to CBS |
| everything in the playground | as a POS would | the chosen POS terminal, acquirer stamped `1` by the gateway | through the gateway's terminal channel |

### 8.3 `call()`: how a response gets its explanation

`core.ts` wraps every message send so the UI can show *why*, not just *what*:

1. send through the CBS link or the gateway link;
2. read the CBS's processing trace, elapsed time and transaction ID from
   `message_log` (the latest OUT row with the same STAN and terminal);
3. for gateway sends, fetch the hop timeline from the gateway's
   `/api/exchanges` and match it by STAN;
4. return all of it, plus the raw request and response bytes. The UI's
   exchange view shows these as four tabs: **Fields**, **CBS trace**,
   **Gateway hops**, **Wire**.

### 8.4 The playground's virtual terminal

- Each POS terminal ID gets one persistent `Sender` (with its own STAN counter),
  as a real device would have.
- **PAY / BALANCE / SIGN ON / ECHO** build messages with `messages.*` and send
  them through the gateway link, so the real terminal path is exercised.
- **RESEND** unpacks the last raw request and sends the identical bytes.
- **VOID** builds a `0400` from the last purchase's fields 11, 7, 37, 3 and 4.
- **Offline mode**: each sale calls `/api/playground/capture`, which reserves a
  STAN and RRN *at capture time*. Upload later sends a `0220` with that RRN,
  so uploading the same queue twice is caught as a duplicate.
- **Seed** creates the demo bank entirely through CBS messages (customers,
  accounts, cards, 100.00 from `GL30001001` each, merchant `DINNERTABLE` and
  terminal `POS00003` settling to Adnan, a 20.00 teller deposit for Emir). It
  refuses to run twice (it checks whether `POS00003` exists).
- **Scenarios** are scripted sequences of real messages with explanations; the
  timeout scenario flips the chaos switch, buys, waits 2.5 s and reads the SAF
  queue.

### 8.5 The monitor

`GET /api/monitor` runs three independent checks in parallel, so one failure
never hides another:

| Box | Check | DOWN / DEGRADED when |
|---|---|---|
| CBS | a real `0800` echo over the back-office's link, 3 s timeout | no link or no answer: DOWN; echo answers non-`00` (database problem): DEGRADED |
| Gateway | `GET /api/status` | unreachable: DOWN; its CBS link down: DEGRADED |
| PostgreSQL | lists `pg_stat_activity` rows whose application name starts with `pbos` | query fails: DOWN |

It adds the per-minute message flow (30 min), response codes (24 h), traffic
by channel with average time inside the CBS, and the terminals table. The page
polls every 3 seconds.

---

## 9. Walkthroughs: four requests, end to end

### 9.1 A purchase from the playground

Omar's card, terminal `POS00003`, 12.50 BAM:

| # | Where | What happens | Written |
|---|---|---|---|
| 1 | browser | PAY → `POST /api/playground/send {action: purchase}` | |
| 2 | back-office | `messages.purchase`: MTI 0200, 3 `000000`, 4 `000000001250`, 7, 11, 12, 13, 37, 41 `POS00003`, 42 `DINNERTABLE`, 48 `UID=…`, 49 `977` | |
| 3 | back-office → gateway | framed bytes on the playground's terminal link | |
| 4 | gateway | parse, policy ok, stamp 32 = `1`, forward | exchange record started |
| 5 | CBS thread | read frame, take the global lock, unpack | stdout, journal, `message_log` IN |
| 6 | processor | `TouchTerminal`; key `POS00003:<RRN>` not seen | `terminals.last_seen_at` |
| 7 | processor | BEGIN; currency, amount ok; terminal POS and ACTIVE; card by UID ACTIVE, not expired; Omar's account ACTIVE; merchant account ACTIVE | |
| 8 | processor | insert transaction (POSTED, auth code) | `transactions` |
| 9 | posting | lock both balance rows in id order; 100.00 − 12.50 ≥ 0; two ledger legs; update both caches | `ledger_entries` ×2, `account_balances` ×2 |
| 10 | processor | fields 38 and 54; COMMIT; deferred trigger confirms the legs sum to 0 | |
| 11 | CBS thread | pack 0210, log OUT with trace, release the lock, write frame | stdout, journal, `message_log` OUT |
| 12 | gateway | match by `0210:STAN:POS00003`, record hops and latency, reply | metrics |
| 13 | back-office | fetch trace from `message_log`, hops from the gateway; respond | |
| 14 | browser | receipt, exchange view with four tabs | |

### 9.2 The lost response

```
t=0      gateway forwards 0200 (chaos: drop 1)
t≈3 ms   CBS posts and answers 00; the purchase is in the ledger
t≈3 ms   gateway discards the answer, records hop CHAOS, treats it as a timeout
         → terminal receives 91
         → SAF: 0400 for the same RRN queued, first attempt at t+1 s
t≈1 s    SAF sends 0400 → CBS finds the original (POSTED), posts mirror legs,
         marks it REVERSED → 00 → SAF item done
```

Net effect: the customer was told "declined", and after about a second the books
agree with that. The ledger shows both the purchase and its reversal.

Without the chaos switch, the real-world version is a CBS that answers slower
than 5 s, or a link that drops between posting and answering. If the request
never reached the CBS at all, the reversal gets `25` and the queue stops too.

### 9.3 Offline capture and upload

1. Terminal goes offline. Each sale reserves a STAN/RRN locally and prints
   "OFFLINE APPROVED". No money has moved at the bank.
2. Terminal reconnects and uploads each sale as `0220` with its reserved RRN.
3. The CBS checks terminal, card and accounts as usual, then posts **forced**:
   no funds check. An over-limit amount is booked with a `WARN` in the trace.
4. Uploading again replays the stored answers: no double charge.

A card that was blocked between capture and upload is still declined (`62`),
because authorization runs before the forced post. A real terminal would then
need a manual process: the shop is out of the goods and the bank refused the
advice. That is the risk the offline limit caps.

### 9.4 An operator reversal from the transaction page

1. Transactions → a POSTED purchase → **Reverse (0400)**.
2. The back-office reads the original's MTI, STAN, transmission time, RRN,
   terminal and amount, and sends a `0400` *in the name of the original
   terminal* over its direct CBS link.
3. The CBS handles it exactly like the gateway's timeout reversal ([§5.5](#55-reversals-handlereversal)).

---

## 10. Tests

| Suite | Command | What it proves |
|---|---|---|
| Pascal unit tests (28 checks) | `make -C cbs test` (also run during the Docker build) | account numbers and both check-digit layers; Luhn; PAN generation and masking; the codec: classic 0800 bitmap `8220000000000000` + secondary `0400000000000000`, padding, LLVAR, secondary bitmap fields, malformed input rejected; field 48 parsing; passwords and session tokens masked |
| JS codec tests (6) | `npm test` | **the same 0800 packs to the same bytes as the Pascal codec**; round trips; malformed input; frames split across TCP chunks; helpers |
| Type-check | `npm run typecheck` | the TypeScript compiles under `erasableSyntaxOnly` |
| End-to-end, banking (13) | `make e2e` (inside Compose) or `npm run test:e2e` | echo · opening the bank · money entering · purchase by UID with exact ledger legs · idempotent resend · `51` with nothing moved · reversal and double reversal · lost response auto-reversed · channel policy at the gateway · blocked and lost cards · terminal class rules · `30` with the connection kept · reconciliation and zero-sum |
| End-to-end, customer channel (5) | same (the app API part needs `IBANK_URL` and the internal URL and token, which `make e2e` provides) | a CUSTOMER terminal must name the CIF · freeze, `62` at the POS, unfreeze · no touching another customer's card or account (`57`) · a bank block can't be lifted by the customer · the app API: activation code once, weak PIN refused, home, freeze, logout, wrong PIN count, another customer's transaction is `404`, the CSRF header |
| End-to-end, administration (10) | same | status · installation refused once open · console needs a session · operators, wrong password, role enforcement, sign-off · payment switch (`91`, reversal still allowed, resume) · terminal close (`58`) and reopen · card purchase limit (`61`) · five failures revoke, ENABLE restores · a wrong scrap confirmation never scraps |

Both suites first install the bank if it is NEW (`tools/e2e/bank-install.ts`)
and read its identity (bank code, branch, BIN) from the status message, so
they work on any installation. They create their own `E2E…` customers,
terminals and operators and leave them in the database, because the ledger
cannot be cleaned up; the operators they create are disabled at the end. The
console itself was checked by hand in line, batch, one-shot and full-screen
mode (driven through a pseudo-terminal).

---

## 11. Known limitations and sharp edges

Honest list of what is simplified, so nobody mistakes it for production banking:

- **No end of day yet.** `BUSINESS_DATE` stays at the date the database was
  created; every transaction carries it. The plan is in
  [cobol-batch-plan.md](cobol-batch-plan.md).
- **The SAF queue lives in gateway memory.** A gateway restart while a timeout
  reversal is pending loses it, and the customer stays charged. Real SAF queues
  are written to disk before the terminal is answered. Until fixed: after a
  gateway restart, check the transaction list for purchases answered `91` at
  the terminal but POSTED in the bank, and reverse them by hand.
- **Nothing ties a connection to a terminal ID.** A device on the terminal
  channel can put any terminal ID in field 41, and the CBS does not check who
  sent a `0400`. Per-terminal keys and a MAC in field 64 (roadmap) are the fix:
  only the holder of `POS00003`'s key could then speak as `POS00003`.
- **Card expiry uses the wall clock**, not the business date.
- **Sign-on is not enforced** for terminals: a terminal that never signed on
  can still transact. (Operators, on the console, must sign on.)
- **Accounts open in the CBS's configured branch**, not the customer's branch
  (harmless with one branch).
- **No MAC and no PIN.** Field 64 is reserved; a card UID is a bearer token.
  Cheap RFID UIDs can be cloned ([pos-integration.md §11](pos-integration.md#11-security)).
- **PANs are stored in clear** for learning (masked in every log).
- **One currency, one branch, no fees**; one limit (card purchases) besides
  the offline limit.
- **The web back-office has one shared login** (basic auth) and acts as an
  administrator; only the console has named operators. No maker-checker yet
  (a second person approving sensitive actions): that is phase C3.
- **Operator session tokens travel in clear** inside the Docker network, as
  everything on port 7000 does. The console's role checks for *inquiries*
  are not enforced by the core (they read the database directly through the
  read-only role); actions always are.

The [roadmap](roadmap.md) orders the fixes.

---

## 12. How to extend it

**A new financial transaction type** (say `50xxxx`, bill payment):

1. Add it to `processingCodes` in `spec/iso8583/codes.json`.
2. Give it a name in `TxTypeName` and a case in `HandleFinancial` that picks
   the debit and credit accounts.
3. Decide which terminal classes may send it in `ClassAllowed`.
4. Add a builder to `libs/iso8583/src/messages.ts`.
5. Add an e2e test that checks the exact ledger legs.

**A new ISO field**: add it to `fields.json` (type, length, prefix). Both
codecs pick it up at startup. If the CBS should echo it, add it to
`EchoFields`.

**A new admin operation**: a procedure in `adminops.pas`, a case in
`HandleAdmin`, a constant in `ADMIN`, a route in `routes/ops.ts`, a form in
`pages/operations.js`.

**A schema change**: a new `db/migrations/005_*.sql`. Never edit an applied
file. Grant the CBS only the columns it needs to write in the same migration.

**Rules that must survive any change:**

1. Only `posting.pas` writes `ledger_entries`.
2. Only the CBS writes the database.
3. Every request that can move money is idempotent on `TID:RRN`.
4. Nothing financial is ever updated in place or deleted; correct by posting.
5. Every decline has an ISO response code and leaves a record.
