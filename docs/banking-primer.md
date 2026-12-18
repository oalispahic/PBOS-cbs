# Banking primer

How a bank's core actually works, explained through this codebase. Each
section ends with **See it**: where to look in the code and in the dashboard.

---

## 1. The ledger, not the balance

A bank does not store "Omar has 87.50". It stores every movement of money
and *derives* the balance. The list of movements is the **ledger**; one line
is a **ledger entry** (also "posting" or "booking").

Why: six months later someone asks "why does Omar have 87.50?" and the bank
must answer line by line. A balance column cannot answer that; a ledger can.
We still keep a cached balance for speed (`account_balances`), and we
**reconcile** it against the ledger.

**See it:** `db/migrations/001_core_schema.sql` (`ledger_entries`), Bank
structure → click an account → the statement with running balance.

## 2. Double entry

Every transaction has at least two legs, and the legs sum to zero. Money is
never created or destroyed, only moved:

```
Omar pays Adnan 12.50     Omar  -12.50   (debit)
                          Adnan +12.50   (credit)
                                 0.00
```

Consequence: add up *every* ledger entry in the bank and you get zero. If you
don't, something is broken. That single number is the bank's smoke detector.

**See it:** `cbs/src/ledger/posting.pas`; the deferred trigger
`check_transaction_balanced` in `002_ledger_guards.sql`; Overview → "Books:
BALANCED"; any transaction → "Sum of legs: 0".

## 3. Debit, credit and the chart of accounts

"Debit" and "credit" are sides of the ledger, not good and bad. When you
deposit cash, the bank *debits* its cash account (it now holds more cash) and
*credits* your account (it now owes you more).

The bank's own accounts form the **chart of accounts**, kept in the **general
ledger (GL)**. Each has a *nature*:

| Nature | Meaning | Ours |
|---|---|---|
| ASSET | what the bank has | `GL10001001` cash in vault |
| LIABILITY | what the bank owes | every customer account |
| EQUITY | the owners' stake | `GL30001001` opening capital |
| INCOME / EXPENSE | profit and loss | `GL46001001` fee income (unused yet) |

Every customer movement has a GL account on the other side. "Free" opening
allowances for friends come out of EQUITY, and cash handed to the teller goes
into the vault ASSET.

**See it:** `004_static_data.sql`; Overview → Trial balance and General ledger accounts.

## 4. Identifiers

| Thing | Identifier | How it is built |
|---|---|---|
| Customer | **CIF** (Customer Information File number) | `00000007`, bank-wide sequence |
| Account | IBAN-shaped number `BA39 7770 0100 0000 0713` | country, IBAN check digits, bank 777, branch 001, sequence, national check digits (both ISO 7064 MOD 97-10) |
| Card | **PAN** `7770 0100 0000 0044` | **BIN** 777001 (routes to the issuer) + sequence + Luhn check digit |
| Physical token | RFID/NFC **UID** | read from the chip; maps to a card, is not itself the identity |
| Terminal | **TID**, ISO field 41 | `POS00003` |
| Merchant | ISO field 42 | `DINNERTABLE` |

Check digits catch typos before they reach the ledger: a single wrong digit or
a swap of two neighbours fails validation.

**See it:** `cbs/src/accounts/accountnumbers.pas`, `cardnumbers.pas`, and
their tests in `cbs/tests/unittests.pas`.

## 5. Issuer and acquirer

The **issuer** gives the customer a card and holds their money. The
**acquirer** gives the merchant a terminal and collects the money for them. In
the real world they are usually different banks, connected through a card
network (Visa, Mastercard) that routes by BIN. MAREX is both, so a purchase
never leaves the building, but the roles still show: the gateway stamps
itself as acquirer in field 32, and the merchant's purchases settle to its
**settlement account**.

**See it:** Bank structure (issuing side on the left, acquiring on the right).

## 6. ISO 8583

The message standard nearly every card payment in the world travels in. A
message is:

