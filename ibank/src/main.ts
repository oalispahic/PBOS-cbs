// PBOS customer channel ("ibank"): serves the PBOS app (an installable web
// app) and its API to customers, and a small internal API to staff tools.
//
//   :8100  the app and /api        published (Cloudflare Tunnel points here)
//   :8101  /internal               the Compose network only (back-office)
//
// It never writes financial data: card actions go to the CBS as ISO 8583
// from terminal IBANK001, which checks the customer owns the card or account.

import express, { type NextFunction, type Request, type Response } from 'express';
import { fileURLToPath } from 'node:url';
import { makeLogger } from '@pbos/iso8583';
import { config, cbsLink, db } from './core.ts';
import { api, internal } from './routes.ts';

const log = makeLogger('ibank');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);   // behind Cloudflare Tunnel / a reverse proxy
app.use((_req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  next();
});
app.use(express.json({ limit: '20kb' }));
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, api);
const pub = fileURLToPath(new URL('../public', import.meta.url));
app.get('/sw.js', (_req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(`${pub}/sw.js`); });
app.use(express.static(pub, { maxAge: '1h' }));
app.get(/^\/(?!api|internal).*/, (_req, res) => res.sendFile(`${pub}/index.html`));

const ops = express();
ops.disable('x-powered-by');
ops.use(express.json({ limit: '10kb' }));
ops.use('/internal', internal);

for (const a of [app, ops]) {
  a.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    log.error('request_failed', { path: req.path, error: err.message });
    res.status(500).json({ error: 'Something went wrong. Try again.' });
  });
}

cbsLink.on('up', () => log.info('cbs_link_up', { host: config.cbsHost, port: config.cbsPort }));
cbsLink.on('down', () => log.warn('cbs_link_down'));
cbsLink.connect();

const s1 = app.listen(config.port, config.host, () => log.info('listening', { host: config.host, port: config.port, cookieSecure: config.cookieSecure }));
const s2 = ops.listen(config.internalPort, config.internalHost, () => log.info('internal_listening', { port: config.internalPort, token: config.internalToken ? 'set' : 'MISSING' }));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { s1.close(); s2.close(); cbsLink.close(); void db.end(); process.exit(0); });
}
