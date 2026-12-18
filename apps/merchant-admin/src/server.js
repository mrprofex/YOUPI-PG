import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDatabase, MerchantRepository, SupportTicketRepository } from '@youpi/db';
import { getAdminToken, safeEqual } from '@youpi/common';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Security headers applied to every response served by the merchant admin. */
const BASE_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'; object-src 'none'"
});

function configuredEmbedAncestors() {
  return String(process.env.YOUPI_EMBED_FRAME_ANCESTORS || '')
    .split(/[\s,]+/)
    .map(value => {
      try {
        const parsed = new URL(value);
        return (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? parsed.origin : '';
      } catch {
        return '';
      }
    })
    .filter(Boolean);
}

function adminSecurityHeaders() {
  const ancestors = configuredEmbedAncestors();
  if (ancestors.length === 0) return BASE_SECURITY_HEADERS;
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': `default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'self' ${ancestors.join(' ')}; base-uri 'none'; form-action 'self'; object-src 'none'`
  };
}

function adaptProxyResponseHeaders(headers) {
  const ancestors = configuredEmbedAncestors();
  if (ancestors.length === 0) return headers;
  const out = { ...headers };
  for (const key of Object.keys(out)) {
    const lower = key.toLowerCase();
    if (lower === 'x-frame-options') {
      delete out[key];
    } else if (lower === 'content-security-policy' && typeof out[key] === 'string') {
      out[key] = out[key].replace(
        /frame-ancestors\s+(?:'self'|'none')(?=\s*;|\s*$)/gi,
        `frame-ancestors 'self' ${ancestors.join(' ')}`
      );
    }
  }
  return out;
}

/** True when the caller presented the admin bearer token in constant time (or ?token= on GET SSE). */
function hasAdminToken(req, url = null, pathname = '') {
  const auth = String(req.headers?.['authorization'] || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return safeEqual(token, getAdminToken());
  }
  // NOTE: the stream token is deliberately NOT accepted from a query parameter. A
  // credential in the URL ends up in access logs, browser history and Referer headers.
  // The dashboards now open the stream with fetch() so the token travels in the
  // Authorization header only.
  return false;
}

/**
 * Strips headers a browser must not be able to spoof when relaying to an internal service.
 */
function sanitizedForwardHeaders(req, targetHost) {
  const headers = { ...req.headers, host: targetHost };
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'x-internal-render' || lower === 'x-internal-token') {
      delete headers[name];
    }
  }
  return headers;
}

// In production, reliably ensure environment variables from .env are loaded if not already provided
if (!process.env.BASE_PAYMENT_API_URL && typeof process.loadEnvFile === 'function') {
  try {
    const rootEnv = path.resolve(__dirname, '../../../.env');
    if (fs.existsSync(rootEnv)) {
      process.loadEnvFile(rootEnv);
    }
  } catch {}
}

export class AdminServer {
  /**
   * @param {{
   *   db?: import('@youpi/db').Database,
   *   apiBaseUrl?: string
   * }} options
   */
  constructor(options = {}) {
    this.db = options.db || (process.env.VERCEL ? null : getDatabase());
    const configuredApiUrl = options.apiBaseUrl || process.env.PAYMENT_API_URL || process.env.BASE_PAYMENT_API_URL;
    if (process.env.VERCEL && !configuredApiUrl) {
      throw new Error('PAYMENT_API_URL must point to the separately hosted Payment API on Vercel.');
    }
    this.apiBaseUrl = configuredApiUrl || 'http://localhost:6100';
    this.merchantRepo = this.db ? new MerchantRepository(this.db) : null;
    this.ticketRepo = this.db ? new SupportTicketRepository(this.db) : null;
    this.htmlTemplatePath = path.join(__dirname, 'views', 'admin.html');
    this.template = fs.readFileSync(this.htmlTemplatePath, 'utf8');
    this.platformTemplatePath = path.join(__dirname, 'views', 'platform.html');
    this.platformTemplate = fs.readFileSync(this.platformTemplatePath, 'utf8');
    this.publicTemplate = fs.readFileSync(path.join(__dirname, 'views', 'public.html'), 'utf8');
    this.workspaceTemplate = fs.readFileSync(path.join(__dirname, 'views', 'workspace.html'), 'utf8');
    this.docsTemplate = fs.readFileSync(path.join(__dirname, 'views', 'docs.html'), 'utf8');
  }

