# POS terminal integration (Cardputer)

How a terminal talks to MAREX. Written for the M5Stack Cardputer revision
built on a Raspberry Pi compute module running Debian trixie, but anything
that speaks the protocol below can be a terminal. The back-office Playground
is a working software terminal: when in doubt, do what it does and compare
the bytes (Playground → result → **Wire**).

Message format: [iso8583.md](iso8583.md). Reference implementation of every
message: [`libs/iso8583/src/messages.ts`](../libs/iso8583/src/messages.ts).

## 1. What the terminal is responsible for

The bank decides whether a payment is valid. The terminal is responsible for
everything the bank *cannot* see:

- reading the card and building a correct request
- never losing a sale it has told the customer was approved
- never charging twice (same RRN when resending)
- reversing a sale whose outcome it does not know
- staying within its offline limit when disconnected
- surviving power loss at any instruction

## 2. Suggested stack

| Concern | Choice |
|---|---|
| Language | C (C11), single binary, `systemd` service with `Restart=always` |
| Card reader | PN532: `libnfc` (I2C/UART/SPI). RC522: SPI driver (e.g. via `spidev`) |
| Local storage | SQLite in WAL mode, `synchronous=FULL` |
| Network | POSIX sockets + OpenSSL (TLS 1.2+), CA certificate pinned |
| Printer | ESC/POS thermal printer over UART or USB |
| Config | `/etc/pbos-pos.conf`, keys in `/etc/pbos-pos/` mode 0600 |

```ini
# /etc/pbos-pos.conf
terminal_id   = POS00003         ; field 41, registered in the back-office
merchant_id   = DINNERTABLE      ; field 42
gateway_host  = 192.168.1.10
gateway_port  = 5000
tls_ca        = /etc/pbos-pos/ca.crt
response_timeout_ms = 10000      ; longer than the gateway's CBS timeout (5000)
offline_limit = 2000             ; minor units, per sale; must match the bank's setting
offline_total_limit = 5000       ; total offline exposure before refusing
```

Register the terminal first: back-office → Operations → Register POS terminal.
An unregistered TID gets `58` for everything.

## 3. Connection lifecycle

```
          boot
            │  recover unfinished work (section 8)
            ▼
  ┌──── CONNECTING ◀───────────── backoff 1s, 2s, 4s ... 30s ─┐
  │         │ TCP + TLS up                                     │
  │         ▼                                                  │
  │     SIGNING ON ── 0800 / 70=001 ──▶ 0810 rc=00             │
  │         │                                                  │
  │         ▼                                                  │
  │      ONLINE ── idle 60 s ──▶ 0800 / 70=301 echo            │
  │         │  link lost, or 3 consecutive 91 / timeouts       │
  │         ▼                                                  │
  └───▶  OFFLINE ── capture sales locally ── link back ──▶ SYNCHRONIZING
                                                   │ upload 0220s in order,
                                                   │ then pending reversals
                                                   ▼
                                                 ONLINE
```

## 4. Counters and identifiers

- **STAN** (field 11): persist it in SQLite and increment it *in the same
  database transaction* that records the outgoing request. Never reuse one
  within a day.
- **RRN** (field 37): `YYMMDD` + STAN, assigned when the sale is created.
  A resend of the same sale uses the **same RRN and the same bytes**.
- **Field 7**: UTC; keep the clock right with NTP (`systemd-timesyncd`).
- Do not send field 32: the gateway sets it.

## 5. Online purchase

1. Read the card UID. Normalise to upper-case hex (`04A1B2C3`).
2. `BEGIN`; allocate STAN, RRN; insert the sale as `PENDING` with the exact
   request bytes; `COMMIT`. Only then send.
3. Send `0200 / 000000` with `48 = UID=<uid>` (or field 2 when cards carry a PAN).
4. Wait up to `response_timeout_ms`, matching on MTI 0210 + STAN + TID.
5. Act on field 39:

| Response | Terminal does |
|---|---|
| `00` | mark `APPROVED`, store auth code (38) and balance (54), print receipt |
| `51 54 57 58 62 14 41 43 78 12 13 30` | mark `DECLINED`, show the text from `codes.json`, print a decline slip |
| `91 96` | mark `DECLINED`; count toward going OFFLINE |
| no answer | mark `REVERSAL_PENDING`, show "NOT APPROVED", queue a **0400** (section 7) |

The customer must never walk away believing an unknown outcome was approved.

## 6. Offline capture

When OFFLINE:

1. Refuse any sale above `offline_limit`, or that would take the total of
   un-uploaded sales above `offline_total_limit`.
2. Refuse cards on the local blocked list (see section 10).
3. Insert the sale as `OFFLINE_CAPTURED` with STAN and RRN, then print the
   receipt with **OFFLINE APPROVED** in double-height letters.

When the link returns (SYNCHRONIZING), send each captured sale as
**0220 / 000000**, oldest first, with its original RRN. Outcomes:

