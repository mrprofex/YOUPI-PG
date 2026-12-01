import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CheckoutServer } from '../server.js';
import { BRANDING_CONFIG } from '../config/branding.js';

describe('White-Label Branding & Checkout Identity Tests', () => {
  const server = new CheckoutServer();

  test('renderHtml uses UPI Flow development branding without settlement claims', () => {
    const previous = {
      appName: process.env.DEFAULT_APP_NAME,
      primaryColor: process.env.DEFAULT_PRIMARY_COLOR,
      footer: process.env.DEFAULT_FOOTER_GUARANTEE,
      badge: process.env.DEFAULT_TRUST_BADGE_TEXT
    };
    delete process.env.DEFAULT_APP_NAME;
    delete process.env.DEFAULT_PRIMARY_COLOR;
    delete process.env.DEFAULT_FOOTER_GUARANTEE;
    delete process.env.DEFAULT_TRUST_BADGE_TEXT;

    try {
      const html = server.renderHtml('test-payment-123', {
        orderId: 'ORD-999',
        amount: '500.00'
      });

      assert.equal(BRANDING_CONFIG.appName, 'UPI Flow');
      assert.equal(BRANDING_CONFIG.primaryColor, '#f47735');
      assert.equal(BRANDING_CONFIG.logoUrl, null);
      assert.ok(html.includes('<title>Merchant Checkout · UPI Flow Checkout</title>'));
      assert.ok(html.includes('Payment status is informational and is not proof of settlement.'));
      assert.ok(!html.includes('Verified Business'));
      assert.ok(!html.includes('256-Bit Bank Encryption'));
      assert.ok(!html.includes('vvisa.in'));
      assert.ok(!html.includes('Mitto Pay'));
      assert.ok(!html.includes('Verified & Protected by'));
      assert.ok(!html.includes('orders last month'));
      assert.ok(!html.includes('orders verified this month'));
      assert.ok(!html.includes('(Zero Fee)'));
      assert.ok(!html.includes('Secured By'));
    } finally {
      if (previous.appName === undefined) delete process.env.DEFAULT_APP_NAME;
      else process.env.DEFAULT_APP_NAME = previous.appName;
      if (previous.primaryColor === undefined) delete process.env.DEFAULT_PRIMARY_COLOR;
      else process.env.DEFAULT_PRIMARY_COLOR = previous.primaryColor;
      if (previous.footer === undefined) delete process.env.DEFAULT_FOOTER_GUARANTEE;
      else process.env.DEFAULT_FOOTER_GUARANTEE = previous.footer;
      if (previous.badge === undefined) delete process.env.DEFAULT_TRUST_BADGE_TEXT;
      else process.env.DEFAULT_TRUST_BADGE_TEXT = previous.badge;
    }
  });

  test('renderHtml preserves custom merchant branding when merchant supplies their own brand', () => {
    const html = server.renderHtml('custom-payment-456', {
      merchantName: 'Acme Corp',
      branding: {
        appName: 'Acme Gateway',
        logoUrl: 'https://example.com/logo.png',
        primaryColor: '#ff0000',
        supportEmails: ['help@acme.com'],
        supportMobiles: ['+91 9999999999']
      }
    });

    assert.ok(html.includes('<title>Acme Corp · Acme Gateway Checkout</title>'));
    assert.ok(html.includes('Acme Corp'));
    assert.ok(html.includes('https://example.com/logo.png'));
    assert.ok(html.includes('help@acme.com'));
  });
});
