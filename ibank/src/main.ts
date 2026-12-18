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
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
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
    // camera=(self): the in-app QR scanner (Scan to pay); nothing else may use it
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  });
  next();
});
app.use(express.json({ limit: '20kb' }));
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, api);
const pub = fileURLToPath(new URL('../public', import.meta.url));
app.get('/sw.js', (_req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(`${pub}/sw.js`); });
// no-cache: the browser revalidates every file (a cheap 304 via ETag), so an update
// reaches phones at once instead of after the old copy's max-age runs out.
app.use(express.static(pub, { setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
// The two QR libraries, straight from node_modules (no CDN: the CSP allows
// scripts from this origin only). qrcode-generator draws codes, jsQR reads them.
const need = createRequire(import.meta.url);
const vendor: Record<string, string> = {
  'qrcode.mjs': `${dirname(need.resolve('qrcode-generator'))}/qrcode.mjs`,
  'jsqr.js': need.resolve('jsqr'),
};
app.get('/vendor/:file', (req, res, next) => {
  const f = vendor[req.params.file];
  if (!f) return next();
  res.set('Cache-Control', 'no-cache');
  res.type('text/javascript').sendFile(f);
});
// Everything else is the app itself, including pay links (/pay/@omar?amount=12.50),
// which the app reads from the address bar and turns into a pre-filled Send.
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
