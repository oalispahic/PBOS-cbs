# Architecture

This is the implemented version of the original design notes ("Miniature
Bank / CBS Architecture"). Where the implementation chose differently, the
reason is recorded in [adr/](adr/). For the step-by-step version, with every
check, table and failure path, see [internals.md](internals.md).

## 1. Layers

```
PRESENTATION   Cardputer POS (C, later) · PBOS app for customers (PWA) · Back-office web app · Operator console (marex)
INTEGRATION    Gateway: terminal channel (ISO 8583 / TCP + TLS), SOAP service channel (later)
CORE BANKING   CBS (Free Pascal): the bank
PERSISTENCE    PostgreSQL: ledger, transactions, static data, message log
```

| Component | Owns | Must never |
|---|---|---|
| **CBS** `cbs/` | Validation, authorization, posting, reversals, reconciliation, idempotency, the journal | Trust a caller's opinion about whether a payment is valid |
| **Operator console** `cbs/src/console/` | Transaction codes for staff on the server: inquiries (read-only database role), every change as an ISO 8583 message under a signed-on operator, full-screen mode ([console.md](console.md)) | Write to the database, or decide anything the CBS should decide |
| **Customer channel** `ibank/` | The PBOS app (installable web app) and its API: activation codes, device-bound PIN login, sessions; card actions as ISO 8583 from terminal IBANK001; reads through customer-only views ([customer-app.md](customer-app.md)) | Write financial data; show one customer another's rows |
| **Gateway** `gateway/` | Terminal connections, channel policy, acquirer stamping, timeouts, timeout reversals (SAF), metrics | Decide whether a payment is valid; touch the database |
| **Back-office** `backoffice/` | Staff UI, read-only reporting, turning staff actions into ISO messages, monitoring, the playground | Write to the database (its role is SELECT-only) |
| **PostgreSQL** | Durable state and the last line of defence (append-only ledger, must-balance trigger) | Be written to by anything except the CBS |

**Single writer.** Only the `pbos_cbs` database role may insert or update
financial data, and it has no `DELETE` at all. The back-office changes things
the same way a terminal does: by sending the CBS a message. See
[adr/0004](adr/0004-single-writer-cbs.md).

## 2. The life of a purchase

Omar taps his card on terminal `POS00003` for 12.50 BAM:

```
Cardputer        Gateway                         CBS                                  PostgreSQL
   │ 0200 ──────────▶│ parse, policy check           │                                     │
   │                 │ stamp field 32 (acquirer)     │                                     │
   │                 │ start timer ─── 0200 ────────▶│ journal + message_log (IN)          │
   │                 │                               │ idempotency: key POS00003:RRN seen? ─▶│
   │                 │                               │ terminal: exists, ACTIVE, class POS ─▶│
   │                 │                               │ card by UID: ACTIVE, not expired ───▶│
   │                 │                               │ accounts: cardholder + merchant ────▶│
   │                 │                               │ BEGIN                               │
   │                 │                               │ INSERT transactions (POSTED) ───────▶│
   │                 │                               │ lock balances FOR UPDATE ──────────▶│
   │                 │                               │ funds check (87.50 >= 0)            │
   │                 │                               │ INSERT 2 ledger legs, UPDATE cache ─▶│
   │                 │                               │ COMMIT ─────────── deferred check: legs sum to 0
   │                 │◀──────── 0210 rc=00 ──────────│ journal + message_log (OUT + trace) │
   │◀──── 0210 ──────│ record hops & latency         │                                     │
   │ print receipt   │                               │                                     │
```

The ledger after it:

```
TX 70 | BA39777001...0713 (Omar)          -12.50   balance after  87.50
TX 70 | BA39777001...0810 (Adnan, merchant) +12.50   balance after 112.50
                                           ──────
                                             0.00
```

## 3. Data model

```
bank ─┬─ branches ─┬─ customers (CIF) ── accounts (IBAN-shaped) ── cards (PAN, RFID UID)
      │            ├─ accounts, class GL (chart of accounts)
      │            └─ terminals (TELLER, BACKOFFICE, ONLINE)
      └─ merchants ── terminals (POS) ;  merchant ──settles to──▶ a customer account

transactions ──< ledger_entries >── accounts ── account_balances (cache)
message_log  (every ISO message in/out, decoded, PAN masked, with the CBS processing trace)
bank_parameters (BUSINESS_DATE, ...)
```

Schema: [`db/migrations/001_core_schema.sql`](../db/migrations/001_core_schema.sql).

Conventions:

- **Money is `BIGINT` minor units** (fening). 12.50 BAM is `1250`, on the wire
  `000000001250`. No floating point anywhere.
- **Sign convention:** ledger amount `+` = credit, `-` = debit, so a customer
  balance is simply `SUM(amount)`. Asset GL accounts (cash in vault) therefore
  run negative; the dashboard labels them by nature.
- **Surrogate keys stay inside.** Outside the database the bank speaks in CIF,
  account numbers and PANs, never in `account_id`.

## 4. Invariants, and who enforces them

| Invariant | CBS | Database |
|---|---|---|
| A transaction's legs sum to zero | posting engine refuses | deferred constraint trigger fails the `COMMIT` |
| The ledger is never edited or deleted | no such code path | triggers block `UPDATE`/`DELETE`/`TRUNCATE`; role has no `DELETE` |
| Customer accounts never go below zero (online) | funds check under row lock | `allow_negative` flag |
| A request is processed at most once | idempotency key replay | `UNIQUE (idempotency_key)` |
| Cached balance = ledger sum | updated in the same transaction | `v_reconciliation`; 0600/960000 reports breaks |
| The whole bank sums to zero | | `v_trial_balance`, reconciliation |

Enforcing the important rules twice ("defense in depth") means a bug in one
layer shows up as a refused transaction, never as wrong money.

## 5. Transaction states

```
online 0200:   RECEIVED ─▶ VALIDATING ─▶ AUTHORIZED ─▶ POSTED ─(0400)─▶ REVERSED
                    │            │             │
                    └────────────┴─────────────┴──▶ REJECTED  (record kept, with response code)

offline 0220:  OFFLINE_CAPTURED (on the terminal) ─▶ uploaded ─▶ POSTED (forced: no funds check)
```

The table stores the final state; the intermediate steps are visible in the
CBS processing trace (`message_log.processing_trace`, the "CBS trace" tab).
Nothing is deleted: a reversal is a new transaction with mirror-image legs
that points at the original (`original_transaction_id` / `reversed_by_id`).

## 6. Failure handling

| What breaks | What the terminal sees | What the bank does |
|---|---|---|
| Malformed message | `30` format error | logged as UNPARSEABLE in journal and message log |
| Unknown/blocked terminal | `58` | REJECTED record |
| Card blocked / lost / stolen / expired | `62` / `41` / `43` / `54` | REJECTED record |
| Insufficient funds | `51` | rolled back, REJECTED record |
| Same request sent twice | the original answer, again | replayed from the transactions table, nothing posted |
| CBS answers but the answer is lost | `91` after the gateway timeout | gateway queues a timeout reversal (0400) in store-and-forward and retries until acknowledged |
| CBS down | `91` immediately | gateway does not forward; monitor shows CBS DOWN |
| Database down | `91` | CBS stays up, answers 91, reconnects by itself; echo reports it |
| CBS crashes mid-posting | `91` (timeout) | PostgreSQL rolls back the open transaction: nothing half-posted; timeout reversal finds nothing (`25`) |

## 7. Concurrency

The CBS processes **one message at a time** (a global lock around the
processor). With a handful of transactions per minute this costs nothing and
removes every race between payments. Balance rows are still locked with
`SELECT ... FOR UPDATE` in account order, so the posting engine stays correct
if processing is ever parallelised. See [adr/0005](adr/0005-serial-processing.md).

## 8. Observability

| Where | What |
|---|---|
| stdout of every component | `logfmt` lines: `ts level=INFO comp=cbs evt=msg_out rc=00 elapsed_us=...` |
| CBS journal (`/var/lib/pbos/journal/CBS-YYYYMMDD.jnl`) | fixed-width line per message, independent of the database |
| `message_log` table | decoded fields + processing trace per message |
| Gateway `/api/status`, `/api/exchanges`, `/metrics` | link state, hop timings, SAF queue, Prometheus counters and latency histogram |
| Back-office **System monitor** | all of the above on one screen, with a component map |

## 9. Security notes

- Ports: only the terminal channel (5000) is published to the LAN; the
  back-office binds to localhost; CBS and gateway HTTP stay on the internal
  Docker network. See [operations.md](operations.md).
- Database roles follow least privilege (003_roles_and_grants.sql).
- PANs are masked to first 6 / last 4 in every log. They are stored in clear in
  `cards.pan` for learning purposes; a real issuer must encrypt or tokenize
  them (PCI DSS).
- Terminal message authentication (MAC, field 64) and TLS on the terminal
  channel are specified but off by default; turn TLS on before a terminal
  connects over anything but your own LAN.
