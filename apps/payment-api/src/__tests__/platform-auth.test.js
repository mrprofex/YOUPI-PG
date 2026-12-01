  import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Database, runMigrations } from '@youpi/db';
import { startServer } from '../index.js';

let serverInstance;
let baseUrl;
let testDb;

function request(method, pathname, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : JSON.stringify(body);
    const req = http.request(`${baseUrl}${pathname}`, {
      method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers
      }
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.YOUPI_ALLOW_DEMO_AUTH = 'true';
  testDb = new Database({ inMemory: true, autoMigrate: false });
  runMigrations(testDb);
  serverInstance = await startServer(6216, testDb, { startBackgroundTasks: false });
  baseUrl = `http://127.0.0.1:${serverInstance.port}`;
});

after(async () => {
  await serverInstance?.close();
  testDb?.close();
});

test('platform registration, session, merchant isolation and credential rotation', async () => {
  const registration = await request('POST', '/api/v1/auth/register', {
    name: 'Merchant Owner',
    email: 'owner@example.com',
    password: 'StrongPassword123!',
    confirmPassword: 'StrongPassword123!',
    acceptTerms: true
  });
  assert.equal(registration.status, 201);
  const cookie = registration.headers['set-cookie'][0].split(';')[0];

  const merchant = await request('POST', '/api/v1/platform/me/merchants', {
    name: 'Website A',
    slug: 'website-a',
    contactEmail: 'owner@example.com',
    websiteUrl: 'https://website-a.example'
  }, { Cookie: cookie });
  assert.equal(merchant.status, 201);
  assert.ok(merchant.json.credentials.merchantId);
  assert.ok(merchant.json.credentials.apiKey);
  assert.ok(merchant.json.credentials.webhookSecret);

  const owned = await request('GET', '/api/v1/platform/me/merchants', null, { Cookie: cookie });
  assert.equal(owned.status, 200);
  assert.equal(owned.json.merchants.length, 1);

  const summary = await request(
    'GET',
    `/api/v1/platform/me/merchants/${merchant.json.credentials.merchantId}/summary`,
    null,
    { Cookie: cookie }
  );
  assert.equal(summary.status, 200);
  assert.equal(summary.json.totals.total, 0);

  const rotation = await request(
    'POST',
    `/api/v1/platform/me/merchants/${merchant.json.credentials.merchantId}/rotate-credentials`,
    {},
    { Cookie: cookie }
  );
  assert.equal(rotation.status, 200);
  assert.ok(rotation.json.apiKey);
  assert.ok(rotation.json.webhookSecret);
});

test('Google OAuth returns to the login page with a configuration message when unconfigured', async () => {
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.GOOGLE_REDIRECT_URI;
  const result = await request('GET', '/api/v1/auth/google/start');
  assert.equal(result.status, 302);
  assert.equal(result.headers.location, '/login?error=google_unconfigured');
});
