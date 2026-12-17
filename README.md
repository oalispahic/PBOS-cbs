# PBOS: the MAREX Banking System

A deliberately over-engineered payment system for a group of friends, built
the way banks build theirs: a Pascal **core banking system** that posts
double-entry transactions to a ledger, an **ISO 8583** message protocol, an
integration **gateway** with timeout reversals, a **back-office** for staff,
and (soon) a **Cardputer POS** with RFID cards and a thermal printer.

> Someone found a bank's infrastructure diagram in an abandoned server room
> and decided to recreate it for splitting the bill at dinner.

```
  Cardputer POS ──ISO 8583/TCP(+TLS)──▶ Gateway ──ISO 8583/TCP──▶ CBS (Pascal) ──SQL──▶ PostgreSQL
  (C, RFID, SQLite)        :5000         (Node)        :7000      single writer        ledger
                                            ▲                          ▲                  ▲
                                            │ HTTP (status, metrics)   │ ISO 8583         │ SQL, read-only
                                            └──────────────── Back-office (Node) ─────────┘
                                                     admin dashboard · monitor · playground  :8090
```

**The one rule:** the CBS does not "change balances". It posts financial
transactions to a ledger, and a balance is the result of those transactions.

## Quick start (on the server)

```bash
cp .env.example .env        # set real passwords
docker compose up -d --build
```

Then open the back-office through an SSH tunnel (it only listens on the
server's localhost):

```bash
ssh -L 8090:127.0.0.1:8090 you@your-server
```

Browse to http://localhost:8090 and log in with `BACKOFFICE_USER` /
`BACKOFFICE_PASSWORD`. The first time, the back-office shows **Bank setup**:
install the bank (name, codes, card BIN, limits, first administrator). Then
go to **Playground** and press **Create the demo bank**.

The operator console runs on the server itself:

```bash
./deploy/marex          # line mode;  ./deploy/marex -s  for the full-screen mode
```

Customers get the **PBOS app** (an installable web app) on port 8100: point a
Cloudflare Tunnel at it and hand out activation codes from Bank structure.
See [docs/customer-app.md](docs/customer-app.md).

While experimenting, `CBS_DANGER_ZONE=1` in `.env` lets you scrap the bank
and start again (Administration → Danger zone, or `SCRP` in the console).

## What is in the box

| Path | What | Language |
|---|---|---|
| [`cbs/`](cbs/) | Core banking system: ISO 8583 server, validation, authorization, posting engine, reversals, reconciliation, journal, installation, operators and system control; and the operator console `marex` | Free Pascal |
| [`db/`](db/) | PostgreSQL schema, ledger guards (append-only, must-balance), roles, static data, migration runner | SQL |
| [`spec/iso8583/`](spec/iso8583/) | The message dialect: field definitions and code tables. **Loaded at runtime by every component.** | JSON |
| [`gateway/`](gateway/) | Terminal channel, channel policy, hop timing, timeout reversals with store-and-forward, Prometheus metrics, chaos switches | TypeScript |
| [`backoffice/`](backoffice/) | Staff dashboard: bank setup, overview, bank structure, transactions, operations, administration, system monitor, message log, playground | TypeScript + vanilla JS |
| [`ibank/`](ibank/) | The PBOS app for customers (installable web app) and its channel service: activation, PIN login, sessions, card freeze, activity | TypeScript + vanilla JS |
| [`deploy/`](deploy/) | `marex` (opens the console on the server), the bank setup file template, image recipes | Shell, INI |
| [`libs/iso8583/`](libs/iso8583/) | Shared codec, framing, host link and message builders | TypeScript |
| [`tools/e2e/`](tools/e2e/) | End-to-end banking and administration scenarios against a running stack | TypeScript |
| [`docs/`](docs/) | User guide, internals, architecture, banking primer, ISO 8583 dialect, POS integration, operations, COBOL batch plan, decision records | Markdown |

## Documentation

| Read | When you want to |
|---|---|
| [docs/user-guide.md](docs/user-guide.md) | use the back-office: every screen, everyday jobs, response codes, what to do when something fails |
| [docs/customer-app.md](docs/customer-app.md) | understand and run the PBOS app for customers: architecture, login and sessions, giving a friend access |
| [docs/console.md](docs/console.md) | use the operator console on the server: transaction codes, operators and roles, system control, installation, the danger zone, scripting |
| [docs/banking-primer.md](docs/banking-primer.md) | learn the banking ideas; each one points at the code and the screen where you can see it |
| [docs/architecture.md](docs/architecture.md) | get the big picture on one page |
| [docs/internals.md](docs/internals.md) | understand exactly how it works: every process, step, table, and failure path |
| [docs/iso8583.md](docs/iso8583.md) | read or write messages on the wire |
| [docs/pos-integration.md](docs/pos-integration.md) | build the Cardputer POS |
| [docs/server-setup.md](docs/server-setup.md) | put it on the server: what is exposed, Cloudflare Tunnel and Access, nginx, staff access, firewall traps, backups |
| [docs/operations.md](docs/operations.md) | run, monitor, back up and upgrade it on the server |
| [docs/cobol-batch-plan.md](docs/cobol-batch-plan.md) | see the plan for end of day and the COBOL batch |
| [docs/roadmap.md](docs/roadmap.md), [docs/adr/](docs/adr/) | see what comes next and why things were decided |

## Development

Requirements: Free Pascal 3.2.2, Node 24+, PostgreSQL 16+ (or just Docker).

```bash
npm install                  # Node workspaces
make test                    # Pascal unit tests + JS codec tests + type-check
```

Run the pieces natively against a local PostgreSQL:

```bash
# database: create it, then migrate (as the owner)
createdb pbos
PGDATABASE=pbos CBS_DB_PASSWORD=cbs BACKOFFICE_DB_PASSWORD=bo ./db/migrate.sh

# core (macOS: the Makefile points CBS_LIBPQ_PATH at Homebrew's libpq)
CBS_DB_PASSWORD=cbs make -C cbs run

# gateway and back-office
GATEWAY_CHAOS=1 npm run gateway
BACKOFFICE_DB_PASSWORD=bo npm run backoffice      # http://127.0.0.1:8090
```

End-to-end scenarios (13 of them: purchases, duplicates, reversals, lost
responses, blocked cards, channel policy, reconciliation):

```bash
CBS_PORT=7000 GATEWAY_PORT=5000 GATEWAY_HTTP=http://127.0.0.1:8080 npm run test:e2e
make e2e                     # same, inside the Docker Compose network
```

## Status

Working today: everything above, verified end to end. Planned next, in
order: end-of-day batch and business-date roll, the Cardputer POS firmware,
SOAP service channel, maker-checker approvals, and the COBOL batch reports.
See [docs/roadmap.md](docs/roadmap.md).
