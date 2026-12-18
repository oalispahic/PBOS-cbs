# The PBOS app (customer channel)

The PBOS app is what customers, meaning your friends, use: their balance,
their card (freeze it, cancel it), their activity, and **paying each other by
@tag**, on the phone or on a computer. It is an **installable web app**, so there is nothing to put in an
App Store. On an iPhone: open it in Safari → Share → Add to Home Screen. It
opens full-screen with its own icon, like any bank app.

This document covers how it works, how to set it up and how to give it to
someone. The design it follows is the canvas page "PBOS customer app — mobile
& desktop": a neobank look (Wise and Revolut are the inspiration), lime
accent, light and dark.

Contents

1. [Architecture](#1-architecture)
2. [Logging in: activation, PIN, sessions](#2-logging-in-activation-pin-sessions)
3. [What the core enforces](#3-what-the-core-enforces)
4. [Setting it up on the server](#4-setting-it-up-on-the-server)
5. [Giving a friend the app](#5-giving-a-friend-the-app)
6. [Screens](#6-screens)
7. [API](#7-api)
8. [Security model, honestly](#8-security-model-honestly)
9. [What comes next](#9-what-comes-next)
10. [Paying friends: tags and Send](#10-paying-friends-tags-and-send)

---

## 1. Architecture

```
 phone / browser ──HTTPS──▶ Cloudflare Tunnel ──▶ ibank :8100 ──ISO 8583──▶ CBS :7000
   (PWA)                                           │   terminal IBANK001, class CUSTOMER
                                                   │
                                                   └──SQL──▶ PostgreSQL
                                                        role pbos_ibank:
                                                        - schema ibank (its own data)
                                                        - customer views (read-only)
 back-office ──HTTP──▶ ibank :8101 /internal  (staff API: activation codes; never published)
```

Real banks put internet and mobile banking in their own **channel** layer: it
authenticates customers and talks to the core like any other channel. So the
app is a separate service, `ibank` (Node), and it follows the same rules as
everything else:

- **Changes go to the core** as ISO 8583 messages from terminal `IBANK001`.
  The core checks, posts, logs and audits them.
- **Reads come from customer views** (`v_ibank_accounts`, `v_ibank_cards`,
  `v_ibank_activity`, `v_ibank_declined`, `v_ibank_customer`) that only ever
  return the rows of the customer in the transaction-local setting `ibank.cif`.
  The service sets it at the start of each request (`asCustomer()`), so even
  a query that forgets its `WHERE` clause can't show another customer's
  money. Its role, `pbos_ibank`, has no access to the core tables at all.
- **The channel's own data** (activation codes, devices, sessions) lives in
  schema `ibank`. It isn't financial data, so the single-writer rule (only the
  CBS writes `cbs`) is untouched.

Decision record: [adr/0007-customer-channel.md](adr/0007-customer-channel.md).

---

## 2. Logging in: activation, PIN, sessions

A 4-digit PIN on its own would be weak: anyone could try PINs from anywhere.
Banks make PINs safe by **binding them to a device**, and so does PBOS.

1. **Activation, once per device.** Staff issue a one-time **activation code**
   in the back-office (Bank structure → customer → *PBOS app access* → *Issue
   activation code*). It looks like `SBEN-4F8X`, works **once**, for **24
   hours**, and issuing a new one cancels the old one. It's the paper letter
   banks post. The friend opens the app, enters their **CIF** and the code,
   and chooses a **PIN** (repeated digits and runs like 1234 are refused).
2. **The device gets a secret.** 32 random bytes in an **HttpOnly** cookie
   (`pbos_dev`): page scripts can't read it, and only its SHA-256 is stored.
   The PIN is stored as a scrypt hash.
3. **Daily login: the PIN, on that device.** The server checks the PIN *and*
   the device secret, so a PIN typed anywhere else is worthless. **Five wrong
   PINs lock the device**; staff then issue a new code.
4. **Session.** An opaque random token in an HttpOnly, `SameSite=Strict`
   cookie (`pbos_sid`), kept server-side, so it can be ended at once
   ("Lock", "Remove device", staff signing a device out).

| What | Lifetime | Why |
|---|---|---|
| Session | **5 min idle**, 30 min at most | PSD2's rule for EU banks: at most 5 minutes of inactivity after strong authentication |
| Installed app in the background | locks after 15 s away | what bank apps do |
| Device binding | 90 days, rolling from the last login | then the device needs a new activation code |
| Activation code | 24 h, single use | |

On the device the app locks itself after 5 minutes without a tap, and shows
the PIN pad whenever the server says the session ended. "Not Omar?" on the PIN
screen, and *Remove device* in the profile, revoke the device on the server
and delete its cookies.

**CSRF.** The cookies are `SameSite=Strict`, and every state-changing call
must also carry the header `X-PBOS-App: 1`, which a form on another site
can't send.

**No JWTs in localStorage.** A bank must be able to end a session the moment
a phone is lost; a self-contained token can't be recalled before it expires.

---

## 3. What the core enforces

The channel authenticates the *person*; the core decides what that customer
may *touch*. Terminal class `CUSTOMER` (migration 006):

| Rule | Where | Answer |
|---|---|---|
| Every message from a CUSTOMER terminal names the customer in field 48 `CIF=` | `CheckGates` | `63` without it |
| The customer exists and is ACTIVE | `CheckGates` | `63` / `57` |
| May send: balance inquiry (31), transfer (40), card status (0600 / 940000), its own payment tag (0600 / 970000); nothing else | `ClassAllowed` | `58` |
| Money leaves (or is looked at in) only an account this CIF owns | `RequireOwnedByCustomer` | `57` |
| Other people are paid **only by payment tag** (48 `TO_ALIAS=`); by account number (field 103) only between the customer's own accounts | `HandleFinancial` | `57` |
| What a customer sends from the app stays within `P2P_TXN_LIMIT` per payment and `P2P_DAILY_LIMIT` per business day | `CheckAppLimits` | `61` |
| Card status changes only on this CIF's cards | `ChangeCardStatus` | `57` |
| Freezing sets BLOCKED with reason `FROZEN BY CUSTOMER`; the customer can unfreeze **only their own freeze**. A block the bank put on the card stays until the bank lifts it | `ChangeCardStatus` | `57` |
| Cancelling (LOST, STOLEN, CLOSED) is final, as for staff | `ChangeCardStatus` | |

A frozen card is declined at the terminal with `62`, like any blocked card.
Card actions from the app appear in the back-office audit log (0600 from
`IBANK001`, with the CIF in the detail).

---

## 4. Setting it up on the server

Two new lines in `.env` (the migration refuses to run without the first):

```bash
IBANK_DB_PASSWORD=...        # openssl rand -base64 24
IBANK_INTERNAL_TOKEN=...     # openssl rand -base64 24; the back-office uses it
```

```bash
docker compose up -d --build
```

The app listens on `127.0.0.1:8100` (`IBANK_PORT` to change). Point a
**Cloudflare Tunnel** public hostname at it, e.g. `bank.yourdomain.com →
http://localhost:8100`. HTTPS comes from Cloudflare, and the app sets
`Secure` cookies (`IBANK_COOKIE_SECURE=1`, the default). Use `0` only for
plain-http testing on your own machine. Port 8101 (the staff API) is never
published.

Locally, without Docker:

```bash
IBANK_PORT=8110 IBANK_COOKIE_SECURE=0 IBANK_DB_PASSWORD=... IBANK_INTERNAL_TOKEN=... npm run ibank
```

---

## 5. Giving a friend the app

1. Back-office → **Bank structure** → select the friend → *PBOS app access* →
   **Issue activation code…**. A dialog shows the code. Give it to them in
   person or over a channel you trust, together with their CIF.
2. They open `https://bank.yourdomain.com` and add it to the home screen.
3. *Set up PBOS on this device* → CIF and code → choose a PIN twice.
4. Done. From then on: PIN, and nothing else.

Lost phone? Back-office → the same panel → **Sign out** next to that device
(or the friend signs it out from another device: profile → *Devices with
PBOS*). Forgot PIN or locked out? Issue a new code.

---

## 6. Screens

| Screen | Mobile | Desktop |
|---|---|---|
| Splash | lime, "Connecting to bank 777…" | same |
| Activation | CIF and code, then the PIN pad twice | same, centred |
| PIN login | "Welcome back, Omar", PIN pad, *Forgot PIN?*, *Not Omar?* | same; the keyboard's digits work too |
| Home | greeting, total balance, quick actions (**Send**, **Get paid**, **Scan**, freeze, account details, activity), a "Get your PBOS tag" card until the customer has one, accounts, card row, recent activity | sidebar (with *Send money* and *Get paid*), two columns |
| Send | recent people, *Scan a code* and a tag search → the bank's name for that tag ("The bank confirmed this name") → amount and note, with what's left today → PIN screen naming amount, person and note → "12.50 BAM sent to Adnan" | a side drawer |
| Your tag | choose (a suggestion from the first name), change or remove; from the home card or the profile | drawer |
| Get paid | your QR code (always black on white), optional amount and note that redraw it live, the pay link, *Share link* / *Copy*, and *Write to an NFC sticker* where the browser can (Chrome on Android) or how to do it with an NFC app | drawer |
| Scan to pay | the camera with a frame; a PBOS code opens Send pre-filled; *From a photo* and *Type a tag* when there's no camera | drawer (webcam) |
| Card | the card (frosted when frozen, dark when cancelled), Freeze / Copy account / Activity / Cancel, tag, linked account, expiry | same |
| Cancel card | a bottom sheet: reason → "This can't be undone" → done; *Freeze instead* is offered first | a side drawer |
| Activity | search, filters (All, Card, Transfers, Cash, Declined), grouped by day; declined payments shown in red, reversed ones struck through | same |
| Transaction | amount, who, status, date, the **reason** (a clerk's, or the note a friend wrote), the other side's **PBOS tag**, method, who handled it (you in the app, a teller, the back-office, an operator; never a staff ID), card, reference (RRN), auth code, balance after | drawer |
| Profile | name, CIF, your tag, your QR code, devices with PBOS (sign others out), *Lock now*, *Remove device* | drawer |

Light and dark follow the system and can be switched (moon / sun). The
service worker caches the app shell so it opens instantly, but **never caches
`/api`**: balances always come from the bank. The app's files are served with
`Cache-Control: no-cache`, so phones ask for them on every start (a cheap
"unchanged" answer most of the time) and an update reaches everyone at once.

---

## 7. API

All under `/api`, JSON, same origin. State-changing calls need `X-PBOS-App: 1`.

| Call | Session? | Does |
|---|---|---|
| `GET /device` | no | is this browser an enrolled device; first name for the PIN screen; bank code |
| `POST /activate {cif, code, pin, deviceName}` | no | enrol the device, start a session (rate-limited) |
| `POST /login {pin}` | no | PIN on this device, start a session (rate-limited) |
| `POST /logout` | — | end the session |
| `POST /device/forget` | — | revoke this device, delete its cookies |
| `GET /home` | yes | customer, accounts, cards, total, recent activity, own tag, app limits (`perPayment`, `daily`, `sentToday`, `leftToday`) |
| `GET /activity?limit&account` | yes | ledger legs and declined card payments, newest first |
| `GET /tx/:id` | yes | one of *this customer's* transactions (404 otherwise) |
| `POST /cards/:id/freeze` · `/unfreeze` · `/cancel {reason}` | yes | 0600 / 940000 to the CBS as `IBANK001` with `CIF=` |
| `GET /devices` · `POST /devices/:id/revoke` | yes | the customer's devices |
| `GET /tag` · `POST /tag {tag}` · `POST /tag {release: true}` | yes | own tag (with a suggestion); set or release it: 0600 / 970000 |
| `GET /payees/recent` | yes | people the customer exchanged transfers with who have a tag |
| `GET /payees/:tag` | yes | confirmation of payee: one exact tag → name, initials, `self` (40 lookups per 10 minutes) |
| `POST /payments {key, to, amount, note, pin}` | yes | pay a friend: PIN, then 0200 / 400000 with `TO_ALIAS=` (see section 10) |

Staff API on `:8101/internal` (bearer `IBANK_INTERNAL_TOKEN`):
`POST /activation-codes {cif, issuedBy}`, `POST /devices/:id/revoke`,
`GET /health`.

---

## 8. Security model, honestly

Good, and real-bank-like:
- device binding, PIN lockout, server-side sessions with PSD2 timings;
- `HttpOnly`, `Secure`, `SameSite=Strict` cookies, a CSRF header, rate limits
  on activation and login, a strict Content-Security-Policy (no inline
  scripts);
- the database refuses the channel anything but the logged-in customer's rows;
- the core refuses the channel anything but that customer's cards and
  accounts.

Simplified:
- **The channel is trusted with "who"**: the core believes the `CIF=` that
  `IBANK001` sends. Anyone who can talk to port 7000 can claim to be
  `IBANK001`, the same gap as for every terminal: the fix is a MAC per
  channel (roadmap).
- **Step-up only for payments.** Every payment asks for the PIN again
  (section 10). Cancelling a card still needs only the session; a real bank
  would ask for the PIN there too.
- **Rate limits are in memory**: a restart forgets them. Device lockout is
  in the database and survives restarts.
- **Activation codes are given out by hand**, which is fine for friends; real
  banks post them, or verify identity with a video call.
- **No passkeys yet**, so there's no Face ID (phase 3).

---

## 9. What comes next

| Phase | What |
|---|---|
| **1 (done)** | activation, device-bound PIN, sessions, home, card freeze and cancel, activity, transaction details, devices; back-office codes and sign-out |
| **2a (done)** | payment tags, **Send to a friend** with confirmation of payee, PIN per payment, payment limits ([section 10](#10-paying-friends-tags-and-send)) |
| 2b | **Request / Split the bill**; QR code and pay links for your tag; both account modes: a real account and the "who owes whom" tab ([roadmap](roadmap.md)) |
| 3 | Passkeys (Face ID / Touch ID), desktop login by scanning a QR code with the phone, push notifications ("Adnan paid you 12.50") |

---

## 10. Paying friends: tags and Send

### Tags

A **payment tag** (`@omar`) is a short public name for a customer's account,
the way Wise has the Wisetag and Revolut the RevTag. Countries run the same
idea at scale as **alias directories**: Brazil's PIX keys, India's UPI IDs,
Singapore's PayNow. You pay a name; the directory knows the account; nobody
needs the account number.

The directory is the table `payment_aliases`, and **only the core writes it**
(0600 / 970000, `transactions/paytags.pas`):

- 3 to 20 characters: `a-z 0-9 . _`, starting and ending with a letter or
  digit, no two dots or underscores in a row; case doesn't matter; the `@`
  is optional. A few words are reserved (`bank`, `admin`, `marex`,
  `support`…) so nobody can pose as the bank.
- One tag per customer. Choosing a new one releases the old one.
- It pays into the customer's first open account unless another is given.
- A **released tag is quarantined for 90 days**: nobody else can take it, so
  money a friend sends to an old tag can't reach a stranger who grabbed it.
  Its old owner may take it back.
- Customers choose their own in the app; staff can set or release one in the
  back-office (Bank structure → *Payment tag*) or the console (`PTAG`).

### Finding people without exposing everyone

The app can't browse the directory. It gets three things only:

1. **One exact tag → a name** (`ibank_find_payee`, a database function, the
   only way the channel can read the directory). `@ad` finds nobody. 40
   lookups per 10 minutes, across all tags, so nobody can walk the list.
2. **Recent people**: those the customer has already sent money to or got
   money from, if they have a tag (`v_ibank_recent_payees`).
3. Never an account number. The app shows the payee's name before any amount
   is typed: **confirmation of payee**, which the EU made mandatory for bank
   transfers in October 2025 as *Verification of Payee*. It catches the
   classic mistake of paying the wrong person.

### One payment, step by step

```
App                         ibank                               CBS
 │ Send → @adnan              │                                   │
 │──── GET /payees/adnan ────▶│ ibank_find_payee('adnan')          │
 │◀─── "Adnan Demo" ──────────│                                   │
 │ 12.50, "Friday pizza", PIN │                                   │
 │── POST /payments {key,…} ─▶│ PIN right? (5 wrong = locked)      │
 │                            │ ibank.payments: key → RRN IB…0003  │
 │                            │── 0200/400000 102=Omar's account ─▶│ CIF owns 102?
 │                            │   48 CIF=…;TO_ALIAS=adnan;MEMO=…   │ tag → Adnan's account
 │                            │                                   │ limits, funds, post
 │                            │◀────────────── 0210 rc=00 ────────│
 │◀── sent, txId ─────────────│                                   │
```

- **The PIN approves this payment and nothing else.** It travels in the same
  request as the amount and the payee, so it can't be reused for anything
  else. PSD2 calls this *strong customer authentication with dynamic
  linking*. Wrong PINs count towards the same lock as the login: five and
  the device is locked and signed out.
- **Paying twice is impossible.** The app makes one random key per payment
  (`crypto.randomUUID()`). The channel stores it in `ibank.payments` with the
  RRN it chose (`IB` + 10 digits), and every retry with the same key sends
  the same RRN. The core's idempotency check (`terminal:RRN`, as for every
  terminal) answers a repeat with the first answer. A double tap, or *Try
  again* after "we couldn't reach the bank", is one payment. The same key
  with a different amount or payee is refused.
- **The core decides.** ibank never resolves a tag to an account: it passes
  the tag, and the core checks ownership of the source account, resolves the
  tag, checks the limits and the funds, and posts with the same engine as
  everything else. The narrative is the note, or `PAYMENT TO @adnan`: no
  account numbers on either side's statement.
- **The note can't sneak in fields.** Field 48 is `KEY=VALUE;KEY=VALUE`; a `;`
  in a note becomes `,` (`kv()` in the message library), so a note like
  `pizza;CIF=00000002` stays a note.

### Limits

| Parameter | Default | Meaning |
|---|---|---|
| `P2P_TXN_LIMIT` | 500.00 | the most one payment from the app can be |
| `P2P_DAILY_LIMIT` | 1,000.00 | the most a customer can send from the app per business day (posted payments; a reversed one gives its room back) |

`0` means no limit. Change them in the back-office (Administration →
Parameters) or the console (`PARM P2P_DAILY_LIMIT 2000.00`). The core answers
`61` with `REASON=TXN_LIMIT` or `REASON=DAILY_LIMIT;LEFT=…` in field 48, and
the app says how much is left. Staff channels (teller, back-office, console)
are not bound by them.

### What it doesn't do yet

Requests ("Omar asks you for 20.00"), splitting a bill and notifications
are next ([roadmap](roadmap.md)). QR codes and pay links are in
[§11](#11-qr-codes-pay-links-and-nfc-stickers). Payments are between PBOS
customers only, in BAM.

## 11. QR codes, pay links and NFC stickers

### One format: the pay link

```
https://pbos.yourdomain/pay/@omar
https://pbos.yourdomain/pay/@omar?amount=12.50&note=Pizza
```

A QR code, a shared link and an NFC sticker are all this one link. It is how
most of the world pays person to person: PIX in Brazil, UPI in India, Swish
in Sweden and the EPC QR code on SEPA invoices all put "who, how much, what
for" into a QR code that the payer's app reads. Wise and Revolut do the same
with payment links.

- **A link fills in Send; it never pays.** The bank still confirms the name
  behind the tag, the payer can change the amount, and the PIN approves it.
  The Send screen says *Filled in from a pay link. Check the name and the
  amount before you send.*
- **The format lives in one file**, `ibank/public/js/paylink.js`, used by the
  app and by the tests (`ibank/test/paylink.test.ts`). The tag must be a valid
  tag; the amount must be a plain number with at most 2 decimals, or it is
  dropped (never guessed); the note loses control characters and is cut to
  100 characters. The link is ASCII only (`Ćevapi` becomes `%C4%86evapi`),
  which keeps the QR code small.
- **Only links for the app's own address are accepted.** A code for
  `pbos-yourdomain.evil/pay/@omar` is "not a PBOS pay link". That is the
  defence against **quishing**: someone pastes their own QR code or sticker
  over yours, pointing to a look-alike site that asks for your PIN. The PIN
  is only ever typed inside the PBOS app, and the app ignores other sites'
  links.

### Get paid

Home → **Get paid** (or Profile → *Your QR code*) shows your code. Type an
amount and a note and it redraws, so a friend scans "Omar, 8.40, Ćevapi" and
just enters the PIN. *Share link* uses the phone's share sheet (WhatsApp,
Messages…); on a computer it copies the link.

The code is drawn by [qrcode-generator](https://www.npmjs.com/package/qrcode-generator)
(MIT) as an SVG, error correction level M, always black on white, also in
dark mode, because cameras read that best.

### Scan

Home → **Scan** (or *Scan a code* in Send) opens the camera.
[jsQR](https://www.npmjs.com/package/jsqr) (Apache-2.0) looks for a code about
six times a second in a picture scaled down to 720 pixels. A PBOS code stops
the camera and opens Send pre-filled. Safari on the iPhone has no built-in QR
reader for web pages, which is why the app brings its own.

- The camera needs **HTTPS** (or `localhost`). Through the Cloudflare Tunnel
  that is already the case; on `http://192.168.x.x:8100` the camera won't
  start, and the app offers *From a photo* instead.
- The first time, the phone asks whether PBOS may use the camera. If the
  answer was no, the app says where to change it and offers *From a photo*.
- The camera stops as soon as the sheet closes, the app locks or a code is
  found.
- `Permissions-Policy: camera=(self)`: the app's own pages may ask for the
  camera; nothing embedded in them may. Microphone and location stay off.

Both libraries are served by ibank from its own `node_modules`
(`/vendor/qrcode.mjs`, `/vendor/jsqr.js`): the Content-Security-Policy
allows scripts from the app's own address only, so there is no CDN. They
load only when a QR sheet opens.

### Opening a pay link from outside the app

`/pay/…` serves the app. The app reads the link, tidies the address bar (a
reload doesn't start the same payment again) and keeps it for after the
login: the PIN screen says *Enter your PIN to pay @adnan*, and Send opens
pre-filled once you're in.

**The iPhone catch.** iOS opens links, and NFC stickers, in Safari, never in
an app added to the home screen, and the two don't share a login. A friend
who opens your link in Safari sees the activation screen with *A link to pay
@omar 12.50 BAM. Is PBOS on your home screen? Open it there and tap Scan.*
That's why scanning inside the app is the main way on the iPhone. On Android
the same happens unless the app was installed by Chrome, which can open
links in the installed app.

### NFC stickers

An NFC sticker that holds a pay link is a tap-to-pay-me button: stick it on a
phone case, and a friend taps it with their phone to open the link.

- **Writing one.** Chrome on Android can write it from the app: Get paid →
  *Write to an NFC sticker* (Web NFC). Safari can't use NFC at all, so on an
  iPhone write the link with an NFC app such as NFC Tools (*Write → Add a
  record → URL*). Use NTAG213, NTAG215 or NTAG216 stickers; MIFARE Classic
  doesn't work with iPhones.
- **Reading one** needs no app: iPhones since the XS, and Android phones with
  NFC on, show the link when they touch the sticker.
- **Phone to phone is not possible.** An iPhone's NFC has no phone-to-phone
  mode, and acting as a card needs an Apple entitlement meant for licensed
  payment providers. Apple's own Tap to Cash uses private interfaces. Wise
  and Revolut use QR codes and links too.
- A sticker is as easy to swap as a QR code. The same protections apply:
  only your own domain's links are accepted, the bank confirms the name, and
  the PIN stays inside the app.

