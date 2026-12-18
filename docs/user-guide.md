# MAREX user guide

How to run the bank day to day: what each screen in the back-office shows,
how to do the common jobs, and what to do when something looks wrong.

This guide is about *using* the system from the web back-office. The same
work, and system control, can be done from the server with the operator
console: see [console.md](console.md). For how it works inside, see
[internals.md](internals.md); for the banking ideas behind it,
[banking-primer.md](banking-primer.md); for installing and backing it up,
[operations.md](operations.md).

Contents

1. [Who does what](#1-who-does-what)
2. [Getting in](#2-getting-in)
3. [A ten-minute tour](#3-a-ten-minute-tour)
4. [The screens](#4-the-screens)
5. [Everyday jobs](#5-everyday-jobs)
6. [When something goes wrong](#6-when-something-goes-wrong)
7. [Response codes: what they mean and what to do](#7-response-codes-what-they-mean-and-what-to-do)
8. [Glossary](#8-glossary)

---

## 1. Who does what

| Person | Real-bank role | Uses | Can do |
|---|---|---|---|
| You | bank staff: operations, teller, support | the **back-office** in a browser, or the **operator console** on the server | open customers, accounts and cards, move money, block cards, reverse payments, watch and control the system |
| Other staff | **operators** with a role: AUDITOR, OPERATOR or ADMIN | the operator console, signed on with their own ID | what their role allows; every action is in the audit log under their name |
| A friend paying | **cardholder** | an RFID card or tag | tap to pay at the dinner table |
| Whoever runs the Cardputer | **merchant** | the POS terminal | take payments; the money lands in the merchant's settlement account |

Two rules shape every screen:

- **The back-office never edits the books.** Every button that changes
  something sends a message to the core banking system (CBS), which checks it
  exactly as it would check a payment from a terminal. If the CBS says no,
  nothing changes, and you are told why.
- **Nothing is ever deleted.** A mistake is fixed by posting a correction (a
  reversal or a transfer back), so the history always shows what happened.

---

## 2. Getting in

| Where the bank runs | Address |
|---|---|
| On your Mac (Docker Desktop) | http://localhost:8090 |
| On the server | open a tunnel first, then http://localhost:8090 |

The tunnel command for the server:

```bash
ssh -L 8090:127.0.0.1:8090 you@your-server
```

The browser asks for a username and password: `BACKOFFICE_USER` (usually
`admin`) and `BACKOFFICE_PASSWORD` from the `.env` file on that machine.

**The very first time** (and after the bank has been scrapped) the bank is
not installed yet, and every page sends you to **Bank setup**
([§4.9](#49-bank-setup)). Fill it in once; it creates the bank and its
first administrator.

**The screen layout.** The sidebar has two groups:

- **The bank**: Overview, Bank structure, Transactions, Operations,
  Administration. This is the business: customers, money, cards, and the
  people and switches that run it.
- **The machine**: System monitor, Message log, Playground. This is the
  technology: is everything up, what was said on the wire, and a place to
  experiment.

At the bottom of the sidebar is the **business date** (the bank's accounting
day) and the state of the books: **BOOKS BALANCED** in green, or **RECON
BREAK** in red. A red **PAYMENTS STOPPED** appears under it while an
administrator has switched payments off ([§5.9](#59-stop-all-payments-for-a-while)).
It refreshes every 15 seconds.

**Information boxes.** Most panels have a box marked "i" that explains the
banking idea behind what you are looking at. Read them on your first visits.

---

## 3. A ten-minute tour

On an empty bank, do this once, in order:

1. **Playground → Create the demo bank.** This creates four friends (Omar,
   Adnan, Emir, Adem), each with an account, an RFID card and 100.00 BAM, plus
   the merchant DINNER TABLE with terminal `POS00003`. Adnan's account receives
   the shop's takings. Emir also deposits 20.00 in cash at the teller. Every
   step is a real message to the CBS; the log underneath the button lists them.
2. **Pay.** On the virtual Cardputer, choose `POS00003`, choose Omar's card,
   leave 12.50, press **PAY**. The screen shows `00 APPROVED` and a receipt
   prints underneath.
3. **Look at what happened.** On the right, the result panel has four tabs:
   - **CBS trace**: each step the bank took (found the card, locked both
     balances, debited Omar, credited Adnan, committed).
   - **Fields**: the message fields sent and received, by number and name.
   - **Gateway hops**: the route through the gateway with timings.
   - **Wire**: the actual bytes.

   Click the **tx** link to open the transaction.
4. **Follow the money.** On the transaction page the **Ledger legs** panel
   shows Omar −12.50 and Adnan +12.50, summing to zero. Click Omar's account
   number to see his statement with the running balance.
5. **Break something.** Playground → Guided scenarios → **Lost response and
   the timeout reversal** → Run. Read the two steps: the bank took the money,
   the terminal was told "declined", and a second later the gateway reversed
   it automatically. Check Omar's balance: back where it was.
6. **Watch the machine.** Open **System monitor** in a second tab. Then, in a
   terminal on the machine running the bank:

   ```bash
   docker compose stop cbs
   ```

   Within seconds the CBS box turns red and its links say BROKEN. Try to pay in
   the playground: `91`. Start it again and watch everything turn green:

   ```bash
   docker compose start cbs
   ```

---

## 4. The screens

### 4.1 Overview

The bank at a glance.

- **Tiles**: customer deposits (what the bank owes its customers), customers
  and accounts, cards, POS terminals, transactions and rejections in the last
  24 hours, and the **Books** tile (BALANCED or BREAK, with the ledger total,
  which must be 0.00).
- **Trial balance**: total money per kind of account. The column sums to zero,
  always. Customer accounts show as LIABILITY (the bank owes them), cash in the
  vault as ASSET (shown negative), opening capital as EQUITY.
- **Run reconciliation**: asks the CBS to prove every account's balance
  matches its ledger and that the bank sums to zero. The result opens below
  with the CBS's count of accounts, entries and breaks.
- **General ledger accounts**: the bank's own accounts:

  | Account | Name | What moves it |
  |---|---|---|
  | `GL10001001` | Cash in vault | cash deposits and withdrawals at the teller |
  | `GL30001001` | Opening capital | money you give friends to start with |
  | `GL46001001` | Fee income | nothing yet (fees are on the roadmap) |

- **Latest transactions**: the last 12. Click a row to open it.

### 4.2 Bank structure

A tree of who belongs to what. Select a customer to see their properties on
the right: accounts, cards, their **payment tag** (set, change or release it,
see [§5.13](#513-a-friends-payment-tag)) and **PBOS app access** (the devices
they use the app on, and *Issue activation code…*, see
[§5.12](#512-give-a-friend-the-pbos-app)). The **Find** box takes a name, CIF,
`@tag`, account, card digits or RFID UID.

- **Left, the issuing side**: Bank 777 → branch 001 → customers (by CIF) →
  their accounts (with balances) → their cards (masked number, expiry, RFID
  UID, status). Customer nodes start folded; click to open. Below the customers
  are the branch's general ledger accounts and its own channels (teller,
  back-office, online), with when each was last seen.
- **Right, the acquiring side**: merchants, the account each one settles to,
  and its POS terminals with offline limit, signed-on state and last contact.

Click any account number to open its page.

### 4.3 Account page

- **Tiles**: posted balance; status; **Ledger check** (MATCHES if the stored
  balance equals the sum of the entries, BREAK if not); whether the account may
  go below zero (only internal GL accounts may).
- **Cards on this account**, with status and the reason for the last change.
- **Statement**: every ledger entry, newest first, with debit, credit and the
  balance after each line, exactly like a printed statement. "Value date" is
  the business date the entry was booked on. A reversed purchase shows a
  REVERSED tag, and its reversal appears as its own line in the other
  direction. Click a line to open its transaction.

### 4.4 Transactions

Every financial request the bank received, approved or not: purchases,
transfers, cash deposits and withdrawals, balance inquiries, reversals.

**Filters**: status (POSTED, REJECTED, REVERSED), type, terminal ID, account
number. Declined requests are greyed out but kept: months later you can still
answer "what happened to that payment?".

**Columns** worth knowing: **RRN** is the request's reference number (also on
the receipt); **RC** is the response code that went back (`00` = approved);
**OFFLINE** marks a sale the terminal took while disconnected.

**Transaction page**:

- **Header**: type, status, response, amount, auth code, business date,
  terminal and acquirer, STAN and RRN, the idempotency key the bank uses to
  catch duplicates, card, both accounts, and links to the reversal or the
  original if either exists.
- **Ledger legs**: the double-entry lines. The sum is always zero. A declined
  transaction has none: nothing moved.
- **Messages on the wire**: the request and response as the CBS logged them,
  with the CBS trace.
- **Reverse (0400)** button (only on POSTED purchases, transfers, deposits and
  withdrawals): undoes the whole transaction by posting its mirror image. It
  asks for confirmation. See [§5.6](#56-refund-a-payment).

### 4.5 Operations

Staff actions. Each form shows its message type (for example `0600 / 910000`)
and has a **Send to CBS** button. The answer appears at the bottom of the page
in the same four-tab view as the playground, and a toast in the corner says
approved or why not.

| Form | What it does | You fill in | You get back |
|---|---|---|---|
| New customer | creates a customer record | first and last name | a CIF number |
| Open account | opens a current account | the customer; optional title | the account number |
| Issue card | issues a card on an account | the account; the RFID UID (hex, optional); name on card (defaults to the customer's) | card number and expiry |
| Change card status | block, unblock, or report a card | the card; new status; a reason | the new status |
| Cash deposit | customer hands you cash | account (type a name, CIF or digits), amount, **reason** (optional; the customer sees it in the app) | new balance |
| Cash withdrawal | you hand the customer cash | account, amount, reason | new balance, or `51` if not enough |
| Transfer | moves money between two accounts | from, to, amount, reason (both customers see it) | new balance |
| Register POS terminal | adds a Cardputer | terminal ID (what the device sends), merchant ID, merchant name (new merchants only), settlement account, offline limit, description | confirmation |

Amounts are typed in BAM with a decimal point (`12.50`).

### 4.6 System monitor

A live picture of the machine, refreshed every 3 seconds.

**The map** has a box per component and a line per connection:

```
POS terminals ── Gateway ── CBS ── PostgreSQL
                     Back-office ──┘      └── (read-only)
```

Each box is UP (green), DEGRADED (amber: running but something it needs is
missing) or DOWN (red), with how long its check took. Each line says
**connected** or **BROKEN**. **When a payment fails, read left to right: the
first red box or broken line is where it died.**

Below the map:

| Panel | Shows | Look here when |
|---|---|---|
| Gateway exchanges | every terminal message the gateway saw, its outcome and timing. Click a row for the hop-by-hop timeline. | a terminal says it got no answer, or a slow answer |
| Message flow | requests per minute for 30 minutes, approved in one colour and not approved in another | you want to see a burst of failures |
| Response codes, 24 h | how many of each answer | many of one decline code |
| Traffic by channel | messages per channel (POS, teller, online, back-office), failures, average time inside the CBS | one channel misbehaves |
| Terminals | every terminal, signed on or not, last seen | a Cardputer seems offline |
| Gateway store-and-forward | automatic reversals the gateway is still trying to deliver | someone may have been charged for a "declined" payment |
| Database sessions | which components hold a database connection | the CBS or back-office cannot reach PostgreSQL |

**Prometheus metrics** (top right of the exchanges panel) opens the gateway's
raw counters, for a metrics system if you ever run one.

### 4.7 Message log

Every message in and out of the CBS, newest first, live (untick **live** to
freeze it). **IN** is a request, **OUT** the answer; failed answers are
highlighted. Filter by terminal ID, or tick **only failures**. Click a message
to see its fields by name and, for answers, **What the CBS did**: the trace.
Card numbers are always masked.

### 4.8 Administration

What the operator console's system codes do, in the browser. Every button
sends a 0600 message to the CBS; the answer appears at the bottom of the page.

| Panel | Shows / does |
|---|---|
| **Core status** | asks the CBS (0600 / 992000): version, uptime, requests since start, open connections and who they are, operator sessions, the payment switch, the log level, whether the danger zone is enabled |
| **Payment switch** | whether payments are being approved; **Stop all payments** (with a reason) or **Resume payments** |
| **Operators** | who may sign on to the console, their role and status, failed sign-ons, open sessions; **Disable** / **Enable** (Enable also lets a revoked operator back in); **Add an operator** |
| **Parameters** | every bank parameter; change the card purchase limit, the default offline limit, the card validity, or what customers may send to friends from the app (`P2P_TXN_LIMIT` per payment, `P2P_DAILY_LIMIT` per day) |
| **Audit log** | the last 40 administrative actions: who (an operator, or **(web)** for this back-office), what, the answer, and the details, passwords masked |
| **Danger zone** | scrap the whole bank ([§5.10](#510-start-over-the-danger-zone)) |

### 4.9 Bank setup

Shown instead of everything else until the bank is installed. Four groups of
fields, all with sensible defaults:

- **The institution**: name, 3-digit bank code, country, the first business
  date.
- **Head office branch**: branch code and name.
- **Cards and limits**: the card BIN (first 6 digits of every card number),
  how long cards are valid, the largest single card purchase (above it the
  bank answers `61`), and the offline limit new terminals get.
- **First administrator**: an operator ID and password for the operator
  console, with the ADMIN role.

**Install the bank** sends it all to the CBS in one message (0600 / 900000).
The bank code, branch, country and BIN can't be changed later without
scrapping the bank: they are part of every account and card number. The
limits can be changed any time under Administration → Parameters. Each field
is explained in [console.md §6](console.md#6-installing-the-bank).

### 4.10 Playground

A safe place to try things. Everything here sends real messages through the
real gateway, so it changes real balances in this bank.

**The virtual Cardputer**:

| Control | What it does |
|---|---|
| Terminal, Card | which POS terminal and whose card |
| Entry mode | **Tap** sends the RFID UID (as the Cardputer will); **Card number** sends the PAN instead |
| Amount | in BAM |
| ONLINE / OFFLINE | switches the device between talking to the bank and taking sales on its own |
| PAY | online: a purchase (0200). Offline: captures the sale locally and prints "OFFLINE APPROVED" |
| BALANCE | balance inquiry for the card |
| SIGN ON | tells the bank the terminal is open for business |
| ECHO | "are you there?" to the bank |
| RESEND | sends the last request again, byte for byte, as a terminal does after a timeout. You are not charged twice. |
| VOID | reverses the last purchase |

In offline mode, captured sales queue under the device with a running total
against the terminal's offline limit. **Reconnect & upload (0220)** sends them
to the bank; **Upload again (duplicates)** proves a re-upload is recognised;
**Clear** empties the list.

**Guided scenarios** use the selected terminal and card, and explain each step:

| Scenario | Teaches |
|---|---|
| Duplicate submission | the same request twice is charged once |
| Insufficient funds (51) | a decline moves nothing but is still recorded |
| Lost response and the timeout reversal | why the gateway reverses when an answer goes missing |
| Blocked card (62) | blocking, the decline, unblocking |
| Terminal-initiated reversal | voiding a sale without deleting history |
| Offline capture | why terminals have an offline limit (can leave the account negative) |

**Chaos switches** make failures happen: lose the next answer from the CBS, or
add 6 seconds of delay (longer than the gateway's 5-second timeout). **Reset**
turns them off. They only work if `GATEWAY_CHAOS=1`.

**Message builder**: write any message by hand (MTI and fields as JSON) and
send it, valid or not. Fields 7, 11, 37 and 41 are filled in if you leave them
out. **Field reference** lists every field the dialect knows.

> The playground writes to the same books as everything else. On the server
> with your real friends' money, prefer the scenarios that undo themselves
> (duplicate, blocked card, reversal, lost response). Insufficient funds and
> offline capture leave records, and offline capture can leave an account
> negative.

---

## 5. Everyday jobs

### 5.1 Add a friend

1. **Operations → New customer**: first and last name → note the CIF.
2. **Open account**: pick the customer → note the account number.
3. **Issue card**: pick the account; type the tag's UID in hex (for example
   `04A1B2C3`). Until the Cardputer is built you can leave it empty and pay by
   card number in the playground.
4. Give them money (next section).

Check it in **Bank structure**: the new customer, account and card are in the tree.

### 5.2 Put money in, take money out

| Situation | Form | Accounts | Notes |
|---|---|---|---|
| A friend gives you real cash to load | Cash deposit | vault → friend | the vault (`GL10001001`) tracks the cash you physically hold |
| A friend wants cash back | Cash withdrawal | friend → vault | refused with `51` if their balance is too low |
| You give a friend starting money | Transfer **from `GL30001001`** | capital → friend | allowed because it goes out as the back-office channel |
| One friend pays another back | Transfer | friend → friend | goes out as the online channel; funds are checked |

### 5.3 A card is lost, stolen or found

| Situation | Set status to | Can it be undone? |
|---|---|---|
| "I can't find my card" | **BLOCKED** | yes: set it back to ACTIVE |
| "It's definitely gone" | **LOST** | no |
| "Someone took it" | **STOLEN** | no |
| Friend leaves the group | **CLOSED** | no |

LOST, STOLEN and CLOSED are final, as in a real bank: the friend gets a new
card with a new number. Because an RFID UID can belong to only one card, a
tag marked LOST can never be issued again, even if it turns up. **When in
doubt, use BLOCKED.**

A blocked card is refused at the terminal with `62`, lost with `41`, stolen
with `43`.

### 5.4 Set up a new Cardputer

1. Decide its terminal ID: 8 characters, for example `POS00004`. The device
   must send exactly this in field 41.
2. **Operations → Register POS terminal**. For a new shop, type a new merchant
   ID and name and choose whose account receives the takings. For an existing
   shop, just its merchant ID.
3. Choose an **offline limit**: the most the device may approve while it
   cannot reach the bank. The default is 20.00. Higher means more risk that an
   offline sale overdraws a card.
4. Configure the device as in [pos-integration.md](pos-integration.md).

It appears under its merchant in Bank structure and in the monitor's terminals
table once it connects.

### 5.5 Check a balance

Open the account from **Bank structure**, or use the playground's BALANCE
button with the card. A balance inquiry is recorded as a transaction (type
BALANCE_INQUIRY, amount 0) but moves no money.

### 5.6 Refund a payment

| Case | Do |
|---|---|
| The whole payment was a mistake | open the transaction → **Reverse (0400)**. The original stays; a mirror-image REVERSAL is added and the original is marked REVERSED. |
| Only part of it (a partial refund) | **Transfer** that amount from the merchant's settlement account back to the cardholder, with a memo. The bank does not support partial reversals. |

A reversal always takes the money back from the merchant's account, even if
that leaves it negative: the cardholder must get their money.

### 5.7 "I was charged but the terminal said declined"

This is the most important support case in card payments.

1. **Transactions**, filter by the terminal ID (and the friend's account).
   Find the purchase at that time. The RRN is on the receipt if one printed.
2. If its status is **REVERSED**: the gateway already gave the money back.
   Show the friend their statement; nothing to do.
3. If it is **POSTED**: open **System monitor → Gateway store-and-forward**.
   - An item for that RRN in `pending`: the automatic reversal is still
     trying. Wait.
   - `gave_up`, or no item at all (the gateway was restarted): open the
     transaction and press **Reverse (0400)** yourself.
4. If it is **REJECTED**: they were not charged. Their statement shows no line
   for it.

### 5.8 Add a staff member, or let one back in

1. **Administration → Operators → Add an operator**: an ID (2-8 letters or
   digits, e.g. `ADNAN`), a name, a role and a password of 8 or more
   characters. Choose the smallest role that does the job: AUDITOR only
   looks, OPERATOR does the daily work, ADMIN also controls the system.
2. Tell them to sign on to the operator console and change the password
   with `PASS`.
3. Someone typed a wrong password five times and is **REVOKED**: click
   **Enable**. Someone left: click **Disable** (their open sessions end at
   once). Operators are never deleted, so the audit log keeps their name.

### 5.9 Stop all payments for a while

Something looks wrong (a strange balance, a reconciliation break, a terminal
misbehaving) and you want nothing to move while you look.

1. **Administration → Payment switch**: type a reason, **Stop all payments**.
   Every purchase, cash and transfer request is now answered `91`; terminals
   treat it as "the bank is unavailable".
2. Reversals still go through: they only give money back.
3. When you are done, **Resume payments**. The switch survives a restart of
   the CBS, so don't forget it: the sidebar shows **PAYMENTS STOPPED** until
   you resume.

Just one terminal misbehaving? Close only that one: in the console,
`TCTL <terminal> CLOSE` (and `OPEN` later).

### 5.10 Start over: the danger zone

While you are experimenting you may want an empty bank again.

1. The server must allow it: `CBS_DANGER_ZONE=1` in `.env`, then
   `docker compose up -d cbs`.
2. **Administration → Danger zone**: type the bank's name exactly, click
   **Scrap this bank**, confirm.
3. Everything is gone: customers, accounts, cards, terminals, transactions,
   logs, operators. The CBS journal files are kept in an archive folder. The
   back-office sends you to **Bank setup**.
4. Re-create the demo bank from the Playground if you want it.

Turn the danger zone off (`CBS_DANGER_ZONE=0`) once friends really use the
bank. Details: [console.md §9](console.md#9-the-danger-zone).

### 5.11 The books show RECON BREAK

A cached balance no longer matches the ledger. This should never happen.

1. **Overview → Run reconciliation**. The **CBS trace** tab lists each broken
   account with its cached and ledger balance.
2. Open the account: its **Ledger check** tile shows the difference.
3. **Do not try to fix it by editing the database.** The ledger is right by
   definition; the break means a bug, or someone changed rows by hand. Keep
   the evidence (`pg_dump`, the journal files) and investigate.

### 5.12 Give a friend the PBOS app

1. **Bank structure** → select the friend → *PBOS app access* → **Issue
   activation code…**. Note the code shown (for example `SBEN-4F8X`): it works
   once, for 24 hours.
2. Give them the code and their CIF in person. They open the app's address
   (your Cloudflare Tunnel hostname), add it to the home screen, enter both and
   choose a PIN.
3. Lost phone: **Sign out** next to that device in the same panel. Forgotten
   PIN or a device locked after five wrong PINs: issue a new code.

Details: [customer-app.md](customer-app.md).

### 5.13 A friend's payment tag

Friends pay each other in the app by **@tag** (Send → type the tag or pick a
recent person → the app shows the name the bank has for it → amount, note,
PIN). Usually they choose their own tag in the app. To do it for them:
**Bank structure** → select the friend → *Payment tag* → type it → **Set
tag** (or **Change**, or **Release**). The core refuses a tag that is badly
formed, reserved (`bank`, `admin`…), taken, or released by someone else less
than 90 days ago, and says which. In the console: `PTAG <cif> @name`.

A payment shows in both friends' activity with the note and the other
person's tag; staff see it in the journal as a TRANSFER from `IBANK001` with
the narrative set to the note (or `PAYMENT TO @tag`). If a friend says "it
didn't go through": look it up by the reference in their app (`IB…`); a
second try with the same payment never pays twice.

Instead of typing a tag, a friend can show their **QR code** (Home → *Get
paid*, with an amount and note if they like) and the other scans it (Home →
*Scan*); or send it as a link (`…/pay/@adnan?amount=12.50`). Either way the
app opens Send already filled in, and the payer still sees the bank's name
for the tag and approves with the PIN.

Details: [customer-app.md §10](customer-app.md#10-paying-friends-tags-and-send)
and [§11](customer-app.md#11-qr-codes-pay-links-and-nfc-stickers) (QR codes,
pay links, NFC stickers).

---

## 6. When something goes wrong

| What you see | What it means | What to do |
|---|---|---|
| Browser asks for a password again and again | wrong `BACKOFFICE_USER`/`BACKOFFICE_PASSWORD` | check the `.env` on the machine running the bank |
| "Back-office has no BACKOFFICE_PASSWORD set" | the password is empty and you are not on localhost | set it in `.env`, then `docker compose up -d` |
| "Could not load this page" | the back-office cannot reach the database | System monitor; `docker compose ps`; `docker compose logs postgres` |
| Sidebar says "Database unreachable" | same | same |
| Every page sends me to **Bank setup** | the bank is not installed (new, or scrapped) | fill in Bank setup ([§4.9](#49-bank-setup)) |
| Every payment answers `91`, sidebar says **PAYMENTS STOPPED** | an administrator stopped payments | Administration → Payment switch → Resume |
| Every payment answers `91` | the CBS or its database is down | System monitor: find the first red box. Usually `docker compose logs cbs`. |
| Purchases above some amount answer `61` | the card purchase limit | Administration → Parameters → `CARD_TXN_LIMIT` |
| The console says `REVOKED` | five wrong passwords | Administration → Operators → Enable |
| "the danger zone is disabled on this server" | `CBS_DANGER_ZONE` is not 1 | set it in `.env`, `docker compose up -d cbs` |
| CBS DEGRADED | the CBS is running but cannot reach PostgreSQL | `docker compose logs postgres`; the CBS reconnects by itself |
| Gateway DEGRADED, link to CBS BROKEN | the CBS is down or restarting | it restarts by itself; `docker compose logs cbs` |
| Playground: "Register a POS terminal first" | no POS terminal exists | create the demo bank, or register one |
| Chaos buttons answer 403 | chaos switches are off | set `GATEWAY_CHAOS=1` in `.env` (never on a bank with real users) |
| Docker: "500 Internal Server Error" on any `docker` command | Docker Desktop's engine hung (macOS) | quit Docker Desktop from the menu bar, wait, start it again |

More in [operations.md → Reading the monitor](operations.md#reading-the-monitor).

---

## 7. Response codes: what they mean and what to do

Every answer carries a two-digit **response code** (field 39).

| Code | Meaning | Usual cause | What to do |
|---|---|---|---|
| `00` | Approved | | |
| `12` | Invalid transaction | wrong currency; the same account on both sides; an offline advice that is not a purchase; a UID, terminal ID or branch that is already used or does not exist | check what was sent |
| `13` | Invalid amount | zero or negative amount; partial reversal | |
| `14` | No such card | the card or UID is not registered, or the card is CLOSED | issue the card, or check the UID |
| `25` | Original not found | reversal of something the bank never received | nothing to undo |
| `30` | Format error | a malformed message | a device or message-builder bug; check the message log |
| `41` | Lost card | card marked LOST | keep the card; issue a new one |
| `43` | Stolen card | card marked STOLEN | keep the card; issue a new one |
| `51` | Insufficient funds | balance too low | deposit or transfer money first |
| `52` | No such account | wrong account number | check the number |
| `54` | Expired card | past its expiry month | issue a new card |
| `57` | Not permitted to cardholder | a customer channel tried to use an internal GL account; reactivating a lost card; a card on a GL account | use the right channel or issue a new card |
| `58` | Not permitted to terminal | unknown or blocked terminal, or this terminal type may not do that (for example a POS doing a cash deposit) | register the terminal, or use the right one |
| `61` | Exceeds amount limit | an online card purchase above the bank's card purchase limit | pay less, or raise `CARD_TXN_LIMIT` |
| `62` | Restricted card | card BLOCKED | unblock it if the customer has it |
| `63` | Security violation | console: wrong password, no or expired session, a revoked or disabled operator, or a role that may not do this | sign on again; ask an ADMIN |
| `78` | Account not active | account blocked or closed | |
| `91` | Issuer inoperative | the CBS, its database, or the link to it is down, or it answered too late; or payments are stopped; or the bank is not installed | System monitor; Administration → Payment switch. For a purchase, see [§5.7](#57-i-was-charged-but-the-terminal-said-declined). |
| `94` | Duplicate transmission | the same reference number was reused for a *different* request | a device bug: references must be unique |
| `96` | System malfunction | an unexpected error inside the CBS | `docker compose logs cbs`; it should never happen |

---

## 8. Glossary

| Term | Meaning here |
|---|---|
| **CBS** | core banking system: the Pascal program that is "the bank" |
| **Gateway** | the front door terminals connect to; forwards to the CBS |
| **Back-office** | this web application, for staff |
| **CIF** | customer number (Customer Information File) |
| **PAN** | the card number (16 digits, starting with the bank's BIN, 777001 by default) |
| **UID** | the RFID tag's serial number, linked to a card |
| **GL account** | one of the bank's own internal accounts |
| **Ledger** | the permanent list of every money movement; balances come from it |
| **Leg / entry** | one line of a posting: one account, one amount |
| **Posting** | writing a transaction's legs to the ledger; always sums to zero |
| **Reversal** | undoing a transaction by posting its mirror image |
| **Business date** | the bank's accounting day, which moves at end of day, not at midnight |
| **Reconciliation** | proving balances match the ledger and the bank sums to zero |
| **Break** | a reconciliation mismatch |
| **RRN** | retrieval reference number, the request's reference (on the receipt) |
| **STAN** | the terminal's running message number |
| **Auth code** | 6 digits the bank gives an approved transaction |
| **Offline limit** | the most a terminal may approve without asking the bank |
| **Advice (0220)** | an offline sale reported after the fact; the bank must book it |
| **SAF** | store-and-forward: the gateway's queue of reversals it must deliver |
| **Settlement account** | where a merchant's takings are credited |
| **Operator** | a named staff member who signs on to the operator console; has a role |
| **Role** | what an operator may do: AUDITOR (look), OPERATOR (work), ADMIN (control) |
| **Session** | the period between an operator's sign-on and sign-off; ends after 60 idle minutes |
| **Audit log** | the permanent record of who did what |
| **Parameters** | the bank's settings, set at installation; some (the limits) can change later |
| **Payment switch** | stopping all authorizations at once; they answer `91` until resumed |
| **Danger zone** | scrapping the whole bank to start over; only while experimenting |
| **Transaction code** | the console's four-letter command names, as on a mainframe (ACCT, XFER, SYST ...) |
