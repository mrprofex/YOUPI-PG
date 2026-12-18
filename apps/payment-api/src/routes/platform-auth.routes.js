  import crypto from 'node:crypto';
import { PlatformAuthRepository } from '@youpi/db';
import { HttpServer } from '../server.js';

const COOKIE_NAME = 'youpi_platform_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function parseCookies(req) {
  const cookies = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    cookies[key] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}

function setSessionCookie(res, token, expiresAt, req = null) {
  const isHttps = String(req?.headers?.['x-forwarded-proto'] || '').toLowerCase() === 'https';
  const sameSite = isHttps ? 'SameSite=None; Secure' : (process.env.NODE_ENV === 'production' ? 'SameSite=Lax; Secure' : 'SameSite=Lax');
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; ${sameSite}; Path=/; Max-Age=${Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000))}`);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

function publicUser(session) {
  return session ? {
    id: session.user.id,
    name: session.user.name,
    email: session.user.email,
    googleLinked: Boolean(session.user.googleSubject)
  } : null;
}

export function registerPlatformAuthRoutes(server, ctx) {
  const repo = ctx.platformAuthRepo || new PlatformAuthRepository(ctx.db);

  async function currentSession(req) {
    const cookies = parseCookies(req);
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    return await repo.findSession(cookies[COOKIE_NAME] || (bearer ? bearer[1].trim() : null));
  }

  server.post('/api/v1/auth/register', async (req, res) => {
    const body = await HttpServer.parseBody(req);
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const confirmPassword = String(body.confirmPassword || '');
    if (!name || !email || !password || !confirmPassword) {
      HttpServer.json(res, 400, { error: 'Name, email, password and confirmPassword are required.' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      HttpServer.json(res, 400, { error: 'Invalid email address.' });
      return;
    }
    if (password.length < 12) {
      HttpServer.json(res, 400, { error: 'Password must be at least 12 characters.' });
      return;
    }
    if (password !== confirmPassword) {
      HttpServer.json(res, 400, { error: 'Passwords do not match.' });
      return;
    }
    if (body.acceptTerms !== true) {
      HttpServer.json(res, 400, { error: 'Terms acceptance is required.' });
      return;
    }
    try {
      const user = await repo.createUser({ name, email, password, termsAccepted: true });
      const session = await repo.createSession(user.id, {
        ttlMs: SESSION_TTL_MS,
        ipAddress: req.socket?.remoteAddress || null,
        userAgent: req.headers['user-agent'] || null
      });
      setSessionCookie(res, session.token, session.expiresAt, req);
      HttpServer.json(res, 201, { user: publicUser({ user }), expiresAt: session.expiresAt.toISOString() });
    } catch (error) {
      HttpServer.json(res, error.message.includes('already exists') ? 409 : 400, { error: error.message });
    }
  });

  server.post('/api/v1/auth/login', async (req, res) => {
    const body = await HttpServer.parseBody(req);
    const user = await repo.verifyPasswordLogin(body.email, body.password);
    if (!user) {
      HttpServer.json(res, 401, { error: 'Invalid email or password.' });
      return;
    }
    const session = await repo.createSession(user.id, {
      ttlMs: SESSION_TTL_MS,
      ipAddress: req.socket?.remoteAddress || null,
      userAgent: req.headers['user-agent'] || null
    });
    setSessionCookie(res, session.token, session.expiresAt, req);
    HttpServer.json(res, 200, { user: publicUser({ user }), expiresAt: session.expiresAt.toISOString() });
  });

  server.get('/api/v1/auth/session', async (req, res) => {
    const session = await currentSession(req);
    if (!session) {
      HttpServer.json(res, 401, { error: 'Authentication required.', code: 'AUTH_REQUIRED' });
      return;
    }
    HttpServer.json(res, 200, { user: publicUser(session), expiresAt: session.expiresAt.toISOString() });
  });

  server.post('/api/v1/auth/logout', async (req, res) => {
    const cookies = parseCookies(req);
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    await repo.revokeSession(cookies[COOKIE_NAME] || (bearer ? bearer[1].trim() : null));
    clearSessionCookie(res);
    HttpServer.json(res, 200, { loggedOut: true });
  });

  server.post('/api/v1/auth/password-reset/request', async (req, res) => {
    const body = await HttpServer.parseBody(req);
    const user = await repo.findByEmail(body.email);
    let reset = null;
    if (user) reset = await repo.createPasswordReset(user.id);
    const response = { received: true };
    if (reset && (process.env.NODE_ENV === 'test' || process.env.YOUPI_ALLOW_DEMO_AUTH === 'true')) {
      response.demoResetToken = reset.token;
    }
    HttpServer.json(res, 200, response);
  });

  server.post('/api/v1/auth/password-reset/confirm', async (req, res) => {
    const body = await HttpServer.parseBody(req);
    const password = String(body.password || '');
    if (password.length < 12) {
      HttpServer.json(res, 400, { error: 'Password must be at least 12 characters.' });
      return;
    }
    const user = await repo.consumePasswordReset(body.token, password);
    if (!user) {
      HttpServer.json(res, 400, { error: 'Reset token is invalid or expired.' });
      return;
    }
    HttpServer.json(res, 200, { reset: true });
  });

  server.post('/api/v1/auth/demo/login', async (req, res) => {
    const demoAllowed = process.env.NODE_ENV !== 'production' || process.env.YOUPI_ALLOW_DEMO_AUTH === 'true';
    if (!demoAllowed) {
      HttpServer.json(res, 403, { error: 'Demo authentication is disabled in production.' });
      return;
    }
    let user = await repo.findByEmail('demo@youpi.local');
    if (!user) {
      user = await repo.createUser({
        name: 'Demo Merchant',
        email: 'demo@youpi.local',
        password: 'DemoPassword123!',
        termsAccepted: true
      });
    }
    const session = await repo.createSession(user.id, {
      ttlMs: SESSION_TTL_MS,
      ipAddress: req.socket?.remoteAddress || null,
      userAgent: req.headers['user-agent'] || null
    });
    setSessionCookie(res, session.token, session.expiresAt, req);
    HttpServer.json(res, 200, {
      demo: true,
      user: publicUser({ user }),
      expiresAt: session.expiresAt.toISOString()
    });
  });

  server.get('/api/v1/auth/google/start', async (req, res) => {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const redirectUri = process.env.GOOGLE_REDIRECT_URI;
    if (!clientId || !clientSecret || !redirectUri) {
      res.writeHead(302, { Location: '/login?error=google_unconfigured' });
      res.end();
      return;
    }
    const oauth = await repo.createOAuthState();
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state: oauth.state,
      prompt: 'select_account'
    });
    res.writeHead(302, { Location: `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
    res.end();
  });

  server.get('/api/v1/auth/google/callback', async (req, res) => {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const redirectUri = process.env.GOOGLE_REDIRECT_URI;
    if (!clientId || !clientSecret || !redirectUri) {
      res.writeHead(302, { Location: '/login?error=google_unconfigured' });
      res.end();
      return;
    }
    const state = req.query.state;
    const code = req.query.code;
    if (!state || !code || !await repo.consumeOAuthState(String(state))) {
      res.writeHead(302, { Location: '/login?error=google_failed' });
      res.end();
      return;
    }
    let tokens;
    try {
      const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: String(code),
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code'
        }),
        signal: AbortSignal.timeout(10000)
      });
      if (!tokenResponse.ok) {
        res.writeHead(302, { Location: '/login?error=google_failed' });
        res.end();
        return;
      }
      tokens = await tokenResponse.json();
    } catch {
      res.writeHead(302, { Location: '/login?error=google_failed' });
      res.end();
      return;
    }

    let profile;
    try {
      const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
        signal: AbortSignal.timeout(10000)
      });
      if (!profileResponse.ok) {
        res.writeHead(302, { Location: '/login?error=google_failed' });
        res.end();
        return;
      }
      profile = await profileResponse.json();
    } catch {
      res.writeHead(302, { Location: '/login?error=google_failed' });
      res.end();
      return;
    }
    if (!profile.sub || !profile.email) {
      res.writeHead(302, { Location: '/login?error=google_failed' });
      res.end();
      return;
    }
    if (profile.email_verified !== true) {
      res.writeHead(302, { Location: '/login?error=google_failed' });
      res.end();
      return;
    }
    let user = await repo.findByGoogleSubject(profile.sub);
    if (!user) {
      user = await repo.findByEmail(profile.email);
      if (user) {
        await ctx.db.executeAsync(
          'UPDATE platform_users SET google_subject = ?, updated_at = ? WHERE id = ?',
          [profile.sub, new Date().toISOString(), user.id]
        );
        user = await repo.findById(user.id);
      } else {
        user = await repo.createUser({
          name: profile.name || profile.email.split('@')[0],
          email: profile.email,
          googleSubject: profile.sub,
          termsAccepted: true
        });
      }
    }
    const session = await repo.createSession(user.id, {
      ttlMs: SESSION_TTL_MS,
      ipAddress: req.socket?.remoteAddress || null,
      userAgent: req.headers['user-agent'] || null
    });
    setSessionCookie(res, session.token, session.expiresAt, req);
    const frontend = (process.env.PLATFORM_PUBLIC_URL
      || process.env.BASE_ADMIN_URL
      || process.env.PUBLIC_APP_URL
      || process.env.CHECKOUT_PUBLIC_URL
      || '').trim().replace(/\/+$/, '');
    const destination = frontend ? `${frontend}/platform` : '/platform';
    res.writeHead(302, { Location: destination });
    res.end();
  });

  async function requirePlatformUser(req, res) {
    const session = await currentSession(req);
    if (!session) {
      HttpServer.json(res, 401, { error: 'Authentication required.', code: 'AUTH_REQUIRED' });
      return null;
    }
    return session.user;
  }

  server.get('/api/v1/platform/me/merchants', async (req, res) => {
    const user = await requirePlatformUser(req, res);
    if (!user) return;
    const merchants = ctx.merchantRepo?.findByOwnerUserId
      ? await ctx.merchantRepo.findByOwnerUserId(user.id)
      : [];
    HttpServer.json(res, 200, {
      merchants: merchants.map(merchant => ({
        id: merchant.id,
        name: merchant.businessName,
        businessName: merchant.businessName,
        slug: merchant.slug,
        websiteUrl: merchant.websiteUrl,
        contactEmail: merchant.contactEmail,
        status: merchant.status,
        webhookUrl: merchant.webhookUrl,
        createdAt: merchant.createdAt,
        updatedAt: merchant.updatedAt
      }))
    });
  });

  server.post('/api/v1/platform/me/merchants', async (req, res) => {
    const user = await requirePlatformUser(req, res);
    if (!user) return;
    const body = await HttpServer.parseBody(req);
    const businessName = String(body.businessName || body.name || '').trim();
    const slug = String(body.slug || '').trim().toLowerCase();
    const contactEmail = String(body.contactEmail || user.email).trim().toLowerCase();
    if (!businessName || !slug) {
      HttpServer.json(res, 400, { error: 'businessName and slug are required.' });
      return;
    }
    if (!/^[a-z0-9-]+$/.test(slug)) {
      HttpServer.json(res, 400, { error: 'slug may contain only lowercase letters, digits and hyphens.' });
      return;
    }
    if (await ctx.merchantRepo.findBySlug(slug)) {
      HttpServer.json(res, 409, { error: 'A merchant with this slug already exists.' });
      return;
    }
    const apiKey = `mk_test_${crypto.randomBytes(24).toString('hex')}`;
    const webhookSecret = crypto.randomBytes(32).toString('hex');
    try {
      const merchant = await ctx.merchantRepo.create({
        businessName,
        slug,
        contactEmail,
        contactPhone: body.contactPhone || '',
        websiteUrl: body.websiteUrl || null,
        webhookUrl: body.webhookUrl || null,
        webhookSecret,
        apiKey,
        ownerUserId: user.id,
        status: 'ACTIVE',
        branding: {
          primaryColor: '#f47735',
          appName: businessName,
          logoUrl: null
        }
      });
      await ctx.merchantRepo.update(merchant.id, {
        ownerUserId: user.id,
        websiteUrl: body.websiteUrl || null,
        status: 'ACTIVE'
      });
      HttpServer.json(res, 201, {
        merchant: {
          id: merchant.id,
          name: merchant.businessName,
          businessName: merchant.businessName,
          slug: merchant.slug,
          websiteUrl: body.websiteUrl || null,
          status: 'ACTIVE',
          sandbox: true
        },
        credentials: {
          merchantId: merchant.id,
          apiKey,
          webhookSecret
        },
        warning: 'Credentials are returned once. Store the API key and webhook secret only on your server.'
      });
    } catch (error) {
      HttpServer.json(res, 409, { error: error.message || 'Merchant could not be created.' });
    }
  });

  server.post('/api/v1/platform/me/merchants/:id/rotate-credentials', async (req, res, params) => {
    const user = await requirePlatformUser(req, res);
    if (!user) return;
    const merchant = await ctx.merchantRepo.findById(params.id);
    if (!merchant || merchant.ownerUserId !== user.id) {
      HttpServer.json(res, 404, { error: 'Merchant not found.' });
      return;
    }
    const apiKey = `mk_test_${crypto.randomBytes(24).toString('hex')}`;
    const webhookSecret = crypto.randomBytes(32).toString('hex');
    await ctx.merchantRepo.update(params.id, {
      apiKey,
      webhookSecret
    });
    HttpServer.json(res, 200, {
      merchantId: params.id,
      apiKey,
      webhookSecret,
      warning: 'Credentials are returned once. Store them only on your server.'
    });
  });

  server.get('/api/v1/platform/me/merchants/:id/summary', async (req, res, params) => {
    const user = await requirePlatformUser(req, res);
    if (!user) return;
    const merchant = await ctx.merchantRepo.findById(params.id);
    if (!merchant || merchant.ownerUserId !== user.id) {
      HttpServer.json(res, 404, { error: 'Merchant not found.' });
      return;
    }
    const summarySql = ctx.db.isPostgres
      ? `SELECT COUNT(*) AS total,
          COUNT(*) FILTER (WHERE status IN ('SUCCESS','RECONCILED')) AS successful,
          COUNT(*) FILTER (WHERE status IN ('INITIATED','QUEUED','ACTIVE','PROCESSING','OBSERVED_SUCCESS','MANUAL_REVIEW')) AS pending,
          COUNT(*) FILTER (WHERE status IN ('FAILED','EXPIRED','CANCELLED')) AS failed,
          COALESCE(SUM(amount_paise) FILTER (WHERE status IN ('SUCCESS','RECONCILED')), 0) AS successful_volume_paise
         FROM payment_sessions WHERE merchant_id = $1`
      : `SELECT COUNT(*) AS total,
          SUM(CASE WHEN status IN ('SUCCESS','RECONCILED') THEN 1 ELSE 0 END) AS successful,
          SUM(CASE WHEN status IN ('INITIATED','QUEUED','ACTIVE','PROCESSING','OBSERVED_SUCCESS','MANUAL_REVIEW') THEN 1 ELSE 0 END) AS pending,
          SUM(CASE WHEN status IN ('FAILED','EXPIRED','CANCELLED') THEN 1 ELSE 0 END) AS failed,
          COALESCE(SUM(CASE WHEN status IN ('SUCCESS','RECONCILED') THEN amount_paise ELSE 0 END), 0) AS successful_volume_paise
         FROM payment_sessions WHERE merchant_id = ?`;
    const recentSql = ctx.db.isPostgres
      ? `SELECT id, order_id, amount_paise, currency, method, status, created_at
         FROM payment_sessions WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 10`
      : `SELECT id, order_id, amount_paise, currency, method, status, created_at
         FROM payment_sessions WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 10`;
    const summaryRows = ctx.db.isPostgres
      ? await ctx.db.queryAsync(summarySql, [merchant.id])
      : ctx.db.query(summarySql, [merchant.id]);
    const recentRows = ctx.db.isPostgres
      ? await ctx.db.queryAsync(recentSql, [merchant.id])
      : ctx.db.query(recentSql, [merchant.id]);
    const row = summaryRows[0] || {};
    HttpServer.json(res, 200, {
      merchant: {
        id: merchant.id,
        name: merchant.businessName,
        status: merchant.status,
        websiteUrl: merchant.websiteUrl
      },
      totals: {
        total: Number(row.total || 0),
        successful: Number(row.successful || 0),
        pending: Number(row.pending || 0),
        failed: Number(row.failed || 0),
        successfulVolumePaise: Number(row.successful_volume_paise || 0)
      },
      recentTransactions: recentRows
    });
  });
}