```
MTI      bitmap            fields
0200     3238000108C18000  000000 000000001250 1223193005 ...
```

- **MTI** (message type indicator): `0200` financial request, `0210` its
  response, `0400` reversal, `0800` network management...
- **Bitmap**: 64 bits saying which fields are present (a second bitmap for
  65-128).
- **Fields** ("data elements"): numbered, each with a fixed or prefixed
  length. Field 4 is the amount, 11 the STAN, 39 the response code, 41 the
  terminal.

**See it:** [iso8583.md](iso8583.md); `spec/iso8583/fields.json`; Playground →
any result → **Wire** tab (MTI, bitmap and data coloured) and **Fields** tab.

## 7. STAN, RRN and idempotency

- **STAN** (field 11): the terminal's running counter, 000001-999999.
- **RRN** (field 37): retrieval reference number; with the terminal ID it
  names a transaction forever (`POS00003` + `261223000042`).

Networks are unreliable. A terminal that gets no answer **sends the same
message again**. If the bank processed both, Omar would pay twice. So the bank
remembers every `terminal:RRN` it has seen; a repeat gets the *original
answer replayed*, same auth code, nothing posted. That property is called
**idempotency**.

**See it:** `TryReplay` in `cbs/src/transactions/processor.pas`; Playground →
scenario "Duplicate submission", or press RESEND.

## 8. Authorization and response codes

Before money moves, the bank asks: is this terminal allowed to do this? Is
the card usable? Is the account active? Are there funds? Each "no" is a
**response code** in field 39, defined by ISO 8583:

`00` approved · `51` insufficient funds · `62` restricted (blocked) card ·
`41` lost · `43` stolen · `54` expired · `58` not permitted to terminal ·
`57` not permitted to cardholder · `91` issuer inoperative · `94` duplicate ·
`96` system malfunction · `30` format error.

Declines are recorded too (status `REJECTED`). "What happened to my payment?"
must be answerable even when the answer is "we said no".

**See it:** `cbs/src/authorization/authorize.pas`; Transactions (filter on
REJECTED).

## 9. Reversals: never delete, counter-book

To undo a transaction a bank never deletes it. It posts a **reversal**: a new
transaction with the mirror-image legs, pointing at the original. History
shows both.

```
TX 142  Transfer  Omar -12.50 / Adnan +12.50
TX 143  Reversal  Omar +12.50 / Adnan -12.50   (reverses 142)
```

A reversal is identified through field 90 (original MTI, STAN, transmission
time). Reversing twice is harmless: the second is acknowledged, nothing posts.

**See it:** `HandleReversal` in `processor.pas`; Playground → VOID; a
transaction page → "Reverse (0400)".

## 10. The lost response and the timeout reversal

The most important failure in payments: the bank approves and posts, but the
answer never reaches the terminal. The customer is told "failed" and keeps
their goods... and their money is gone.

The acquirer cannot know whether the bank posted. The only safe move: after a
timeout, **send a reversal anyway** and keep sending it until the bank
acknowledges. If the bank had posted, the reversal undoes it; if not, the bank
answers "no original" (`25`). Undelivered reversals wait in a
**store-and-forward (SAF)** queue.

**See it:** `queueTimeoutReversal` and `drainSaf` in `gateway/src/main.ts`;
Playground → scenario "Lost response"; System monitor → SAF table.

## 11. Offline: recording versus authorizing

A disconnected terminal can **record** a sale and upload it later as an
**advice** (`0220`): "this already happened". The bank must book it even if
the account is now short (a **forced post**). That is why terminals get an
**offline limit** (floor limit): the maximum they may approve without asking.
Several terminals offline at once can still collectively overspend; the limit
caps the damage.

**See it:** Playground → toggle OFFLINE, pay a few times, reconnect & upload;
scenario "Offline capture"; `offline_limit` on `terminals`.

## 12. Business date and end of day

