// System monitor: is every component alive, how are they connected, and
// where are messages failing? Each check is independent, so one component
// being down never hides the state of the others.

import { Router } from 'express';
import { messages, describeResponse } from '@pbos/iso8583';
import { cbsLink, gatewayLink, channels, config, q, db } from '../core.ts';

export const monitor = Router();
const startedAt = Date.now();

type Check = { status: 'UP' | 'DOWN' | 'DEGRADED'; latencyMs: number | null; detail: string; data?: unknown };

async function timed<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: string; ms: number }> {
  const t0 = performance.now();
  try {
    const value = await fn();
    return { value, ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { error: (err as Error).message, ms: Math.round(performance.now() - t0) };
  }
}

async function checkCbs(): Promise<Check> {
  if (!cbsLink.stats.connected) return { status: 'DOWN', latencyMs: null, detail: `no TCP link to ${config.cbsHost}:${config.cbsPort}`, data: cbsLink.stats };
  const r = await timed(() => cbsLink.request(messages.echo(channels.backoffice), 3000));
  if (r.error) return { status: 'DOWN', latencyMs: r.ms, detail: `echo failed: ${r.error}`, data: cbsLink.stats };
  const rc = r.value!.response.f(39);
  if (rc !== '00') return { status: 'DEGRADED', latencyMs: r.ms, detail: `echo answered ${rc} ${describeResponse(rc)} (CBS up, its database is not)`, data: cbsLink.stats };
  return { status: 'UP', latencyMs: r.ms, detail: `0800 echo -> 0810 rc=00 (${r.value!.response.f(48)})`, data: cbsLink.stats };
}

async function checkGateway(): Promise<Check> {
  const r = await timed(async () => {
    const res = await fetch(`${config.gatewayUrl}/api/status`, { signal: AbortSignal.timeout(2000) });
    return res.json() as Promise<{ status: string; cbsLink: { connected: boolean } }>;
  });
  if (r.error) return { status: 'DOWN', latencyMs: r.ms, detail: `cannot reach ${config.gatewayUrl}: ${r.error}` };
  const s = r.value!;
  return {
    status: s.status === 'UP' ? 'UP' : 'DEGRADED',
    latencyMs: r.ms,
    detail: s.cbsLink.connected ? 'terminal channel open, link to CBS up' : 'running, but its link to the CBS is down',
    data: s,
  };
}

async function checkDatabase(): Promise<Check> {
  const r = await timed(() => q<{ application_name: string; usename: string; state: string | null; backend_start: string }>(
    `SELECT application_name, usename, state, backend_start FROM pg_stat_activity
      WHERE datname = current_database() AND application_name LIKE 'pbos%' ORDER BY application_name`));
  if (r.error) return { status: 'DOWN', latencyMs: r.ms, detail: r.error };
  const apps = [...new Set(r.value!.map((x) => x.application_name))];
  return { status: 'UP', latencyMs: r.ms, detail: `connected components: ${apps.join(', ') || 'none'}`, data: { sessions: r.value, pool: { total: db.totalCount, idle: db.idleCount, waiting: db.waitingCount } } };
}

monitor.get('/', async (_req, res) => {
  const [cbs, gateway, database] = await Promise.all([checkCbs(), checkGateway(), checkDatabase()]);

  const flow = await q(`
    SELECT date_trunc('minute', logged_at) AS minute,
           count(*) FILTER (WHERE direction = 'IN') AS requests,
           count(*) FILTER (WHERE direction = 'OUT' AND response_code = '00') AS approved,
           count(*) FILTER (WHERE direction = 'OUT' AND response_code <> '00') AS declined
      FROM message_log WHERE logged_at > now() - interval '30 minutes'
     GROUP BY 1 ORDER BY 1`).catch(() => []);
  const responseCodes = await q<{ response_code: string; count: number }>(`
    SELECT response_code, count(*)::int AS count FROM message_log
     WHERE direction = 'OUT' AND logged_at > now() - interval '24 hours'
     GROUP BY 1 ORDER BY 2 DESC`).catch(() => []);
  const byChannel = await q(`
    SELECT COALESCE(t.terminal_class, 'UNKNOWN') AS channel, m.acquirer_id, count(*)::int AS messages,
           count(*) FILTER (WHERE m.response_code <> '00')::int AS not_approved,
           round(avg(m.elapsed_us) / 1000.0, 2) AS avg_cbs_ms
      FROM message_log m LEFT JOIN terminals t ON t.terminal_id = m.terminal_id
     WHERE m.direction = 'OUT' AND m.logged_at > now() - interval '24 hours'
     GROUP BY 1, 2 ORDER BY 3 DESC`).catch(() => []);
  const terminals = await q(`SELECT terminal_id, terminal_class, status, signed_on, last_seen_at, offline_limit FROM terminals ORDER BY last_seen_at DESC NULLS LAST`).catch(() => []);

  res.json({
    checkedAt: new Date().toISOString(),
    components: {
      backoffice: { status: 'UP', latencyMs: 0, detail: `uptime ${Math.round((Date.now() - startedAt) / 1000)} s`, data: { cbsLink: cbsLink.stats, gatewayTerminalLink: gatewayLink.stats } },
      gateway, cbs, database,
    },
    flow,
    responseCodes: responseCodes.map((r) => ({ ...r, text: describeResponse(r.response_code) })),
    byChannel,
    terminals,
  });
});

monitor.get('/gateway/exchanges', async (req, res) => {
  try {
    const r = await fetch(`${config.gatewayUrl}/api/exchanges?limit=${Number(req.query.limit ?? 50)}`, { signal: AbortSignal.timeout(2000) });
    res.json(await r.json());
  } catch (err) {
    res.status(502).json({ error: `gateway unreachable: ${(err as Error).message}` });
  }
});

monitor.get('/gateway/metrics', async (_req, res) => {
  try {
    const r = await fetch(`${config.gatewayUrl}/metrics`, { signal: AbortSignal.timeout(2000) });
    res.type('text/plain').send(await r.text());
  } catch (err) {
    res.status(502).type('text/plain').send(`gateway unreachable: ${(err as Error).message}`);
  }
});
