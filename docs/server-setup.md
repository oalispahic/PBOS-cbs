# Putting MAREX on the server

How to run the bank on your Linux server with Docker Compose, publish only
the customer app through your Cloudflare Tunnel, and keep the back-office,
the core and the database off the internet.

Contents

1. [What is reachable from where](#1-what-is-reachable-from-where)
2. [Install](#2-install)
3. [The production .env](#3-the-production-env)
4. [Docker bypasses ufw: bind addresses matter](#4-docker-bypasses-ufw-bind-addresses-matter)
5. [The customer app through Cloudflare Tunnel](#5-the-customer-app-through-cloudflare-tunnel)
6. [If your tunnel goes through nginx](#6-if-your-tunnel-goes-through-nginx)
7. [Staff access: back-office and console, never public](#7-staff-access-back-office-and-console-never-public)
8. [The Cardputer: LAN only for now](#8-the-cardputer-lan-only-for-now)
9. [Check that nothing else is exposed](#9-check-that-nothing-else-is-exposed)
10. [Backups and updates](#10-backups-and-updates)

---

## 1. What is reachable from where

```
                 internet                         your LAN            the server only
 friends' phones ──HTTPS──▶ Cloudflare ──tunnel──▶ ibank :8100 (127.0.0.1)
 you (staff)     ──HTTPS──▶ Cloudflare Access ──▶ back-office :8090 (127.0.0.1)   or: ssh -L 8090
                                                  Cardputer ──TCP──▶ gateway :5000 (LAN IP)
                                                                                     CBS :7000      (Docker network only)
                                                                                     PostgreSQL :5432 (127.0.0.1)
                                                                                     ibank staff API :8101 (Docker network only)
```

| Service | Listens on | Who reaches it | How |
|---|---|---|---|
| PBOS app (ibank) | `127.0.0.1:8100` | everyone with the link | Cloudflare Tunnel, public hostname |
| Back-office | `127.0.0.1:8090` | you | Cloudflare Access (login first), or an SSH tunnel |
| Operator console | — | you | `ssh` to the server, then `./deploy/marex` |
| Gateway (terminal channel) | your LAN IP `:5000` | the Cardputer at home | direct, LAN only |
| CBS | Docker network `:7000` | the gateway, back-office, ibank, console | **never published** |
| PostgreSQL | `127.0.0.1:5432` | you, for backups | `ssh` + `psql` |

**The CBS has no port on the host at all.** It's only on Compose's private
network, so nothing outside Docker can open a connection to it, through any
tunnel or firewall mistake. Everything reaches it through a service that
authenticates first.

---

## 2. Install

```bash
git clone https://github.com/oalispahic/PBOS-cbs.git /srv/pbos
cd /srv/pbos
cp .env.example .env
```

Edit `.env` as in the next section, then:

```bash
docker compose up -d --build
```

```bash
docker compose ps
```

All of postgres, cbs, gateway, backoffice and ibank should be Up, and
migrate Exited (0). Open the back-office (§7), install the bank (Bank setup
page), add yourself as an operator (Administration).

---

## 3. The production .env

Generate every secret with `openssl rand -base64 24`. Never commit `.env`.

```bash
POSTGRES_PASSWORD=<random>
CBS_DB_PASSWORD=<random>
BACKOFFICE_DB_PASSWORD=<random>
IBANK_DB_PASSWORD=<random>

BACKOFFICE_USER=admin
BACKOFFICE_PASSWORD=<random, long>
BACKOFFICE_BIND=127.0.0.1           # never 0.0.0.0

IBANK_INTERNAL_TOKEN=<random>
IBANK_COOKIE_SECURE=1               # the app is HTTPS through Cloudflare
# IBANK_BIND=127.0.0.1              # the default
# IBANK_PORT=8100

GATEWAY_TERMINAL_BIND=192.168.1.20  # the server's LAN address, see §8
GATEWAY_CHAOS=0                     # no fault switches on a bank people use

CBS_DANGER_ZONE=1                   # while you experiment; 0 once friends use it
```

`MAREX_OPERATOR` / `MAREX_PASSWORD` only if you script the console (cron);
use a dedicated AUDITOR operator for that.

---

## 4. Docker bypasses ufw: bind addresses matter

A trap that catches almost everyone: **ports Docker publishes skip ufw**.
Docker writes its own iptables rules ahead of ufw's, so `ufw deny 8090` does
nothing for a container published on `0.0.0.0:8090`. The protection is the
**bind address** in `compose.yaml`, which this project already sets:

- `127.0.0.1:8090`, `127.0.0.1:8100`, `127.0.0.1:5432`: reachable only from
  the server itself (and so by cloudflared and SSH tunnels running on it);
- `${GATEWAY_TERMINAL_BIND}:5000`: set it to the LAN address, not `0.0.0.0`,
  so a port forward on your router can't expose it;
- the CBS and the staff API (`:8101`): not published at all.

Keep ufw anyway for everything else (`ufw default deny incoming`, `ufw allow
ssh`). Cloudflare Tunnel needs **no** inbound port: cloudflared dials out.

---

## 5. The customer app through Cloudflare Tunnel

In the Cloudflare dashboard → Zero Trust → Networks → Tunnels → your tunnel →
**Public hostname** → Add:

| Field | Value |
|---|---|
| Subdomain / domain | `bank` . `yourdomain.com` |
| Service | `HTTP` · `localhost:8100` (cloudflared on the host) |

If cloudflared runs in Docker instead, `localhost` is its own container. Either
attach it to the Compose network and use `http://ibank:8100`, or use
`http://host.docker.internal:8100` / the host's address.

Then, in the domain's settings:

- **SSL/TLS** → Edge certificates → *Always Use HTTPS* on, *HSTS* on.
- **Caching** → a Cache Rule: if the URI path starts with `/api` → *Bypass
  cache*. Cloudflare doesn't cache JSON by default, and the app sends
  `Cache-Control: no-store`, but the explicit rule removes any doubt.
- Optional, **Security** → WAF → a rate-limiting rule on `/api/login` and
  `/api/activate` (say 20 requests per minute per IP). The app limits too, in
  memory, and locks a device after 5 wrong PINs.

The app trusts `CF-Connecting-IP` for the client's address, and needs nothing
else from Cloudflare. Open `https://bank.yourdomain.com`: you should see the
lime splash, then *Set up PBOS on this device*.

---

## 6. If your tunnel goes through nginx

If your other services already go cloudflared → nginx → service, give the
bank its own server block. It **must** pass the original host and scheme,
because the app sets `Secure` cookies and the browser must see one HTTPS
origin:

```nginx
# /etc/nginx/sites-available/pbos-app   (ln -s into sites-enabled, nginx -t, reload)
server {
    listen 127.0.0.1:8081;                 # cloudflared points at http://localhost:8081
    server_name bank.yourdomain.com;

    client_max_body_size 64k;              # the API takes small JSON only
    server_tokens off;

    location / {
        proxy_pass http://127.0.0.1:8100;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header CF-Connecting-IP  $http_cf_connecting_ip;
        proxy_read_timeout 30s;
    }
}
```

That's all nginx needs. The app sets its own security headers
(Content-Security-Policy, `X-Content-Type-Options`, `Referrer-Policy`), so
don't add a conflicting CSP in nginx. **Do not** add a server block for the
back-office, the gateway or the CBS: they must not be reachable through the
public path at all.

---

## 7. Staff access: back-office and console, never public

The back-office can move money, so it must never be one password away from
the internet. Banks put staff systems behind a VPN or a single-sign-on gate
*and* the application's own login. Two ways, both with no open port:

**A. Cloudflare Access (recommended, since you already use Cloudflare).**
1. Zero Trust → Access → Applications → Add → *Self-hosted*:
   `bo.yourdomain.com`, session duration 8 h.
2. Policy: *Allow* · Include → *Emails* → your address (and anyone you trust).
   Login method: the one-time PIN to email, or Google/GitHub.
3. Tunnel → Public hostname: `bo.yourdomain.com` → `HTTP` · `localhost:8090`.

Cloudflare then refuses every request that hasn't logged in to Access; the
back-office never sees them. After Access you still get the back-office's own
login (`BACKOFFICE_USER` / `BACKOFFICE_PASSWORD`). Create the Access
application **before** the hostname, or it is public for the minutes in
between.

**B. SSH tunnel (zero setup).**

```bash
ssh -L 8090:127.0.0.1:8090 you@server
```

Then open http://localhost:8090 on your laptop. Nothing is exposed, at the
cost of starting the tunnel each time.

**The operator console** is SSH only, by design:

```bash
ssh -t you@server 'cd /srv/pbos && ./deploy/marex'
```

**The CBS** has no access path from outside at all (§1). To see it, use the
console (`SYST`), the back-office's System monitor, or
`docker compose logs -f cbs` on the server.

---

## 8. The Cardputer: LAN only for now

The terminal channel speaks raw ISO 8583 over TCP, without per-terminal keys
yet. Keep it on your home network: `GATEWAY_TERMINAL_BIND` = the server's LAN
address, and **no router port forward** for 5000. The Cardputer connects to
`192.168.1.20:5000`.

For paying away from home later: put the Cardputer on Tailscale (it runs
Linux) and bind the gateway to the server's Tailscale address. Don't publish
it through Cloudflare until terminals sign their messages (MAC, roadmap).

---

## 9. Check that nothing else is exposed

On the server:

```bash
sudo ss -tlnp | grep -E ':(5000|5432|7000|8090|8100|8101)\b'
```

Expect: `127.0.0.1:5432`, `127.0.0.1:8090` and `127.0.0.1:8100` (docker-proxy),
`192.168.1.20:5000`, and nothing for 7000 or 8101.

From a machine outside your network (or a phone on mobile data):

```bash
nmap -Pn -p 5000,5432,7000,8090,8100,8101 <your public IP>
```

Every port should be filtered or closed. Then
`https://bank.yourdomain.com` works, and `https://bo.yourdomain.com` asks for
the Cloudflare Access login first.

---

## 10. Backups and updates

Back up nightly: the database, and the journal volume (the independent
record):

```bash
# /etc/cron.daily/pbos-backup
cd /srv/pbos || exit 1
docker compose exec -T postgres pg_dump -U pbos_owner -Fc pbos > /var/backups/pbos-$(date +%F).dump
docker run --rm -v pbos_journal:/j -v /var/backups:/b debian:trixie-slim tar czf /b/pbos-journal-$(date +%F).tgz -C /j .
find /var/backups -name 'pbos-*' -mtime +30 -delete
```

Restore drill, once, so you know it works (stop the services that hold
connections first: `docker compose stop cbs gateway backoffice ibank`):

```bash
docker compose exec -T postgres pg_restore -U pbos_owner -d pbos --clean < /var/backups/pbos-YYYY-MM-DD.dump
```

**Updating** to a new version:

```bash
git pull && docker compose up -d --build
```

Migrations run by themselves, in order, once each. A new required setting
(like `IBANK_DB_PASSWORD` in migration 006) stops the update with a clear
message until you add it to `.env`.