Banks keep a **business date** separate from the calendar. It only moves when
**end of day (EOD)** runs: close the day, reconcile, produce reports, roll the
date. Transactions after the cut-off belong to the next business day. Every
ledger entry carries the business date it was booked on (the "value date").

**See it:** `bank_parameters.BUSINESS_DATE`, `ledger_entries.business_date`;
the sidebar. The EOD batch itself is planned in
[cobol-batch-plan.md](cobol-batch-plan.md).

## 13. Reconciliation

Proving the books are right:

1. each account's cached balance equals the sum of its ledger entries
2. all ledger entries in the bank sum to zero

A mismatch is a **break**. Breaks are reported, never auto-fixed: a human finds
out why, because the cause may be a bug, or fraud.

**See it:** `cbs/src/reconciliation/recon.pas`; Overview → Run reconciliation.

## 14. The journal

Mainframe-era cores write every request and answer to a sequential journal
file before and after processing. It is independent of the database: if the
database is lost or disputed, the journal still says what the bank was asked
and what it answered.

**See it:** `cbs/src/common/journal.pas`;
`docker compose exec cbs tail -f /var/lib/pbos/journal/CBS-$(date +%Y%m%d).jnl`.

## 15. Card data security (PCI DSS)

Card numbers are sensitive. Rules the industry follows, and this project
mostly mirrors: never log a full PAN (we mask to first 6 / last 4); never show
it in staff screens; encrypt or tokenize it at rest (we don't yet, on
purpose, so you can see it in the database).

**See it:** `MaskPan` in `cbs/src/protocol/iso8583.pas`; the message log.

## 16. Paying people: aliases, confirmation of payee, strong authentication

Three ideas from modern payments, all in the PBOS app's *Send*:

- **Alias directories.** Nobody wants to type an IBAN to pay for pizza. Brazil
  (PIX keys), India (UPI IDs), Singapore (PayNow), Wise (Wisetag) and Revolut
  (RevTag) all let you pay a short name that a directory turns into an
  account. The directory belongs to the bank (or the central bank), not the
  app; it answers one exact name at a time so it can't be scraped, and a
  freed name isn't handed to someone else straight away.
- **Confirmation of payee.** Before you pay, the bank tells you whose name is
  on the receiving side. The UK has had it since 2020; the EU made it
  mandatory in October 2025 (*Verification of Payee*). It stops typos and a
  whole family of scams ("I changed banks, pay this account instead").
- **Strong customer authentication with dynamic linking** (PSD2). A payment
  needs two of: something you have (this phone), something you know (the
  PIN), something you are (a fingerprint). And the approval must be tied to
  *this* amount and *this* payee, so a stolen session can't redirect money.
  PBOS asks for the PIN in the same request that carries the amount and the
  payee.

Plus the old one from section 7: **idempotency**. The app makes one key per
payment, so a double tap or a retry after a timeout still pays once.

**QR codes and quishing.** Most real-time payment systems put the payee
into a QR code: PIX in Brazil, UPI in India, the EPC code on SEPA invoices.
The fraud that came with them is **quishing**: a fake code pasted over a real
one, leading to a look-alike site that asks for credentials. The defences
are the ones above: the app only reads codes for its own address, confirms
the payee's name, and the PIN is never typed anywhere else. A code only
fills in the payment; it never approves it.

**See it:** `transactions/paytags.pas` and the `TRANSFER` branch of
`HandleFinancial` in the CBS; `POST /payments` in `ibank/src/routes.ts`;
`ibank/public/js/paylink.js` for pay links;
[customer-app.md §10](customer-app.md#10-paying-friends-tags-and-send) and
[§11](customer-app.md#11-qr-codes-pay-links-and-nfc-stickers).

## Further reading

- *ISO 8583:1987* field list: the Wikipedia article is a good start.
- Martin Kleppmann, "Accounting for computer scientists" (blog post): double entry for programmers.
- Visa / Mastercard public "Merchant" and "Core Rules" documents explain chargebacks, floor limits and reversals from the network side.
