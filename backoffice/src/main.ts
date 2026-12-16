// MAREX back-office: the bank's internal staff application.
//   /             admin dashboard (static UI in ../public)
//   /api/bank     read-only views of the books
//   /api/ops      operations, sent to the CBS as ISO 8583 messages
//   /api/monitor  health of every component and the message flow
//   /api/playground  virtual POS terminal and guided scenarios

import express, { type NextFunction, type Request, type Response } from 'express';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { makeLogger } from '@pbos/iso8583';
import { config, cbsLink, gatewayLink, db } from './core.ts';
import { bank } from './routes/bank.ts';
import { ops } from './routes/ops.ts';
import { monitor } from './routes/monitor.ts';
import { playground } from './routes/playground.ts';

const log = makeLogger('backoffice');
const app = express();
app.disable('x-powered-by');

// Staff login. Real banks put back-office behind SSO and VPN; for a home
// server, HTTP basic auth over TLS (terminated by your reverse proxy) is the
// minimum. Without BACKOFFICE_PASSWORD the app refuses non-local clients.
function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
app.use((req: Request, res: Response, next: NextFunction) => {
  if (!config.password) {
    const ip = req.socket.remoteAddress ?? '';
    if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return next();
    return res.status(403).send('Back-office has no BACKOFFICE_PASSWORD set; only local access is allowed.');
  }
  const [scheme, encoded] = (req.headers.authorization ?? '').split(' ');
  if (scheme === 'Basic' && encoded) {
    const [user, ...rest] = Buffer.from(encoded, 'base64').toString().split(':');
    if (safeEqual(user, config.user || 'admin') && safeEqual(rest.join(':'), config.password)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="MAREX back-office"').status(401).send('Authentication required');
});

app.use(express.json({ limit: '100kb' }));

app.use((req, _res, next) => {
  if (req.method !== 'GET') log.info('request', { method: req.method, path: req.path });
  next();
});

app.get('/health', (_req, res) => res.json({ status: 'UP', cbsLink: cbsLink.stats.connected, gatewayLink: gatewayLink.stats.connected }));
app.use('/api/bank', bank);
app.use('/api/ops', ops);
app.use('/api/monitor', monitor);
app.use('/api/playground', playground);
app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  log.error('request_failed', { error: err.message });
  res.status(500).json({ error: err.message });
});

cbsLink.on('up', () => log.info('cbs_link_up', { host: config.cbsHost, port: config.cbsPort }));
cbsLink.on('down', () => log.warn('cbs_link_down'));
gatewayLink.on('up', () => log.info('gateway_link_up', { host: config.gatewayHost, port: config.gatewayTerminalPort }));
gatewayLink.on('down', () => log.warn('gateway_link_down'));
cbsLink.connect();
gatewayLink.connect();

const server = app.listen(config.port, config.host, () => {
  log.info('listening', { host: config.host, port: config.port, auth: config.password ? 'basic' : 'local-only' });
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    log.info('shutdown', { signal: sig });
    server.close();
    cbsLink.close();
    gatewayLink.close();
    void db.end();
    process.exit(0);
  });
}