  renderHtml() {
    try {
      this.template = fs.readFileSync(this.htmlTemplatePath, 'utf8');
    } catch {}

    const appName = (process.env.DEFAULT_APP_NAME || '').trim() || 'UPI Flow';
    const primaryColor = (process.env.DEFAULT_PRIMARY_COLOR || '').trim() || '#f47735';

    let html = this.template;
    // Always use empty string '' so client fetch calls hit the merchant admin's own /api proxy!
    // This completely eliminates CORS errors, tunnel downtime 530s, and cross-origin failures.
    const clientApiBase = '';
    html = html.replaceAll('{{API_BASE_URL}}', clientApiBase);
    html = html.replaceAll('{{APP_NAME}}', appName);
    html = html.replaceAll('{{DEFAULT_PRIMARY_COLOR}}', primaryColor);
    return html.replaceAll('YOUPI PG', 'UPI Flow').replaceAll('YouPI PG', 'UPI Flow');
  }

  renderPlatformHtml(pathname) {
    const signingUp = pathname === '/signup';
    const values = {
      AUTH_DOCUMENT_TITLE: signingUp ? 'Create account - UPI Flow' : 'Sign in - UPI Flow',
      AUTH_TITLE: signingUp ? 'Create your account' : 'Welcome back',
      AUTH_SUBTITLE: signingUp ? 'Create your UPI Flow workspace.' : 'Sign in to your UPI Flow workspace.',
      AUTH_SUBMIT: signingUp ? 'Create account' : 'Sign in',
      LOGIN_SELECTED: String(!signingUp),
      REGISTER_SELECTED: String(signingUp),
      DEMO_AUTH_ENABLED: String(process.env.YOUPI_ALLOW_DEMO_AUTH === 'true')
    };
    return this.platformTemplate.replace(/\{\{([A-Z_]+)\}\}/g, (placeholder, key) => values[key] || '');
  }

  createServer() {
    return http.createServer(async (req, res) => {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization'
        });
        res.end();
        return;
      }