| Response | Meaning | Terminal does |
|---|---|---|
| `00` | booked (forced post: it may have overdrawn the customer) | `UPLOADED` |
| `00` again on a re-upload | duplicate recognised, nothing booked twice | `UPLOADED` |
| anything else (e.g. `62`, `14`) | the bank refuses it: card blocked or unknown | `CONFLICT`: keep it, show it, report it to the merchant |

The bank books an advice even without funds, which is why the offline limit
exists. Advices above the terminal's limit are booked and flagged in the CBS
trace.

## 7. Reversals the terminal sends

Send **0400** for a sale in `REVERSAL_PENDING` (timeout) or when the cashier
voids the last sale:

- field 41 = this terminal, field 11 = a **new** STAN, field 37 = the original RRN
- field 90 = original MTI(4) + original STAN(6) + original field 7(10) + `00000000000` + `00000000000`
- fields 3 and 4 as in the original

Retry every 10 s, then with backoff, until the answer is `00` (reversed, or
already reversed, or the original was declined) or `25` (the bank never saw
the original). Both mean "done". The gateway also reverses on its own
timeouts; two reversals of one sale are harmless.

## 8. Power loss and restart

On boot, before going ONLINE:

- `PENDING` (sent, no answer recorded): treat as a timeout → `REVERSAL_PENDING`.
- `REVERSAL_PENDING`: keep sending.
- `OFFLINE_CAPTURED`: keep for upload.

Write the state change to SQLite **before** each step it describes (before
sending, before printing). With WAL and `synchronous=FULL` a power cut can lose
the last action, never corrupt the queue.

## 9. Local database (suggested)

```sql
CREATE TABLE sales (
  rrn           TEXT PRIMARY KEY,           -- YYMMDDnnnnnn
  stan          TEXT NOT NULL,
  mti           TEXT NOT NULL,              -- 0200 or 0220
  amount        INTEGER NOT NULL,           -- minor units
  card_uid      TEXT,
  transmitted   TEXT,                       -- field 7 as sent
  state         TEXT NOT NULL,              -- PENDING APPROVED DECLINED OFFLINE_CAPTURED UPLOADED CONFLICT REVERSAL_PENDING REVERSED
  response_code TEXT,
  auth_code     TEXT,
  request_raw   BLOB,                       -- exact bytes, for resends
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);  -- 'stan'
CREATE TABLE blocked_cards (uid TEXT PRIMARY KEY, status TEXT, synced_at TEXT);
```

## 10. Card status (hot list)

Blocked, lost and stolen cards must be refused even offline. Planned: the
terminal downloads the list of non-active card UIDs at sign-on and every
15 minutes (a file-update message or a small endpoint on the gateway). Until
then, online authorization is the only protection, so keep the offline limit
low.

## 11. Security

- TLS on the terminal channel (`GATEWAY_TLS_CERT` / `GATEWAY_TLS_KEY` on the
  server), with the CA certificate pinned on the device.
- Planned: field 64 MAC, HMAC-SHA256 over the message bytes (fields 1-63),
  truncated to 8 bytes, hex-encoded, with a per-terminal key provisioned at
  registration. The gateway will reject a bad MAC with `58`.
- Never log a full PAN on the device; UIDs are fine.

## 12. Receipt

```
--------------------------------
      MAREX BANKING SYSTEM
          DINNER TABLE
            POS00003
       23/12/2026 20:30:05

         ╔══════════════╗
         ║   APPROVED   ║          (or OFFLINE APPROVED, double height)
         ╚══════════════╝
CARD              777001******0044
AMOUNT                  12.50 BAM
AUTH                       739184
RRN                  261223000042
--------------------------------
```

## 13. Certification checklist

Real acquirers certify every terminal model against a test plan before it may
go live. Ours (run against the real stack, watch System monitor and the
message log):

| # | Test | Expect |
|---|---|---|
| 1 | Sign-on, echo | `0810 00`, terminal shows signed on in Monitor → Terminals |
| 2 | Purchase, funds available | `00`, auth code on receipt, ledger has two legs |
| 3 | Purchase above balance | `51`, nothing posted |
| 4 | Blocked card (block it in Operations) | `62` |
| 5 | Unregistered TID in config | `58` |
| 6 | Resend the same purchase bytes | same auth code, charged once |
| 7 | Playground chaos "Lose the next CBS answer", then pay | `91`, sale reversed (by terminal and/or gateway), balance unchanged |
| 8 | Pull the network cable mid-purchase | sale reversed after reconnect |
| 9 | Power off right after sending | on boot the sale is reversed |
| 10 | Offline: three sales, reconnect | three `0220`, all `00`, balances updated |
| 11 | Re-upload the same offline sales | duplicates recognised, nothing booked twice |
| 12 | Offline sale above the limit | refused locally |
| 13 | Void last sale | `0410 00`, transaction REVERSED |
| 14 | Reconciliation afterwards (Overview) | BALANCED, no breaks |
