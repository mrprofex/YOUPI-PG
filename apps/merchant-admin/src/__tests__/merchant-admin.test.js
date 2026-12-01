import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Database } from '@youpi/db';
import { getAdminToken } from '@youpi/common';
import { startAdminServer } from '../index.js';
import { AdminServer } from '../server.js';

describe('Merchant Admin Integration Tests', () => {
  let serverInstance;
  let baseUrl;
  let testDb;
  let checkoutFixture;
  let checkoutFixtureUrl;
  let previousCheckoutUrl;

  before(async () => {
    testDb = new Database({ inMemory: true });
    previousCheckoutUrl = process.env.CHECKOUT_PORTAL_URL;
    checkoutFixture = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`checkout-fixture:${req.url}`);
    });
    await new Promise(resolve => checkoutFixture.listen(0, '127.0.0.1', resolve));
    checkoutFixtureUrl = `http://127.0.0.1:${checkoutFixture.address().port}`;
    process.env.CHECKOUT_PORTAL_URL = checkoutFixtureUrl;
    serverInstance = await startAdminServer(6101, { db: testDb });
    baseUrl = `http://localhost:${serverInstance.port}`;
  });

  after(async () => {
    await serverInstance.close();
    await new Promise(resolve => checkoutFixture.close(resolve));
    if (previousCheckoutUrl === undefined) delete process.env.CHECKOUT_PORTAL_URL;
    else process.env.CHECKOUT_PORTAL_URL = previousCheckoutUrl;
    testDb.close();
  });

  function get(path, headers = {}) {
    return new Promise((resolve, reject) => {
      http.get(`${baseUrl}${path}`, { headers }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, text: data });
        });
      }).on('error', reject);
    });
  }

  test('GET /health returns UP', async () => {
    const res = await get('/health');
    assert.equal(res.status, 200);
    const json = JSON.parse(res.text);
    assert.equal(json.status, 'UP');
    assert.equal(json.service, 'merchant-admin');
  });

  test('GET / renders UPI Flow public landing page', async () => {
    const res = await get('/');
    assert.equal(res.status, 200);
    assert.ok(res.headers['content-type'].includes('text/html'));
    assert.ok(res.text.includes('<title>UPI Flow — Payment infrastructure for builders</title>'));
    assert.ok(res.text.includes('Payment infrastructure for builders'));
    assert.ok(res.text.includes('href="/signup"'));
  });

  test('login and signup routes render the email, password and Google auth application', async () => {
    const login = await get('/login');
    const signup = await get('/signup');
    assert.equal(login.status, 200);
    assert.equal(signup.status, 200);
    assert.ok(login.text.includes('Sign in to your UPI Flow workspace.'));
    assert.ok(signup.text.includes('Create your UPI Flow workspace.'));
    assert.ok(signup.text.includes('Create account'));
    assert.ok(login.text.includes('Continue with Google'));
    assert.ok(login.text.includes('/api/v1/auth/${registering ?'));
    assert.ok(login.text.includes('/api/v1/auth/password-reset/request'));
    assert.ok(login.text.includes('togglePassword'));
  });

  test('GET /platform renders owner-scoped merchant dashboard without admin credential UI', async () => {
    const res = await get('/platform');
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('Merchant workspace'));
    assert.ok(res.text.includes('/api/v1/platform/me/merchants'));
    assert.ok(res.text.includes('API Credentials'));
    assert.ok(res.text.includes('OBSERVED_SUCCESS is not RECONCILED'));
    assert.ok(!res.text.includes('ADMIN_API_TOKEN'));
  });

  test('GET /docs serves integration and status guidance', async () => {
    const res = await get('/docs');
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('POST /api/v1/payments'));
    assert.ok(res.text.includes('OBSERVED_SUCCESS'));
    assert.ok(res.text.includes('docs/EXPRESS_INTEGRATION.md'));
  });

  test('checkout pages and assets are proxied to the existing checkout portal', async () => {
    const page = await get('/checkout/pay_synthetic_123');
    const css = await get('/css/checkout.css');
    assert.equal(page.status, 200);
    assert.equal(page.text, 'checkout-fixture:/checkout/pay_synthetic_123');
    assert.equal(css.status, 200);
    assert.equal(css.text, 'checkout-fixture:/css/checkout.css');
  });

  test('GET /admin preserves the operator dashboard', async () => {
    const res = await get('/admin');
    assert.equal(res.status, 200);
    assert.ok(res.headers['content-type'].includes('text/html'));

    assert.ok(res.text.includes('Real-Time Receiving Account Slot Ownership'));
    assert.ok(res.text.includes('Active Slot (5-Minute Window)'));
    assert.ok(res.text.includes('Processing Slot (30s Verification Window)'));
    assert.ok(res.text.includes('Live Counter Payment Requests'));
    assert.ok(res.text.includes('Payment Observers (SMS & Gmail)'));
    assert.ok(res.text.includes('Android SMS Gateway'));
    assert.ok(res.text.includes('Gmail Direct API'));
    assert.ok(res.text.includes('Payment QR Stand Studio'));
    assert.ok(res.text.includes('subViewStoreStand'));
    assert.ok(res.text.includes('Accepts payments above ₹2,000'));
  });

  test('GET /api/admin/tickets requires the admin token', async () => {
    const anonymous = await get('/api/admin/tickets');
    assert.equal(anonymous.status, 401);

    const res = await get('/api/admin/tickets', { Authorization: `Bearer ${getAdminToken()}` });
    assert.equal(res.status, 200);
    const json = JSON.parse(res.text);
    assert.ok(Array.isArray(json));
  });

  test('Control Center supervisor proxy routes (/api/services* and /api/logs/stream) require the admin token', async () => {
    const anonServices = await get('/api/services');
    assert.equal(anonServices.status, 401);

    const wrongToken = await get('/api/services', { Authorization: 'Bearer wrong-token' });
    assert.equal(wrongToken.status, 401);

    const anonLogs = await get('/api/logs/stream');
    assert.equal(anonLogs.status, 401);

    const wrongQueryLogs = await get('/api/logs/stream?token=wrong-token');
    assert.equal(wrongQueryLogs.status, 401);
  });

  test('renderHtml injects dynamic DEFAULT_APP_NAME into title and brand header', () => {
    const origEnv = { ...process.env };
    process.env.DEFAULT_APP_NAME = 'ApexMerchant Suite';

    const adminServer = new AdminServer({ db: testDb });
    const html = adminServer.renderHtml();

    assert.ok(html.includes('<title>UPI Flow Admin - ApexMerchant Suite</title>'));
    assert.ok(html.includes('<span>UPI <b style="color:#f47735">Flow</b></span>'));
    assert.ok(html.includes('Security Engine v2 &bull; ApexMerchant Suite'));

    process.env = { ...origEnv };
  });

  test('Payment QR Stand Studio tab and stand controls are present in admin dashboard', async () => {
    const res = await get('/admin');
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('Payment QR Stand Studio'));
    assert.ok(res.text.includes('id="subViewStoreStand"'));
    assert.ok(res.text.includes('standInputVpa'));
    assert.ok(res.text.includes('standInputMobile'));
    assert.ok(res.text.includes('Accepts payments above ₹2,000'));
  });
});