      // Health
      if (pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'UP', service: 'merchant-admin' }));
        return;
      }

      const storePath = pathname === '/store' || pathname === '/wallet'
        || pathname === '/order-success' || pathname === '/success'
        || pathname === '/order-failed' || pathname === '/failed'
        || pathname === '/order-suspicious' || pathname === '/suspicious'
        || pathname === '/order-expired' || pathname === '/expired'
        || pathname === '/order-cancelled' || pathname === '/cancelled'
        || pathname.startsWith('/assets/')
        || pathname === '/css/store.css' || pathname === '/js/store.js'
        || pathname === '/openapi.yaml'
        || pathname === '/api/wallet-balance' || pathname === '/api/checkout'
        || pathname === '/api/verify-payment' || pathname === '/api/webhook';
      if (storePath) {
        const storeBaseUrl = process.env.COIN_STORE_URL
          || `http://127.0.0.1:${process.env.COIN_STORE_PORT || 5000}`;
        const targetUrl = new URL(req.url, storeBaseUrl);
        const requestClient = targetUrl.protocol === 'https:' ? https : http;
        const proxyReq = requestClient.request({
          hostname: targetUrl.hostname,
          port: targetUrl.port || undefined,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method,
          headers: sanitizedForwardHeaders(req, targetUrl.host)
        }, proxyRes => {
          res.writeHead(proxyRes.statusCode, adaptProxyResponseHeaders(proxyRes.headers));
          proxyRes.pipe(res);
        });
        proxyReq.on('error', error => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Demo store unavailable', details: error.message }));
          }
        });
        req.pipe(proxyReq);
        return;
      }

      if (pathname === '/help' || pathname === '/support') {
        const helpBaseUrl = process.env.HELP_PORTAL_URL
          || `http://127.0.0.1:${process.env.HELP_PORTAL_PORT || 3001}`;
        const targetUrl = new URL(req.url, helpBaseUrl);
        const requestClient = targetUrl.protocol === 'https:' ? https : http;
        const proxyReq = requestClient.request({
          hostname: targetUrl.hostname,
          port: targetUrl.port || undefined,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method,
          headers: sanitizedForwardHeaders(req, targetUrl.host)
        }, proxyRes => {
          res.writeHead(proxyRes.statusCode, adaptProxyResponseHeaders(proxyRes.headers));
          proxyRes.pipe(res);
        });
        proxyReq.on('error', error => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Help portal unavailable', details: error.message }));
          }
        });
        req.pipe(proxyReq);
        return;
      }

      const checkoutPath = pathname === '/checkout' || pathname.startsWith('/checkout/')
        || pathname.startsWith('/icons/') || pathname.startsWith('/css/') || pathname.startsWith('/js/')
        || pathname === '/youpi.js' || pathname.startsWith('/sdk/');
      if (checkoutPath) {
        const checkoutBaseUrl = process.env.CHECKOUT_PORTAL_URL
          || `http://127.0.0.1:${process.env.CHECKOUT_PORTAL_PORT || 7000}`;
        const targetUrl = new URL(req.url, checkoutBaseUrl);
        const requestClient = targetUrl.protocol === 'https:' ? https : http;
        const proxyReq = requestClient.request({
          hostname: targetUrl.hostname,
          port: targetUrl.port || undefined,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method,
          headers: sanitizedForwardHeaders(req, targetUrl.host)
        }, proxyRes => {
          res.writeHead(proxyRes.statusCode, adaptProxyResponseHeaders(proxyRes.headers));
          proxyRes.pipe(res);
        });
        proxyReq.on('error', error => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Checkout service unavailable', details: error.message }));
          }
        });
        req.pipe(proxyReq);
        return;
      }

      // Admin Tickets API: GET /api/admin/tickets
      if (pathname === '/api/admin/tickets') {
        if (!hasAdminToken(req)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized', code: 'AUTH_REQUIRED' }));
          return;
        }
        if (!this.merchantRepo || !this.ticketRepo) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Local admin database unavailable; use the central API service.' }));
          return;
        }
        const merchants = await this.merchantRepo.findAll();
        const mId = merchants[0]?.id || '00000000-0000-0000-0000-000000000001';
        const tickets = await this.ticketRepo.findTicketsByMerchant(mId);

        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          ...adminSecurityHeaders()
        });
        res.end(JSON.stringify(tickets));
        return;
      }

      // Merged Control Center Supervisor Proxy: /api/services/* and /api/logs/stream -> Control Center on port 8090
      // Relaying this unauthenticated would republish process control and every service's
      // stdout/stderr on the internet-facing admin host, so the admin token is required.
      if (pathname.startsWith('/api/services') || pathname === '/api/logs/stream') {
        if (!hasAdminToken(req, url, pathname)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized', code: 'AUTH_REQUIRED' }));
          return;
        }
        const controlCenterUrl = process.env.CONTROL_CENTER_URL || `http://127.0.0.1:${process.env.CONTROL_CENTER_PORT || 8090}`;
        const targetUrl = new URL(req.url, controlCenterUrl);
        const requestClient = targetUrl.protocol === 'https:' ? https : http;
        const forwardHeaders = sanitizedForwardHeaders(req, targetUrl.host);
        if (!forwardHeaders.authorization && !forwardHeaders.Authorization) {
          forwardHeaders.Authorization = `Bearer ${getAdminToken()}`;
        }
        const proxyReq = requestClient.request({
          hostname: targetUrl.hostname,
          port: targetUrl.port || undefined,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method,
          headers: forwardHeaders
        }, (proxyRes) => {
          res.writeHead(proxyRes.statusCode, adaptProxyResponseHeaders(proxyRes.headers));
          proxyRes.pipe(res);
        });

        proxyReq.on('error', (err) => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Control center supervisor unavailable', details: err.message }));
          }
        });

        req.on('data', chunk => proxyReq.write(chunk));
        req.on('end', () => proxyReq.end());
        return;
      }

      // Control Center UI Proxy: /control-center -> Control Center on port 8090
      if (pathname === '/control-center' || pathname === '/control-center/'
        || pathname === '/control-center/dashboard'
        || pathname === '/supervisor'
        || pathname.startsWith('/control-center/fonts/')
        || pathname.startsWith('/control-center/api/')) {
        if (pathname.startsWith('/control-center/api/') && !hasAdminToken(req, url, pathname)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized', code: 'AUTH_REQUIRED' }));
          return;
        }
        const controlCenterUrl = process.env.CONTROL_CENTER_URL || `http://127.0.0.1:${process.env.CONTROL_CENTER_PORT || 8090}`;
        const strippedPath = pathname === '/supervisor'
          ? '/'
          : (pathname.replace(/^\/control-center(?=\/|$)/, '') || '/');
        const targetUrl = new URL(`${strippedPath}${url.search}`, controlCenterUrl);
        const requestClient = targetUrl.protocol === 'https:' ? https : http;
        const forwardHeaders = sanitizedForwardHeaders(req, targetUrl.host);
        if (pathname.startsWith('/control-center/api/') && !forwardHeaders.authorization && !forwardHeaders.Authorization) {
          forwardHeaders.Authorization = `Bearer ${getAdminToken()}`;
        }
        const proxyReq = requestClient.request({
          hostname: targetUrl.hostname,
          port: targetUrl.port || undefined,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method,
          headers: forwardHeaders
        }, (proxyRes) => {
          res.writeHead(proxyRes.statusCode, adaptProxyResponseHeaders(proxyRes.headers));
          proxyRes.pipe(res);
        });
        proxyReq.on('error', (err) => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Control center unavailable', details: err.message }));
          }
        });
        req.pipe(proxyReq);
        return;
      }


      // Stand Proxy: /stand, /stand/print, /stand/qr.svg -> Checkout Portal (Port 7000)
      if (pathname.startsWith('/stand')) {
        const checkoutUrl = process.env.CHECKOUT_PORTAL_URL || 'http://localhost:7000';
        const targetUrl = new URL(req.url, checkoutUrl);
        const requestClient = targetUrl.protocol === 'https:' ? https : http;
        const proxyReq = requestClient.request({
          hostname: targetUrl.hostname,
          port: targetUrl.port || undefined,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method,
          headers: sanitizedForwardHeaders(req, targetUrl.host)
        }, (proxyRes) => {
          res.writeHead(proxyRes.statusCode, adaptProxyResponseHeaders(proxyRes.headers));
          proxyRes.pipe(res);
        });

        proxyReq.on('error', (err) => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Checkout portal unavailable for stand', details: err.message }));
          }
        });

        req.on('data', chunk => proxyReq.write(chunk));
        req.on('end', () => proxyReq.end());
        return;
      }

      // Transparent API Proxy: /api/* -> Payment Core REST API
      if (pathname.startsWith('/api/')) {
        const targetUrl = new URL(req.url, this.apiBaseUrl);
        const requestClient = targetUrl.protocol === 'https:' ? https : http;
        const isPlatformRoute = /^\/api\/v1\/(auth|platform\/me)(\/|$)/.test(pathname);
        let defaultMerchantId = req.headers['x-merchant-id'] || '';
        if (!isPlatformRoute && !defaultMerchantId && this.merchantRepo) {
          const defaultMerchant = this.merchantRepo.getDefault
            ? await this.merchantRepo.getDefault()
            : (await this.merchantRepo.findById('00000000-0000-0000-0000-000000000001') || (await this.merchantRepo.findAll())[0]);
          defaultMerchantId = defaultMerchant?.id || '00000000-0000-0000-0000-000000000001';
        }
        const headers = {
          ...sanitizedForwardHeaders(req, targetUrl.host),
          'x-forwarded-host': req.headers.host || '',
          'x-forwarded-proto': req.headers['x-forwarded-proto'] || 'http'
        };
        if (headers.origin && req.headers.host) {
          try {
            if (new URL(headers.origin).host === req.headers.host) {
              delete headers.origin;
            }
          } catch {}
        }
        if (defaultMerchantId) headers['x-merchant-id'] = defaultMerchantId;
        const proxyReq = requestClient.request({
          hostname: targetUrl.hostname,
          port: targetUrl.port || undefined,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method,
          headers
        }, (proxyRes) => {
          res.writeHead(proxyRes.statusCode, adaptProxyResponseHeaders(proxyRes.headers));
          proxyRes.pipe(res);
        });

        proxyReq.on('error', (err) => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Gateway API unavailable', details: err.message }));
          }
        });

        req.pipe(proxyReq);
        return;
      }

      // Download Android Companion APK
      if (pathname === '/youpi-sms-gateway.apk' || pathname === '/api/v1/admin/sms-gateway/download-apk') {
        const apkCandidates = [
          path.resolve(__dirname, '../public/youpi-sms-gateway.apk'),
          path.resolve(__dirname, '../../payment-api/public/youpi-sms-gateway.apk'),
          path.resolve(__dirname, '../../android-observer-app/youpi-sms-gateway.apk')
        ];
        let apkPath = null;
        for (const p of apkCandidates) {
          if (fs.existsSync(p)) {
            apkPath = p;
            break;
          }
        }
        if (apkPath) {
          const stat = fs.statSync(apkPath);
          res.writeHead(200, {
            'Content-Type': 'application/vnd.android.package-archive',
            'Content-Disposition': 'attachment; filename="youpi-sms-gateway.apk"',
            'Content-Length': stat.size,
            'Access-Control-Allow-Origin': '*'
          });
          const stream = fs.createReadStream(apkPath);
          stream.pipe(res);
          return;
        }
      }

      // Self-hosted UI fonts (CSP blocks third-party font CDNs)
      const fontMatch = /^\/fonts\/(dm-sans|sora)\.woff2$/.exec(pathname);
      if (fontMatch && req.method === 'GET') {
        const fontPath = path.resolve(__dirname, '../public/fonts', `${fontMatch[1]}.woff2`);
        if (fs.existsSync(fontPath)) {
          res.writeHead(200, {
            'Content-Type': 'font/woff2',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff'
          });
          fs.createReadStream(fontPath).pipe(res);
          return;
        }
      }

      if (pathname === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          ...adminSecurityHeaders()
        });
        res.end(this.publicTemplate);
        return;
      }

      if (pathname === '/docs') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          ...adminSecurityHeaders()
        });
        res.end(this.docsTemplate);
        return;
      }

      if (pathname === '/platform') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          ...adminSecurityHeaders()
        });
        res.end(this.workspaceTemplate);
        return;
      }

      // Platform identity pages never grant operator privileges. The operator
      // console below continues using its independent admin bearer-token guard.
      if (['/login', '/signup', '/forgot-password', '/reset-password'].includes(pathname)) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          ...adminSecurityHeaders()
        });
        res.end(this.renderPlatformHtml(pathname));
        return;
      }

      // Operator dashboard: GET /admin
      if (pathname === '/admin') {
        const html = this.renderHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          ...adminSecurityHeaders()
        });
        res.end(html);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Admin Route Not Found');
    });
  }
}
