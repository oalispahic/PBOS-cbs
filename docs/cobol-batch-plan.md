# Plan: end of day and the COBOL batch

**Status:** plan, not built. Decision record:
[adr/0006](adr/0006-cobol-batch-via-files.md).

## In one paragraph

Every night the bank **closes its business day**. The core (Pascal) stops
booking to today, moves the business date to tomorrow, and writes today's
accounts and ledger entries to plain fixed-width text files. A **batch job**
of small COBOL programs then reads those files, checks them, and prints the
bank's paperwork: a trial balance, a statement for every account that moved,
an exceptions report for staff, and later, interest for every customer. COBOL
never connects to the database. Files in, files out, exactly like a mainframe
night shift.

Contents

1. [Why this is how banks do it](#1-why-this-is-how-banks-do-it)
2. [The nightly cycle](#2-the-nightly-cycle)
3. [Step one: end of day in the CBS (Pascal)](#3-step-one-end-of-day-in-the-cbs-pascal)
4. [The files and their record layouts](#4-the-files-and-their-record-layouts)
5. [The COBOL programs](#5-the-cobol-programs)
6. [The job stream: JCL, done with a shell script](#6-the-job-stream-jcl-done-with-a-shell-script)
7. [Where it runs and how it is triggered](#7-where-it-runs-and-how-it-is-triggered)
8. [What you will see in the back-office](#8-what-you-will-see-in-the-back-office)
9. [Phases](#9-phases)
10. [Testing](#10-testing)
11. [Learning COBOL for this project](#11-learning-cobol-for-this-project)
12. [Decisions to make](#12-decisions-to-make)

---

## 1. Why this is how banks do it

A real core bank has two lives:

| | Online day | Batch night |
|---|---|---|
| work | one request at a time, answered in milliseconds | millions of records, processed in sequence |
| examples | card payments, transfers, balance inquiries | interest, fees, statements, regulatory reports, archiving |
| typical tech | CICS transactions (COBOL), today also Java | COBOL programs, chained by **JCL**, scheduled by Control-M or similar |
| talks to | terminals, the database | **files** unloaded from the database, and files for the next program |

The night is split from the day by **end of day (EOD)**: the bank freezes the
business date, so every figure in the night's reports refers to one closed,
unchangeable day. Transactions arriving after the cut-off are dated the next
business day, which is why a card payment at 23:55 can show up on your
statement as the next day.

PBOS already has the online half. This plan adds the night.

---

## 2. The nightly cycle

```
 23:30  trigger (cron, or the "Run end of day" button)
   │
   ▼
 CBS  0600 / 970000  END OF DAY                                  [Pascal]
   ├─ refuse if reconciliation has a break
   ├─ roll BUSINESS_DATE  D → D+1      (every later payment is dated D+1)
   ├─ write extract for D:  ACCTMAST.DAT  TXNDAY.DAT  CONTROL.DAT
   └─ write trigger file READY.FLG     → answer 0610 rc=00
   │
   ▼
 batch scheduler sees READY.FLG → runs job EODJOB for D            [COBOL]
   STEP010  EODVAL    are the files complete? (counts and control totals)
   STEP020  SORTTXN   sort the day's entries by account, then entry
   STEP030  TRIALBAL  trial balance report: does the bank still sum to zero?
   STEP040  STMTGEN   a statement for every account that moved
   STEP050  EXCPRPT   exceptions: overdrawn accounts, offline sales, reversals, large amounts
   STEP060  INTACCR   interest accrual (later phase)  → INTPOST.DAT
   │
   ▼
 reports in out/D…/ , job log with each step's return code
   │
   ▼  (later phase)
 CBS  0600 / 980000  APPLY POSTING FILE INTPOST.DAT for D         [Pascal]
      interest credited through the normal posting engine
```

Nothing in this cycle needs the online bank to stop. Because the CBS handles
one message at a time, the EOD message itself is the cut-off: everything
processed before it belongs to D, everything after to D+1.

---

## 3. Step one: end of day in the CBS (Pascal)

This is the prerequisite and the most important part: without a closed day
there is nothing for the batch to read. No COBOL is involved.

### 3.1 The EOD message

A new administrative code, sent by the back-office (BACKOFFICE terminals only):

| | |
|---|---|
| request | `0600`, processing code `970000`, optional 48 `FORCE=Y` |
| response | `0610`, 48 `CLOSED=YYYY-MM-DD;OPENED=YYYY-MM-DD;ACCOUNTS=n;ENTRIES=n;EXTRACT=path` |
| declines | `12` if the business date is already ahead of the calendar date (you cannot close the future; `FORCE=Y` allows it, for testing); `05` (do not honor) with the `BREAK` lines in the trace if reconciliation fails |

What the CBS does, all while holding its processing lock:

1. Run reconciliation. Any break: refuse, and say which accounts.
2. In one database transaction: read `BUSINESS_DATE` (D), set it to D+1, and
   insert a row into a new `eod_runs` table (date closed, started, finished,
   counts, totals, status).
3. Write the extract for D (section 4) into a temporary directory, then rename
   it to its final name, so a half-written extract can never be picked up.
4. Write `READY.FLG` last. Its presence means "the extract is complete".

Writing the extract after the date has rolled is safe: no new entry can be
dated D any more, so the files describe a day that can no longer change.

### 3.2 Re-running

If the batch fails or the files are lost, `0600 / 975000 RE-EXTRACT` with
48 `DATE=YYYY-MM-DD` writes the files for an already closed day again. It does
not touch the business date. The extract is deterministic: the same day
always produces the same files.

### 3.3 Changes around it

- **Migration `005_end_of_day.sql`**: the `eod_runs` table; grants for
  `pbos_cbs`; the GL account `GL50001001` INTEREST EXPENSE (nature EXPENSE) for
  the interest phase.
- **Configuration**: `CBS_BATCH_DIR` (default `/var/lib/pbos/batch`), a new
  Docker volume shared with the batch container.
- **Back-office**: a "Run end of day" button on the Overview (with a
  confirmation stating the date being closed); last EOD shown in the sidebar.
- **Card expiry** switches from the wall clock to the business date.

---

## 4. The files and their record layouts

### 4.1 Where they live

```
/var/lib/pbos/batch/                      (Docker volume "batch")
  in/D20261217/          written by the CBS, read-only to the batch
    ACCTMAST.DAT         one record per account
    TXNDAY.DAT           one record per ledger entry dated 2026-12-17
    CONTROL.DAT          one control record per data file
    READY.FLG            "complete, go"
  out/D20261217/         written by the batch
    TXNSORT.DAT          work file from STEP020
    TRIALBAL.RPT
    STMT.RPT
    EXCEPT.RPT
    INTPOST.DAT          (interest phase)
    SYSOUT/STEP010.txt … everything each step printed
  jobs/
    EODJOB-D20261217-R1.log   job log: start, each step's return code, end
```

`D20261217` is a nod to mainframe dataset names, which carry the date in a
qualifier.

### 4.2 Format rules

These are the rules every real bank file follows, and the ones COBOL reads
naturally:

- **Fixed width.** Every record of a file has the same length, padded with
  spaces. One record per line (GnuCOBOL's `LINE SEQUENTIAL`), ASCII. A
  mainframe would use EBCDIC and no line breaks; we keep text so you can open
  the files in any editor.
- **No decimal point in amounts.** `PIC 9(13)V99` means 15 digits with an
  *implied* decimal point before the last two: 12.50 is `000000000001250`.
- **Signs are explicit** where a value can be negative: `SIGN LEADING
  SEPARATE` puts `+` or `-` in front, so −12.50 is `-000000000001250`.
- **Debit/credit as a letter** on transaction records: an unsigned amount plus
  `D` or `C`, as in every bank statement file.
- **Control records.** Each data file has a control record giving its record
  count and totals. The first batch step recomputes them and stops the job if
  they disagree. This is the oldest integrity check in banking.

### 4.3 Copybooks: the single source of truth for layouts

In COBOL a record layout lives in a **copybook**, a file other programs `COPY`
in. The copybooks below are the contract between the Pascal extract writer
and the COBOL programs; the Pascal writer is tested against them (section 10).

`batch/copybooks/ACCTREC.cpy`, 200 bytes, one per account:

```cobol
      * ACCTREC - ONE ACCOUNT AT THE END OF THE BUSINESS DAY.
      * WRITTEN BY THE CBS EXTRACT, READ BY THE EOD BATCH. 200 BYTES.
       01  ACCT-REC.
           05  ACCT-NUMBER           PIC X(20).
           05  ACCT-CLASS            PIC X(8).
               88  ACCT-IS-CUSTOMER          VALUE "CUSTOMER".
               88  ACCT-IS-GL                VALUE "GL".
           05  ACCT-GL-NATURE        PIC X(10).
           05  ACCT-CIF              PIC X(8).
           05  ACCT-HOLDER           PIC X(40).
           05  ACCT-STATUS           PIC X(8).
           05  ACCT-OPEN-BAL         PIC S9(13)V99
                                     SIGN LEADING SEPARATE.
           05  ACCT-DR-TOTAL         PIC 9(13)V99.
           05  ACCT-CR-TOTAL         PIC 9(13)V99.
           05  ACCT-CLOSE-BAL        PIC S9(13)V99
                                     SIGN LEADING SEPARATE.
           05  ACCT-ENTRY-COUNT      PIC 9(7).
           05  FILLER                PIC X(37).
```

`batch/copybooks/TXNREC.cpy`, 200 bytes, one per ledger entry:

```cobol
      * TXNREC - ONE LEDGER ENTRY (ONE LEG) BOOKED ON THE BUSINESS DAY.
       01  TXN-REC.
           05  TXN-ENTRY-ID          PIC 9(12).
           05  TXN-TX-ID             PIC 9(12).
           05  TXN-ACCT-NUMBER       PIC X(20).
           05  TXN-BUSINESS-DATE     PIC 9(8).
           05  TXN-BOOKED-AT         PIC X(24).
           05  TXN-TYPE              PIC X(16).
           05  TXN-DC                PIC X.
               88  TXN-IS-DEBIT              VALUE "D".
               88  TXN-IS-CREDIT             VALUE "C".
           05  TXN-AMOUNT            PIC 9(13)V99.
           05  TXN-BAL-AFTER         PIC S9(13)V99
                                     SIGN LEADING SEPARATE.
           05  TXN-OFFLINE           PIC X.
           05  TXN-TERMINAL          PIC X(8).
           05  TXN-RRN               PIC X(12).
           05  TXN-NARRATIVE         PIC X(40).
           05  TXN-TX-STATUS         PIC X(8).
           05  FILLER                PIC X(7).
```

`batch/copybooks/CTLREC.cpy`, 100 bytes, one per data file:

```cobol
      * CTLREC - CONTROL TOTALS FOR ONE EXTRACT FILE.
       01  CTL-REC.
           05  CTL-FILE-ID           PIC X(8).
           05  CTL-BUSINESS-DATE     PIC 9(8).
           05  CTL-RECORD-COUNT      PIC 9(9).
           05  CTL-DEBIT-TOTAL       PIC 9(15)V99.
           05  CTL-CREDIT-TOTAL      PIC 9(15)V99.
           05  CTL-HASH-TOTAL        PIC 9(18).
           05  FILLER                PIC X(23).
```

The **hash total** is the sum of every entry ID in the file: a number with no
business meaning whose only job is to change if a record is lost, added or
altered. Banks still use them.

Balances use the ledger's sign convention (credit positive), so a customer's
money is positive and the vault is negative; the trial balance therefore
still sums to zero.

---

## 5. The COBOL programs

In the order they will be written, easiest first. Each one teaches a few
COBOL ideas, so the project doubles as the course.

| Program | Reads | Writes | Does | COBOL it teaches |
|---|---|---|---|---|
| **EODVAL** | `CONTROL.DAT`, `ACCTMAST.DAT`, `TXNDAY.DAT` | SYSOUT | recounts records, re-adds debits, credits and the hash total, compares with the control records; checks that debits equal credits for the day | divisions, `PIC`, `OPEN`/`READ ... AT END`/`CLOSE`, `PERFORM UNTIL`, `ADD`, `IF`, `DISPLAY`, return codes |
| **SORTTXN** | `TXNDAY.DAT` | `TXNSORT.DAT` | sorts entries by account number, then entry ID | the `SORT` verb (or the job script's `sort`, as JCL's `DFSORT` step would) |
| **TRIALBAL** | `ACCTMAST.DAT` | `TRIALBAL.RPT` | opening, debits, credits, closing per account nature and class; grand total must be zero, otherwise return code 12 | report layout with edited pictures (`-ZZZ,ZZZ,ZZ9.99`), page headers, accumulating totals |
| **STMTGEN** | `ACCTMAST.DAT`, `TXNSORT.DAT` | `STMT.RPT` | one statement per account that moved: opening balance, each entry, closing; proves *opening + credits − debits = closing* for every account | **control-break processing** (the classic batch pattern), matching two sorted files |
| **EXCPRPT** | `ACCTMAST.DAT`, `TXNSORT.DAT`, parameters on `SYSIN` | `EXCEPT.RPT` | customer accounts below zero; offline sales; reversals; single entries above a threshold | `SYSIN` parameter cards, `EVALUATE`, tables (`OCCURS`) |
| **INTACCR** | `ACCTMAST.DAT`, yesterday's `ACCRUAL.DAT`, `SYSIN` rate | today's `ACCRUAL.DAT`, at month end `INTPOST.DAT` | daily interest on positive customer balances (actual/365, rounded half up to the fening); accumulates; at month end writes one posting instruction per account | packed decimal (`COMP-3`), `COMPUTE ... ROUNDED`, the **old master + transactions → new master** update |

Report example, `TRIALBAL.RPT` (132 columns, as on a line printer):

```
MAREX BANKING SYSTEM                     T R I A L   B A L A N C E                       PAGE     1
PROGRAM TRIALBAL   BUSINESS DATE 2026-12-17   RUN 2026-12-17 23:31
----------------------------------------------------------------------------------------------------
NATURE      CLASS     ACCTS          OPENING           DEBITS          CREDITS          CLOSING
ASSET       GL            1          -20.00             0.00             0.00          -20.00
EQUITY      GL            1         -400.00             0.00             0.00         -400.00
INCOME      GL            1            0.00             0.00             0.00            0.00
LIABILITY   CUSTOMER      4          420.00            12.50            12.50          420.00
----------------------------------------------------------------------------------------------------
BANK TOTAL                7            0.00            12.50            12.50            0.00
*** BOOKS BALANCE ***                                                         RETURN CODE 0000
```

Statement example, one account in `STMT.RPT`:

```
ACCOUNT BA39777001000000040713   OMAR DEMO                         CIF 00000001   DATE 2026-12-17
  ENTRY        TX  TYPE             NARRATIVE                         DEBIT      CREDIT      BALANCE
                                    OPENING BALANCE                                           100.00
     31        70  PURCHASE         POS DINNER TABLE POS00003         12.50                    87.50
                                    CLOSING BALANCE                                            87.50
  CHECK  100.00 + 0.00 - 12.50 = 87.50 ......................................................... OK
```

**Interest, once it exists**, comes back into the bank the way it does in a
real core: the batch never posts. It writes `INTPOST.DAT`, a file of posting
instructions (debit `GL50001001` interest expense, credit the customer, amount,
narrative). The CBS applies it with `0600 / 980000`, through the same posting
engine as a card payment, with idempotency key `BATCH:INTACCR:<date>:<seq>`,
so applying the same file twice posts nothing twice.

---

## 6. The job stream: JCL, done with a shell script

On a mainframe, **JCL** (Job Control Language) says which programs run, in what
order, with which files (`DD` statements), and what to do when a step fails.
We will write the same thing as a shell script, `batch/jobs/EODJOB.sh`, keeping
the vocabulary:

```sh
# EODJOB - END OF DAY BATCH FOR BUSINESS DATE $1 (YYYYMMDD)
step STEP010 EODVAL   DD_CONTROL=in/CONTROL.DAT DD_ACCTMAST=in/ACCTMAST.DAT DD_TXNDAY=in/TXNDAY.DAT
step STEP020 SORTTXN  DD_TXNDAY=in/TXNDAY.DAT   DD_TXNSORT=out/TXNSORT.DAT
step STEP030 TRIALBAL DD_ACCTMAST=in/ACCTMAST.DAT DD_REPORT=out/TRIALBAL.RPT
step STEP040 STMTGEN  DD_ACCTMAST=in/ACCTMAST.DAT DD_TXNSORT=out/TXNSORT.DAT DD_REPORT=out/STMT.RPT
step STEP050 EXCPRPT  DD_ACCTMAST=in/ACCTMAST.DAT DD_TXNSORT=out/TXNSORT.DAT DD_REPORT=out/EXCEPT.RPT \
                      SYSIN="LARGE-AMOUNT=0000000005000"
```

- **`DD_` variables are real DD statements.** GnuCOBOL's file-name mapping
  resolves `SELECT ACCTMAST ASSIGN TO "ACCTMAST"` through an environment
  variable named `DD_ACCTMAST`, so the program never contains a path, exactly
  as on z/OS.
- **Return codes** follow the mainframe convention: `0` fine, `4` warning (the
  job continues), `8` error, `12` serious (for example books do not balance),
  `16` abend (a file cannot be opened). Any step above `4` stops the job, like
  JCL's `COND` parameter. COBOL sets it with `MOVE 12 TO RETURN-CODE`.
- **SYSOUT**: each step's output goes to `out/D…/SYSOUT/STEPnnn.txt`.
- **Restart**: `EODJOB.sh 20261217 --restart STEP040` skips the steps that
  already succeeded, as JCL's `RESTART=` does. Every step only reads the
  previous steps' files and overwrites its own, so re-running is safe.
- **Job log**: one line per step with start, end and return code, plus a final
  `JOB EODJOB ENDED MAXCC=0000`, the mainframe operator's first look every
  morning.

---

## 7. Where it runs and how it is triggered

### Layout in the repo

```
batch/
  copybooks/   ACCTREC.cpy TXNREC.cpy CTLREC.cpy ...
  src/         EODVAL.cbl SORTTXN.cbl TRIALBAL.cbl STMTGEN.cbl EXCPRPT.cbl INTACCR.cbl
  jobs/        EODJOB.sh  scheduler.sh
  test/        fixtures/D20990101/*.DAT   expected/*.RPT
  Makefile     build (cobc), test (run fixtures, diff against expected)
  Dockerfile   debian:trixie-slim + GnuCOBOL (Debian's gnucobol package, 3.x)
```

### Containers

A new Compose service `batch`, built from `batch/Dockerfile`, sharing the
`batch` volume with the CBS:

| Service | `batch` volume |
|---|---|
| cbs | read/write `in/` (writes extracts) |
| batch | read `in/`, write `out/` and `jobs/` |
| backoffice | read-only (shows reports and logs) |

The `batch` container runs a tiny **scheduler** loop (`scheduler.sh`): every
30 seconds it looks for an `in/D*/READY.FLG` with no finished job log, and runs
`EODJOB` for that date. Starting a job because a file arrived is a real
pattern ("file trigger" in Control-M), and it means the back-office never needs
permission to start containers: it only asks the CBS to close the day.

### Triggering EOD

- **By hand**: the "Run end of day" button in the back-office.
- **Nightly**: a cron line on the server runs `deploy/eod.sh`, which reads the
  staff login from `.env` and calls the back-office's new `POST /api/ops/eod`
  on localhost. No new moving parts:

  ```bash
  30 23 * * * /opt/pbos/deploy/eod.sh >> /var/log/pbos-eod.log 2>&1
  ```

---

## 8. What you will see in the back-office

- **Overview**: "Run end of day" button; the last EOD's date, time and result.
- **Sidebar**: business date, as now, plus "last EOD".
- **A new "Batch" page** (under The machine):
  - one row per business date: extract written, job state, highest return
    code, duration;
  - the steps of a job with their return codes, and each step's SYSOUT;
  - the reports, rendered on green-bar paper styling, with a download link.

---

## 9. Phases

| Phase | Deliverable | Language | Done when |
|---|---|---|---|
| **B0: End of day** | `970000` and `975000` in the CBS; migration 005; extract writer; `READY.FLG`; Overview button; card expiry by business date | Pascal, SQL, JS | e2e: EOD rolls the date; a payment after EOD is dated D+1; an EOD with a break is refused; extract files match the copybook lengths and control totals |
| **B1: Batch skeleton** | `batch/` with copybooks, **EODVAL**, `EODJOB.sh` with return codes, SYSOUT, restart; Dockerfile; fixtures and golden-file test | COBOL, shell | `make -C batch test` passes; EODVAL returns 0 on a real extract from B0 and 16 on a truncated file |
| **B2: Reports** | **SORTTXN**, **TRIALBAL**, **STMTGEN** | COBOL | golden reports match; TRIALBAL returns 12 on a doctored unbalanced fixture; STMTGEN's check line is OK for every account |
| **B3: Operations** | file-trigger scheduler; Compose service; back-office Batch page | shell, JS | pressing "Run end of day" produces reports in the back-office within a minute, with no manual step |
| **B4: Exceptions and interest** | **EXCPRPT**, **INTACCR**, `980000` apply-posting-file in the CBS, GL 50001 | COBOL, Pascal | interest is accrued daily and posted at month end; applying INTPOST.DAT twice posts once; books still balance |
| **B5: Extras** (optional) | monthly statements; dormancy flags; keep the last N days of files and archive older ones (mainframe "generation data groups"); an EBCDIC export, for fun | COBOL, shell | |

B0 is useful on its own even if no COBOL is ever written: a real business date
and a daily extract are what an accountant would ask for first.

---

## 10. Testing

- **Golden files.** `batch/test/fixtures/D20990101/` holds a small hand-made
  extract (four customers, a dozen entries, including a reversal and an
  offline sale). `make -C batch test` runs the job on it and compares every
  report with `batch/test/expected/`. The run timestamp comes from an
  environment variable so reports are byte-for-byte reproducible.
- **Broken fixtures.** A truncated file (EODVAL → 16), a control total off by
  one fening (EODVAL → 12), an unbalanced day (TRIALBAL → 12).
- **Pascal and COBOL agree.** As with ISO 8583, where both codecs must produce
  identical bytes: an e2e test runs EOD against the Compose stack, then runs
  EODVAL on the real extract and expects return code 0. If the Pascal writer
  and the copybooks ever drift apart, this test fails.
- **Re-running.** Running EODJOB twice for the same date, and restarting from
  a middle step, produce identical output.

---

## 11. Learning COBOL for this project

You do not need to learn "COBOL". You need about fifteen ideas, and the
programs above introduce them a few at a time. Read in this order:

1. **The four divisions.** IDENTIFICATION (name), ENVIRONMENT (which files),
   DATA (what the records and variables look like), PROCEDURE (what to do).
2. **`PIC` clauses.** `X(20)` = 20 characters; `9(7)` = 7 digits; `S9(13)V99`
   = signed, 13 digits, implied decimal point, 2 decimals. Everything has a
   fixed size. This is why the files are fixed width.
3. **Level numbers.** `01` is a record, `05` a field inside it, `88` a named
   condition (`IF ACCT-IS-GL`).
4. **Copybooks** and `COPY`.
5. **Sequential files**: `OPEN`, `READ ... AT END`, `WRITE`, `CLOSE`, `FILE STATUS`.
6. **Loops and decisions**: `PERFORM UNTIL`, `IF`, `EVALUATE`.
7. **Arithmetic**: `ADD`, `SUBTRACT`, `COMPUTE ... ROUNDED`. Decimal, not
   floating point, which is why banks never left COBOL.
8. **Edited pictures** for reports: `-ZZZ,ZZZ,ZZ9.99`.
9. **Control breaks**: when the account number changes, print the previous
   account's totals.
10. **`SORT`**, **`OCCURS`**, **`COMP-3`** when the later programs need them.

The source format will be classic **fixed format**: columns 1 to 6 are a
sequence area, column 7 marks comments (`*`), code starts in column 8 or 12,
and nothing goes past column 72. It looks strange for a day and is exactly
what production COBOL looks like. GnuCOBOL compiles it with
`cobc -x -I copybooks src/EODVAL.cbl`.

A whole first program, to show it is not scary. It reads the account extract
and prints how many accounts it has and what their balances add up to (zero,
if the books balance):

```cobol
       IDENTIFICATION DIVISION.
       PROGRAM-ID. ACCTCNT.
      * COUNT THE ACCOUNTS IN THE EXTRACT AND ADD UP THEIR BALANCES.
       ENVIRONMENT DIVISION.
       INPUT-OUTPUT SECTION.
       FILE-CONTROL.
           SELECT ACCTMAST ASSIGN TO "ACCTMAST"
               ORGANIZATION IS LINE SEQUENTIAL
               FILE STATUS IS WS-ACCT-STATUS.
       DATA DIVISION.
       FILE SECTION.
       FD  ACCTMAST.
           COPY ACCTREC.
       WORKING-STORAGE SECTION.
       01  WS-ACCT-STATUS        PIC XX.
       01  WS-EOF                PIC X VALUE "N".
           88  END-OF-FILE               VALUE "Y".
       01  WS-COUNT              PIC 9(7) VALUE ZERO.
       01  WS-TOTAL              PIC S9(15)V99 VALUE ZERO.
       01  WS-TOTAL-OUT          PIC -(14)9.99.
       PROCEDURE DIVISION.
       MAIN-PARA.
           OPEN INPUT ACCTMAST
           IF WS-ACCT-STATUS NOT = "00"
               DISPLAY "ACCTCNT: CANNOT OPEN ACCTMAST, STATUS "
                   WS-ACCT-STATUS
               MOVE 16 TO RETURN-CODE
               STOP RUN
           END-IF
           PERFORM UNTIL END-OF-FILE
               READ ACCTMAST
                   AT END
                       SET END-OF-FILE TO TRUE
                   NOT AT END
                       ADD 1 TO WS-COUNT
                       ADD ACCT-CLOSE-BAL TO WS-TOTAL
               END-READ
           END-PERFORM
           CLOSE ACCTMAST
           MOVE WS-TOTAL TO WS-TOTAL-OUT
           DISPLAY "ACCOUNTS READ   " WS-COUNT
           DISPLAY "SUM OF BALANCES " WS-TOTAL-OUT
           MOVE 0 TO RETURN-CODE
           STOP RUN.
```

Run it like a job step:

```bash
DD_ACCTMAST=/var/lib/pbos/batch/in/D20261217/ACCTMAST.DAT ./ACCTCNT; echo "RC=$?"
```

Each program will come with a header comment that explains, in plain words,
what it does and which COBOL ideas it introduces, the way the Pascal units do.

Good free references: the *GnuCOBOL Programmer's Guide* (Gary Cutler) and IBM's
*Enterprise COBOL Language Reference* for the "real thing".

---

## 12. Decisions to make

Defaults in bold; none of them blocks phase B0.

| Question | Options |
|---|---|
| When does EOD run? | **23:30 by cron, plus the button** · button only |
| Interest at all? | **yes, a small rate for fun (0.50 % a year), posted monthly** · no |
| Large-amount threshold for the exceptions report | **50.00 BAM** · other |
| How long to keep daily files | **90 days, then archive** · forever |
| COBOL source format | **fixed (authentic)** · free (easier to type) |
