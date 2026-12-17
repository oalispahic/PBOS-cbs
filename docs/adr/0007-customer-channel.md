# 0007: A separate customer channel, as an installable web app

**Status:** accepted, 2026-12-17

## Context

Friends need their own view of the bank: balance, card, activity, and later
sending money. There's no budget for native apps (no Apple developer
certificates), the server already publishes services through Cloudflare
Tunnel with its own domain, and the project wants to behave the way real
banks do.

## Decision

- **An installable web app (PWA)**, not native apps. Added to the home
  screen, it behaves like an app; one codebase serves phone and desktop.
- **A separate channel service, `ibank`**, between customers and the core,
  as banks separate internet and mobile banking from the core:
  - writes go to the CBS as ISO 8583 from a new terminal class, `CUSTOMER`;
  - reads go through customer views filtered by a transaction-local setting;
  - the service keeps its own data (codes, devices, sessions) in its own
    schema, with its own role.
- **The core enforces ownership**: a CUSTOMER terminal must name the
  customer, and only that customer's accounts and cards can be touched.
- **Login**: staff-issued one-time activation code → a PIN bound to the
  device (secret in an HttpOnly cookie) → server-side sessions, 5 min idle and
  30 min absolute (the PSD2 timings); 5 wrong PINs lock the device. Passkeys
  later.
- **Opaque session tokens, not JWTs**: sessions must be revocable at once.

## Consequences

- One more service and one more database role; the single-writer rule for
  financial data still holds.
- The channel is trusted to say who the customer is; per-channel MACs on the
  core link close that gap later, as for terminals.
- Activation needs a human step (staff hand over a code), which is acceptable,
  even realistic, for a friend bank.
