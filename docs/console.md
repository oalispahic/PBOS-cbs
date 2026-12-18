# The operator console (`marex`)

The operator console is how bank staff work the bank from the server itself:
a terminal program that speaks to the core banking system directly, with
transaction codes, operator sign-on, roles and an audit trail. It's the
equivalent of the green-screen terminals that bank operators have used since
the 1970s, and that many back offices still use.

This document covers using it. For the web back-office, see
[user-guide.md](user-guide.md); for how the core handles each message, see
[internals.md](internals.md).

Contents

1. [What it is, and the one rule it follows](#1-what-it-is-and-the-one-rule-it-follows)
2. [Getting in](#2-getting-in)
3. [Four ways to use it](#3-four-ways-to-use-it)
4. [Transaction codes](#4-transaction-codes)
5. [A morning at the bank, in the console](#5-a-morning-at-the-bank-in-the-console)
6. [Installing the bank](#6-installing-the-bank)
7. [Operators, roles and security](#7-operators-roles-and-security)
8. [System control](#8-system-control)
9. [The danger zone](#9-the-danger-zone)
10. [Scripts and cron](#10-scripts-and-cron)
11. [Troubleshooting](#11-troubleshooting)
12. [Under the hood](#12-under-the-hood)

---

## 1. What it is, and the one rule it follows

On an IBM mainframe, an operator at a 3270 terminal types a four-letter
**transaction code** (CICS calls them "transaction IDs") and the system
answers with a screen. Operators also have a console for the system itself,
to see what is running and to open or close resources. `marex` gives you
both in one program:

- **banking work**: look up customers and accounts, open accounts, issue and
  block cards, take cash, transfer, reverse;
- **system control**: status of the core, stop or resume all payments,
  open or close a terminal, change the log level, run reconciliation, manage
  operators and parameters, install or scrap the bank.

**The rule: the console asks the core; it never goes around it.** Every
change is an ISO 8583 message to the CBS, the same kind a terminal or the
back-office sends. The core checks it against the same rules, posts it with
the same engine, writes it to the journal and the message log, and records
in the audit log which operator did it. "Full admin control" in a real bank
does not mean editing ledger tables by hand. That would make the books
disagree with the ledger, and nobody could say who did it. A correction is a
new, opposite posting (a reversal), never an edit.

The console never writes to the database. To *read* it (statements, lists,
logs), the console uses the read-only database role `pbos_backoffice`, so a
50-line statement does not have to be squeezed into one ISO message.

---

## 2. Getting in

**On the server** (the normal way), from the repository folder:

```bash
./deploy/marex
```

That runs the console in a throwaway container on the stack's private
network. It can reach the CBS on port 7000 there, even though that port is
never published outside Docker. To type just `marex`, link it once:

```bash
sudo ln -s "$PWD/deploy/marex" /usr/local/bin/marex
```

**From your laptop**: `ssh -t you@your-server marex` (the `-t` gives the
console a real terminal, which the full-screen mode needs).

**Natively, for development**: start the CBS (`make -C cbs run`), then:

```bash
make -C cbs console
```

**First time**: if the bank has not been installed yet, the console says so
and the only thing to do is `SETU` ([§6](#6-installing-the-bank)). Once it
is installed, it asks for your operator ID and password:

```
 ===========================================================================
  M A R E X   B A N K I N G   S Y S T E M              OPERATOR CONSOLE
  BANK MAREX BANKING SYSTEM   STATUS OPEN   BUSINESS DATE 2026-12-17
  TERMINAL CONSOLE1   HELP lists transaction codes,  EXIT leaves
 ===========================================================================

  Operator ID (ENTER to skip): omar
  Password:
 >> 0600 990000 SIGN-ON   STAN 522337  RRN 261217522337
 << 0610 RC 00 APPROVED   (25.4 ms in the CBS)

 SIGNED ON: OMAR (BANK ADMINISTRATOR), ROLE ADMIN.  BANK MAREX BANKING SYSTEM, BUSINESS DATE 2026-12-17
 SESSION ENDS AFTER 60 IDLE MINUTES.  TYPE HELP FOR TRANSACTION CODES.

OMAR ===>
```

The bank installed before operators existed? Add the first operator from the
web back-office: **Administration → Operators → Add an operator**.

---

## 3. Four ways to use it

### 3.1 Line mode (the default)

Type a transaction code, or its plain alias, followed by its fields:

```
OMAR ===> XFER 0131 0228 12.50 pizza on friday
OMAR ===> transfer 0131 0228 12.50 pizza on friday     (same thing)
```

- **Fields in order**, separated by spaces. The last field takes any extra
  words, so memos and reasons need no quotes. `HELP XFER` shows the order.
- **Or by name**: `XFER FROM=0131 TO=0228 AMOUNT=12.50 MEMO="pizza on friday"`.
- **Missing fields are asked for**, with the default in brackets.
- **Accounts by their last digits**: `0131` is enough as long as only one
  account ends that way. The console looks up the full number and tells you
  if it is ambiguous.
- **Amounts in BAM**: `12.50`, `12,50` or `12`.
- **Cards** by full PAN, RFID UID or the last four digits.

Every action prints what went out (`>>`), what came back (`<<`, with the
response code and the time spent inside the core) and the **CBS trace**,
step by step, the same trace the back-office shows:

```
OMAR ===> CDEP 0131 150
 >> 0200 210000 CASH DEPOSIT   STAN 522369  RRN 261217522369
 << 0210 RC 00 APPROVED   (15.4 ms in the CBS)
  Auth code ........ 727331
  Balance .......... 150.00 BAM

 CBS TRACE (what the core did)
   OPERATOR OMAR (ADMIN) session ok
   RECEIVED CASH_DEPOSIT 150.00 key=CONSOLE1:261217522369
   TERMINAL CONSOLE1 class=CONSOLE ok
   ACCOUNTS debit GL10001001 / credit BA397770010000000131
   LOCK GL10001001 balance=0.00
   LOCK BA397770010000000131 balance=0.00
   DEBIT  GL10001001 -150.00 -> -150.00 (entry 1)
   CREDIT BA397770010000000131 +150.00 -> 150.00 (entry 2)
   COMMIT tx 1 posted, business date 2026-12-17
```

A decline says why, in the core's words:

```
 << 0210 RC 51 INSUFFICIENT FUNDS   (9.6 ms in the CBS)
 *** RC 51 INSUFFICIENT FUNDS: INSUFFICIENT FUNDS ON BA397770010000000131: BALANCE 250.00, NEEDS 1000.00
```

`EXIT` (or Ctrl-D) signs off and leaves.

### 3.2 Full-screen mode

```bash
./deploy/marex -s
```

This mode is modelled on 3270 panels and ISPF: a title bar, a body, a message
line and a command line.

```
 MAREX BANKING SYSTEM                OPERATOR CONSOLE                     CONSOLE1
 MENU    PRIMARY OPTION MENU                          OPR OMAR  BD 2026-12-17  15:17
--------------------------------------------------------------------------------
  SELECT AN OPTION BY NUMBER, OR TYPE A TRANSACTION CODE (E.G. ACCT 0192)

    1   INQUIRY                  Bank, customers, accounts, cards, transactions, logs
    2   CUSTOMERS AND ACCOUNTS   New customer (CIF), open account
    3   CARDS                    Issue a card, block / unblock / report lost
    4   TELLER                   Cash in and out, transfers, balance, reversals
    5   TERMINALS                Register a POS, open / close / decommission
    6   SYSTEM                   Status, payment switch, log level, reconciliation, parameters
    7   OPERATORS                Who may sign on, roles, passwords
    8   BANK SETUP               First-time installation and the danger zone
    9   SESSION                  Sign on and off, help, exit
    X   EXIT                     Sign off and leave
--------------------------------------------------------------------------------
 SIGNED ON AS OMAR (ADMIN)
 COMMAND ===> _
 F1=HELP  F3=BACK  F5=AGAIN  F7/PGUP=UP  F8/PGDN=DOWN  F12=MENU  ENTER=RUN
```

- It opens on the **sign-on panel**: your operator ID is filled in if
  `MAREX_OPERATOR` is set, so you type the password and press ENTER.
- Type an **option number** to open a group, then a **transaction code**.
- A code whose required fields are missing opens a **form**: TAB or the
  arrow keys move between fields, ENTER sends, F3 or ESC cancels. Required
  fields are marked `*`; defaults are filled in; password fields show `*`.
- You can always type a full command on the command line instead
  (`ACCT 0131`), as in line mode.
- The answer fills the body; scroll with F7/F8 or PgUp/PgDn. F5 runs the
  last command again, F3 goes back, F12 returns to the menu.

| Key | Does | If your terminal eats the key |
|---|---|---|
| ENTER | run the command line / send the form | |
| F1 | help (in a form: what this transaction does) | type `HELP` |
| F3 | back; on the main menu: exit | ESC, or type `BACK` |
| F5 | run the last command again | type it again |
| F7 / F8 | scroll up / down a page | PgUp / PgDn, or type `UP` / `DOWN` |
| F12 | main menu | type `MENU` |
| TAB, Shift-TAB, arrows | next / previous form field | |
| Ctrl-C | leave at once (signs off) | |

On a Mac keyboard F1-F12 usually need the `fn` key, and some terminal apps
keep a few function keys for themselves; the alternatives in the last column
always work.

### 3.3 One command and exit

```bash
./deploy/marex SYST
./deploy/marex ACCT 0131
./deploy/marex CDST 4471 BLOCKED called at 3am, card lost
```

It signs on, runs the one command, signs off. The **exit status** is 0 when
the command was approved or the inquiry worked, and 1 otherwise, so scripts
can test it. On a terminal it asks for your operator ID and password; in scripts set
`MAREX_OPERATOR` and `MAREX_PASSWORD` ([§10](#10-scripts-and-cron)).

### 3.4 Batch: a file of commands

```bash
./deploy/marex < morning-checks.txt
```

One command per line; lines starting with `#` are comments. The output
echoes each command before its answer, so the result reads like a session
log.

---

## 4. Transaction codes

`HELP` lists them, `HELP <code>` explains one with its fields. The alias
works anywhere the code does. **Role** is the lowest role that may run it
([§7](#7-operators-roles-and-security)). "DB" means a read-only database
inquiry; anything else is the ISO 8583 message the core receives.

### Inquiry

| Code | Alias | What | Sends | Role |
|---|---|---|---|---|
| `BANK` | bank | The bank: identity, branches, every parameter, GL balances, whether the books balance | DB | AUDITOR |
| `CUST [cif\|name\|@tag]` | customer | No argument: every customer. A CIF, a unique name or a payment tag: one customer with their tag, accounts and cards | DB | AUDITOR |
| `ACCT <account>` | account | Balance and the last 10 ledger entries | DB | AUDITOR |
| `STMT <account> [n]` | statement | Statement, oldest first, with opening and closing balance (default 30 entries) | DB | AUDITOR |
| `CARD <pan\|uid\|last4>` | card | Card status, expiry, account, last transactions | DB | AUDITOR |
| `TERM [tid]` | terminal | All terminals, or one with its merchant and last transactions | DB | AUDITOR |
| `TXN <id\|rrn>` | txn | One transaction: its legs, links to reversals, and the CBS trace | DB | AUDITOR |
| `TXNS [n]` | txns | Recent transactions, approved and declined | DB | AUDITOR |
| `MSGS [n]` | messages | The message log: every ISO message in and out of the core | DB | AUDITOR |
| `AUDT [n]` | audit | The audit log: who did what | DB | AUDITOR |
| `OPRS` | operators | Operators, roles, status, failed sign-ons, open sessions | DB | AUDITOR |
| `PARM` | param | Bank parameters (no arguments) | DB | AUDITOR |

### Banking work

| Code | Alias | What | Sends | Role |
|---|---|---|---|---|
| `CUSN <first> <last> [branch]` | newcustomer | Create a customer (CIF) | 0600 / 910000 | OPERATOR |
| `ACOP <cif> [title]` | openaccount | Open a current account | 0600 / 920000 | OPERATOR |
| `CDIS <account> [uid] [name]` | issuecard | Issue a card; link the RFID tag's UID to it | 0600 / 930000 | OPERATOR |
| `CDST <card> <status> [reason]` | cardstatus | ACTIVE, BLOCKED, LOST, STOLEN, CLOSED | 0600 / 940000 | OPERATOR |
| `CDEP <account> <amount> [reason]` | deposit | Cash deposit; the reason shows in the customer's app | 0200 / 210000 | OPERATOR |
| `CWDL <account> <amount> [reason]` | withdraw | Cash withdrawal; the reason shows in the customer's app | 0200 / 010000 | OPERATOR |
| `XFER <from> <to> <amount> [memo]` | transfer | Transfer; `<to>` can be a payment tag (`XFER 0131 @adnan 5`); GL accounts allowed (a staff privilege) | 0200 / 400000 | OPERATOR |
| `PTAG <cif> <@tag> [account]` / `PTAG <cif> RELEASE` | tag | Set or release a customer's payment tag (friends pay them by it in the app) | 0600 / 970000 | OPERATOR |
| `BALQ <account>` | balance | Balance inquiry through the core | 0200 / 310000 | AUDITOR |
| `REVT <tx>` | reverse | Reverse a transaction (posts its mirror image) | 0400 | OPERATOR |
| `TRMR <tid> <merchant> ...` | newterminal | Register a POS terminal (and a new merchant) | 0600 / 950000 | OPERATOR |

### System and administration

| Code | Alias | What | Sends | Role |
|---|---|---|---|---|
| `SYST` | status | The core's status: version, uptime, requests, connections, sessions, switch, log level | 0600 / 992000 | AUDITOR |
| `ECHO` | echo | Is the core alive? (the terminals' heartbeat) | 0800 / 301 | AUDITOR |
| `RECN` | recon | Reconciliation: cached balances against the ledger | 0600 / 960000 | AUDITOR |
| `TCTL <tid> OPEN\|CLOSE\|DECOMMISSION [reason]` | termctl | Close a terminal at once, or let it back | 0600 / 993000 | OPERATOR |
| `AUTH STOP <reason>` / `AUTH RESUME` | payments | Stop or resume all authorizations | 0600 / 994000 | ADMIN |
| `LOGL DEBUG\|INFO\|WARN\|ERROR` | loglevel | The core's log level, until it restarts | 0600 / 995000 | ADMIN |
| `PARM <name> <value>` | param | Change a parameter (`CARD_TXN_LIMIT`, `DEFAULT_OFFLINE_LIMIT`, `P2P_TXN_LIMIT`, `P2P_DAILY_LIMIT` in BAM; `CARD_VALIDITY_MONTHS`) | 0600 / 998000 | ADMIN |
| `OPER <action> <opr> [role] [name]` | operator | ADD, ENABLE, DISABLE, ROLE, PASSWORD | 0600 / 997000 | ADMIN |
| `PASS` | password | Change your own password | 0600 / 997000 | AUDITOR |
| `SETU` | setup | Install the bank (only while it is NEW) | 0600 / 900000 | none yet |
| `SCRP <bank name>` | scrap | Danger zone: scrap the bank | 0600 / 909000 | ADMIN |
| `SIGN <opr>` / `SOFF` | signon / signoff | Sign on, sign off | 0600 / 990000, 991000 | |
| `HELP [code]`, `EXIT` | help, quit | | | |

---

## 5. A morning at the bank, in the console

A friend, Emir, joins; he brings 150 BAM in cash and gets a card. The bar's
Cardputer is registered, and the bank checks its books.

```
OMAR ===> CUSN Emir Hodzic
  CIF .............. 00000001
OMAR ===> ACOP 1
  Account .......... BA397770010000000131
OMAR ===> CDEP 0131 150
  Balance .......... 150.00 BAM
OMAR ===> XFER GL30001001 0131 100 opening allowance
  Balance .......... -100.00 BAM            (the GL side: opening capital)
OMAR ===> CDIS 0131 04A1B2C3
  Card number (PAN)  7770010000000010
  EXPIRY ........... 3012
OMAR ===> TRMR POS00009 BAR MERCHANT_NAME="THE BAR" SETTLEMENT=0228 OFFLINE_LIMIT=15
   MERCHANT BAR "THE BAR" created, settles to BA397770010000000228
   TERMINAL POS00009 registered class=POS merchant=BAR offline_limit=15.00
OMAR ===> STMT 0131
  Opening balance 0.00
  BUS.DATE   TIME     TX NARRATIVE              AMOUNT BALANCE
  2026-12-17 15:16:10  1 CASH DEPOSIT CONSOLE1 +150.00  150.00
  2026-12-17 15:16:10  2 OPENING ALLOWANCE     +100.00  250.00
  Closing balance 250.00
OMAR ===> RECN
  STATUS ........... OK
  BREAKS ........... 0
```

Later Emir loses his card at the bar, and a transfer turns out to have been
a mistake:

```
OMAR ===> CDST 0010 BLOCKED lost at the bar
   CARD 777001******0010 ACTIVE -> BLOCKED lost at the bar
OMAR ===> TXN 2                      (look before you reverse)
OMAR ===> REVT 2
   ORIGINAL tx 2 TRANSFER 100.00 status=POSTED
   CREDIT GL30001001 +100.00 -> 0.00 (entry 5)
   DEBIT  BA397770010000000131 -100.00 -> 150.00 (entry 6)
   COMMIT reversal tx 6 posted; tx 2 marked REVERSED
```

`TXN 2` afterwards still shows the original, now marked REVERSED, with
"Reversed by transaction 6": history is never deleted, only
counter-booked.

---

## 6. Installing the bank

A new installation, or a bank that was just scrapped, is **NEW**: the core
answers `91` to everything except installation and status. Installing it
sets the bank's identity and opens the first business day, in one database
transaction. Real core banking systems are "parameterised" like this once,
before the first customer.

Three ways, all sending the same 0600 / 900000 message:

1. **Web**: the back-office opens on its **Bank setup** page while the bank
   is NEW.
2. **Console, interactively**: `SETU`. It asks for each value, with
   defaults.
3. **Console, from a file**, which you can keep, review and repeat:

   ```bash
   cp deploy/bank-setup.example.ini bank-setup.ini     # edit it
   ./deploy/marex setup --file - < bank-setup.ini
   ```

   Leave `PWD=` out of the file to be asked for the password on a
   terminal. When the file comes in on standard input, as above, there is no
   terminal to ask on, so add `PWD=` for that one run and delete it after.

| Parameter | Default | Fixed after installation? | What it is |
|---|---|---|---|
| `BANK_NAME` | MAREX BANKING SYSTEM | yes | The institution's name. Typed as confirmation to scrap it. |
| `BANK_CODE` | 777 | yes | 3 digits, inside every account number (the IBAN's bank code) |
| `COUNTRY` | BA | yes | ISO 3166; also the IBAN country prefix |
| `BRANCH_CODE` | 001 | yes | Head office. Account numbers and GL accounts carry it (`GL10001001`) |
| `BRANCH_NAME` | MAREX HEAD OFFICE | yes | |
| `BUSINESS_DATE` | today | moves at end of day | The accounting date of the first day |
| `CARD_BIN` | 777001 | yes | First 6 digits of every card number (issuer identification) |
| `CARD_VALIDITY_MONTHS` | 48 | no | Expiry of newly issued cards |
| `CARD_TXN_LIMIT` | 200.00 | no | Largest single online card purchase; above it the core answers `61`. 0 = no limit. Offline advices are not checked (the terminal's own offline limit applies). |
| `DEFAULT_OFFLINE_LIMIT` | 20.00 | no | Offline limit given to newly registered POS terminals |
| `OPR`, `OPR_NAME`, `PWD` | | | The first operator, with role ADMIN |

Currency is BAM (977): the message dialect and the terminals are built for
one currency, so it isn't a setting.

The identity parameters are fixed because they are baked into numbers that
already exist: changing the bank code would make every account number
wrong. To change them, scrap the bank and install it again. The
"no" ones change with `PARM`; the core reads parameters fresh for every
request, so no restart is needed.

---

## 7. Operators, roles and security

### Roles

| Role | May | Typical person |
|---|---|---|
| **AUDITOR** | look: every inquiry, `SYST`, `RECN`, `BALQ`, change own password | someone checking the books |
| **OPERATOR** | the daily work: customers, accounts, cards, cash, transfers, reversals, registering and closing terminals | a teller, back-office clerk |
| **ADMIN** | everything, including the payment switch, log level, parameters, operators and the danger zone | whoever runs the bank |

**The core decides, not the console.** The console is a program on a
server, and programs can be changed; so every message carries the operator's
session, and the core checks the role against what is asked (`63 SECURITY
VIOLATION ... MAY NOT DO ...` if not allowed). The console does not check
roles itself at all.

### Sign-on, sessions, revocation

- **Passwords** are at least 8 characters, stored as bcrypt hashes
  (`pgcrypto`), and never written anywhere in clear: field 48's `PWD=` and
  `SES=` are masked to `****` in the CBS log, the journal, the message log,
  the audit log and the back-office.
- **Sign-on** returns a **session token** (random 128 bits). The core keeps
  only its SHA-256 and checks it on every message. A session ends at
  `SOFF`, when the console exits, or after **60 idle minutes**.
- **Five wrong passwords revoke** the operator (as RACF does on a
  mainframe); even the right password is then refused until an ADMIN types
  `OPER ENABLE <opr>` or uses Administration → Operators in the web.
- An ADMIN cannot disable themselves, or demote or disable the **last active
  ADMIN**.

### The audit log

`AUDT` (or the web's Administration page) shows one row for every
administrative message and every message sent under an operator session,
approved or declined: who, from which terminal, what, the response code,
and the core's last trace line. The database refuses to update or delete
audit rows. Actions from the web back-office show as **(web)**: the
back-office's own channel is trusted as an administrator, because its users
already passed its login.

### Who can do what, honestly

Anyone who can SSH to the server and run `docker` can already do anything
(read `.env`, open `psql`). The console's sign-on does not protect against
them; it gives every action a **name** in the audit log, and it stops one
operator acting with another's rights. That is also how it works in a
real bank: system administrators are controlled by procedure and audit, not
by the application.

**Break-glass** (only if every ADMIN is locked out): on the server,

```bash
docker compose exec postgres psql -U pbos_owner pbos -c \
  "UPDATE cbs.operators SET status = 'ACTIVE', failed_attempts = 0 WHERE operator_id = 'OMAR'"
```

It bypasses the core, and nothing records it. Write down that you did it.

---

## 8. System control

### `SYST`: the core's status

```
 CORE BANKING SYSTEM v0.2.0
  Bank ............. 777 MAREX BANKING SYSTEM   (OPEN)
  Business date .... 2026-12-17
  Authorizations ... OPEN (payments are being approved)
  Started .......... 2026-12-17 15:05:20   up 0d 00h 10m
  Requests ......... 36 since start
  Connections ...... 3 open   operator sessions 1
  Log level ........ INFO   danger zone OFF   database UP
  Connected peers .. 172.18.0.5:40112, 172.18.0.6:51022, 172.18.0.7:39810
```

The peers are the gateway, the back-office and consoles, by their Docker
network addresses.

### `AUTH STOP` / `AUTH RESUME`: the payment switch

`AUTH STOP <reason>` makes the core answer **91 (issuer inoperative)** to
every purchase, offline advice, cash and transfer request, from every
channel, until `AUTH RESUME`. Balance inquiries through the core are 0200
messages too, so they are refused as well. Database inquiries (console and
back-office), administration and **reversals still work**: a reversal gives
money back, and refusing it would leave someone charged.

Banks use this during an incident (a suspected bug, a reconciliation break
being investigated) or around maintenance. `91` is the code that tells a
terminal "the bank is unavailable, not you": the Cardputer may go to
stand-in (offline approval within its limit) and upload later, as described
in [pos-integration.md](pos-integration.md). The switch is stored in
`bank_parameters`, so it survives a restart of the core.

### `TCTL`: one terminal

`TCTL POS00009 CLOSE stolen device` blocks a terminal at once: it gets `58`
to everything but the echo test, sign-on included. `TCTL POS00009 OPEN` lets it back.
`DECOMMISSION` is final. A terminal cannot close itself.

### `LOGL`: how much the core says

`LOGL DEBUG` adds two lines per message to the CBS log (`docker compose logs
-f cbs`): every field in and out, and the whole processing trace. Use it
while chasing a problem, then `LOGL INFO`. A restart resets it.

### `RECN` and `PARM`

`RECN` runs reconciliation on demand: every cached balance against the sum
of its ledger entries, and the whole ledger against zero. `PARM` lists the
parameters; `PARM CARD_TXN_LIMIT 150.00` changes one.

---

## 9. The danger zone

`SCRP` (or the back-office's **Administration → Danger zone**) scraps the
bank:

- every customer, account, card, merchant, terminal, transaction, ledger
  entry, message log row, audit row, operator and session is deleted;
- the CIF, account and card number sequences start again at 1;
- the default bank (777 / 001, NEW) is put back, ready for `SETU`;
- the CBS journal files are **moved**, not deleted, to
  `scrapped-YYYYMMDD-hhmmss/` in the journal volume;
- the first audit row of the new bank records the scrap.

It is guarded three times:

1. the server must allow it: `CBS_DANGER_ZONE=1` in `.env`, then
   `docker compose up -d cbs` to restart the core with it. The default is
   **off**;
2. only an ADMIN (or the web back-office) may send it;
3. you must type the bank's name, exactly, as confirmation.

It runs inside the database as one function (`cbs.scrap_bank`), which is
the only code allowed to bypass the ledger's append-only guards. It does so
for the length of one transaction, so if anything fails, nothing is deleted.

**Turn it off** (`CBS_DANGER_ZONE=0`) once the bank holds money anyone cares
about. A real bank never has this button. Its equivalent is building a new
environment.

Two things it does not touch: the gateway's in-memory queue of pending
reversals (restart the gateway after a scrap if it had any) and the playground's
virtual terminals (re-create the demo bank). To also throw away the database
itself, roles and migrations included:

```bash
docker compose down -v
```

---

## 10. Scripts and cron

For anything unattended, create an operator just for it, with the smallest
role that works (an AUDITOR for checks):

```bash
./deploy/marex OPER ADD CRON AUDITOR "NIGHTLY CHECKS"
```

Put its credentials in `.env` (never in the repository) as `MAREX_OPERATOR`
and `MAREX_PASSWORD`; `deploy/marex` passes them to the console container.

```bash
#!/bin/sh
# /etc/cron.daily/marex-recon: mail someone if the books don't balance
cd /srv/PBOS-cbs || exit 1
if ! ./deploy/marex RECN > /tmp/recon.txt 2>&1 || grep -q BREAK /tmp/recon.txt; then
  mail -s "MAREX reconciliation problem" you@example.com < /tmp/recon.txt
fi
```

A batch file for a morning routine:

```
# morning-checks.txt
SYST
RECN
TXNS 20
AUDT 20
```

```bash
./deploy/marex < morning-checks.txt > "checks-$(date +%F).log"
```

---

## 11. Troubleshooting

| You see | Meaning | Do |
|---|---|---|
| `CBS NOT REACHABLE AT cbs:7000` | the core is not running | `docker compose ps`, `docker compose logs cbs` |
| `DATABASE NOT REACHABLE` | inquiries can't read; actions may still work | `docker compose ps postgres` |
| `THE BANK IS NOT INSTALLED YET` / `RC 91 ... not installed` | the bank is NEW | `SETU` ([§6](#6-installing-the-bank)) |
| `SIGN ON FIRST` | no session | `SIGN <opr>` |
| `RC 63 ... session expired` | 60 idle minutes passed | sign on again |
| `RC 63 ... MAY NOT DO ...` | your role does not allow it | ask an ADMIN |
| `RC 63 ... is now REVOKED` | five wrong passwords | an ADMIN: `OPER ENABLE <opr>` |
| `RC 91 ... authorizations are stopped` | the payment switch is off | `AUTH RESUME` (ADMIN) |
| `RC 58 ... terminal ... is BLOCKED` | that terminal was closed | `TCTL <tid> OPEN` |
| `RC 61 ... exceeds the card transaction limit` | purchase above `CARD_TXN_LIMIT` | `PARM CARD_TXN_LIMIT <amount>` if intended |
| `... MATCHES MORE THAN ONE ACCOUNT` | the last digits are ambiguous | give more digits |
| `full-screen mode needs a terminal` | no TTY (a pipe, or `ssh` without `-t`) | `ssh -t`, or use line mode |
| Function keys do nothing | the terminal app keeps them | ESC, PgUp/PgDn, or the words `BACK`, `UP`, `DOWN`, `MENU` |

The full list of response codes is in the user guide,
[§7](user-guide.md#7-response-codes-what-they-mean-and-what-to-do).

---

## 12. Under the hood

**Where the code is**: `cbs/src/console/` (`marex.pas` main program and line
mode, `concmds.pas` the transaction-code table and every command,
`conscreen.pas` full-screen mode, `conlink.pas` the TCP link, STAN/RRN and
read-only database, `conterm.pas` raw keyboard and password input). The
core side is `cbs/src/system/sysops.pas` (sign-on, roles, system control,
installation, scrap, audit) and `sysstate.pas` (parameters, counters,
connections). Both programs are built by `make -C cbs build` and shipped in
the same image.

**One command table, two front-ends.** Each command declares its fields
once; line mode prompts for missing ones, full-screen mode draws them as a
form.

**As a terminal**: the console is terminal `CONSOLE1`, class `CONSOLE` (set
`MAREX_TERMINAL` to use another registered console). It numbers its own
messages (STAN, starting at a random point so two consoles never collide)
and builds RRNs from them, exactly like a POS.

**The session on the wire**: sign-on returns `SES=<token>` in field 48; the
console appends `SES=<token>` to field 48 of every later request. The core
resolves it before anything else ([internals §5.2](internals.md#52-dispatch-tprocessorhandle)),
attributes the request to the operator (`transactions.operator_id`, the
audit log) and checks the role. A reversal is sent as the original terminal
(field 41), as the back-office does, but still carries the session, so it
is attributed to the operator who ordered it.

| Variable | Default | Meaning |
|---|---|---|
| `MAREX_CBS_HOST`, `MAREX_CBS_PORT` | `CBS_HOST` or 127.0.0.1, 7000 | where the core listens |
| `MAREX_TERMINAL` | CONSOLE1 | the console's terminal ID (must be a CONSOLE-class terminal) |
| `MAREX_DB_HOST`, `_PORT`, `_NAME` | the `CBS_DB_*` values | the database, for inquiries |
| `MAREX_DB_USER`, `MAREX_DB_PASSWORD` | pbos_backoffice | the **read-only** role |
| `MAREX_OPERATOR`, `MAREX_PASSWORD` | | sign on without asking (scripts) |
| `CBS_SPEC_PATH`, `CBS_LIBPQ_PATH` | as for the CBS | the ISO field spec, the PostgreSQL client library |
