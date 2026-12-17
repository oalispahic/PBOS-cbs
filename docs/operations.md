# Operations

First installation on the server, exposure and Cloudflare: [server-setup.md](server-setup.md).

Running MAREX on the home server, watching it, and fixing it.

## Services and ports

| Service | Port | Exposure | Health |
|---|---|---|---|
| postgres | 5432 | `127.0.0.1` only | `pg_isready` (compose healthcheck) |
| migrate | | one-shot at startup | exit code 0 |
| cbs | 7000 | internal network only | 0800 echo (back-office monitor), `marex SYST` |
| console | | on demand (`./deploy/marex`), not started by `up` | |
| ibank (PBOS app) | 8100 app and `/api` · 8101 staff API | 8100 on `127.0.0.1` (point your Cloudflare Tunnel at it); 8101 internal only | `GET :8101/internal/health` |
| gateway | 5000 terminal channel | LAN (`GATEWAY_TERMINAL_BIND`) | `GET :8080/health` (internal) |
| gateway | 8080 HTTP | internal network only | |
| backoffice | 8090 | `127.0.0.1` only (`BACKOFFICE_BIND`) | `GET /health` |

The server already runs other containers; this stack uses about 400 MB of RAM
in total (PostgreSQL is the largest part).

## Everyday commands

```bash
docker compose up -d --build          # deploy / update
docker compose ps                     # what is running
docker compose logs -f cbs            # one service
docker compose logs -f | grep -E 'level=(WARN|ERROR)'
docker compose exec cbs sh -c 'tail -f /var/lib/pbos/journal/CBS-$(date +%Y%m%d).jnl'
docker compose exec postgres psql -U pbos_owner pbos
make e2e                              # run the end-to-end scenarios against the live stack
./deploy/marex                        # the operator console (docs/console.md)
./deploy/marex SYST                   # the core's own status, one command
```

The e2e scenarios create their own customers and terminals (named `E2E...`):
fine on a test server; on the live bank they become permanent ledger history.

## First installation

A new database starts with the bank **not installed** (`BANK_STATUS=NEW`):
the CBS answers `91` to everything except installation. Either open the
back-office (it shows **Bank setup**) or, on the server:

```bash
cp deploy/bank-setup.example.ini bank-setup.ini   # edit: name, codes, BIN, first ADMIN
./deploy/marex SETU                                # interactive, or:
./deploy/marex setup --file - < bank-setup.ini     # needs PWD= in the file for this run
```

What each value means, and which ones can never change afterwards:
[console.md §6](console.md#6-installing-the-bank).

**The danger zone.** `CBS_DANGER_ZONE=1` in `.env` lets an ADMIN scrap the
whole bank (console `SCRP`, back-office Administration page) and start over:
useful while experimenting. Set it to `0` and run `docker compose up -d cbs`
once the bank is in real use. The default, if the variable is missing, is
off.

## The PBOS app for customers

Needs `IBANK_DB_PASSWORD` and `IBANK_INTERNAL_TOKEN` in `.env` (migration 006
stops with an error until the first is set). Point a Cloudflare Tunnel public
hostname at `http://localhost:8100`. Give friends access from the back-office
(Bank structure → *PBOS app access*). Everything else:
[customer-app.md](customer-app.md#4-setting-it-up-on-the-server).

## Reaching the back-office

It listens on the server's localhost. Either tunnel:

```bash
ssh -L 8090:127.0.0.1:8090 you@server     # then http://localhost:8090
```

or put it behind the TLS reverse proxy you already use (Caddy, Traefik,
nginx) and keep basic auth on. Do not publish 8090 directly.

## Reading the monitor

Follow the component map left to right; the first red box or BROKEN link is
where requests die.

| Symptom | Likely cause | Look at |
|---|---|---|
| Gateway DEGRADED, link to CBS BROKEN | CBS container down or restarting | `docker compose logs cbs` |
| CBS DEGRADED (echo answers 91) | CBS up, its database connection is not | `logs cbs` for `db_unavailable`, `logs postgres` |
| CBS DOWN, gateway UP | CBS crashed; it restarts on its own (`unless-stopped`) | `logs cbs` |
| SAF queue has `pending` items | timeout reversals waiting for the CBS | they drain once the CBS answers; `gave_up` needs a manual reversal |
| Many `30` in response codes | a terminal sends malformed messages | message log, filter by terminal |
| Many `58` | unregistered or blocked terminal ID | Bank structure → merchants |
| Books: BREAK | cached balance differs from ledger | Overview → Run reconciliation; never "fix" it by editing rows |

## Backups

The ledger is the bank. Back it up daily and keep the journal files:

```bash
docker compose exec -T postgres pg_dump -U pbos_owner -Fc pbos > pbos-$(date +%F).dump
docker run --rm -v pbos_journal:/j -v "$PWD":/out debian tar czf /out/journal-$(date +%F).tgz -C /j .
```

Restore into an empty database with `pg_restore -d pbos`, then run the migrate
service (it skips what is already applied) and reconcile.

## Upgrading the schema

Add a new numbered file in `db/migrations/` (never edit an applied one).
`docker compose up -d` runs the migrate service first; services start only if
it succeeds.

## Prometheus and Grafana (optional)

The gateway exposes `/metrics` on the internal network: messages by MTI and
response code, CBS latency histogram, timeouts, SAF depth, connected
terminals. If you run Prometheus on the same Docker network, scrape
`gateway:8080`. The back-office proxies it at `/api/monitor/gateway/metrics`.
