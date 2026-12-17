# The PBOS app (customer channel)

The PBOS app is what customers, meaning your friends, use: their balance,
their card (freeze it, cancel it) and their activity, on the phone or on a
computer. It is an **installable web app**, so there is nothing to put in an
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
| May send: balance inquiry (31), transfer (40), card status (0600 / 940000); nothing else | `ClassAllowed` | `58` |
| Money leaves (or is looked at in) only an account this CIF owns | `RequireOwnedByCustomer` | `57` |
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
| Home | greeting, total balance, quick actions (freeze, account details, activity), accounts, card row, recent activity | sidebar, two columns |
| Card | the card (frosted when frozen, dark when cancelled), Freeze / Copy account / Activity / Cancel, tag, linked account, expiry | same |
| Cancel card | a bottom sheet: reason → "This can't be undone" → done; *Freeze instead* is offered first | a side drawer |
| Activity | search, filters (All, Card, Transfers, Cash, Declined), grouped by day; declined payments shown in red, reversed ones struck through | same |
| Transaction | amount, who, status, date, the **reason** a clerk typed (cash and transfers), method, who handled it (a teller, the back-office, an operator; never a staff ID), card, reference (RRN), auth code, balance after | drawer |
| Profile | name, CIF, devices with PBOS (sign others out), *Lock now*, *Remove device* | drawer |

Light and dark follow the system and can be switched (moon / sun). The
service worker caches the app shell so it opens instantly, but **never caches
`/api`**: balances always come from the bank.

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
| `GET /home` | yes | customer, accounts, cards, total, recent activity |
| `GET /activity?limit&account` | yes | ledger legs and declined card payments, newest first |
| `GET /tx/:id` | yes | one of *this customer's* transactions (404 otherwise) |
| `POST /cards/:id/freeze` · `/unfreeze` · `/cancel {reason}` | yes | 0600 / 940000 to the CBS as `IBANK001` with `CIF=` |
| `GET /devices` · `POST /devices/:id/revoke` | yes | the customer's devices |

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
- **No step-up yet.** Cancelling a card needs only the session; in a real bank
  it would ask for the PIN again (phase 2, with sending money).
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
| 2 | **Send to a friend** and **Request / Split the bill**, with step-up (PIN within the last 60 s), signed over amount and payee. Card details behind step-up. Both account modes: a real account and the "who owes whom" tab ([roadmap](roadmap.md)) |
| 3 | Passkeys (Face ID / Touch ID), desktop login by scanning a QR code with the phone, push notifications ("Adnan paid you 12.50") |
