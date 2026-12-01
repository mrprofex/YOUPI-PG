# UPI Flow — Node.js and Express Integration

The examples use the repository's existing `POST /api/v1/payments` API and webhook contract. The website backend owns its order database and its credentials. The frontend receives only a checkout URL.

## Create a session on the website backend

Set these variables only in the Express server environment:

```text
YOUPI_API_URL=http://localhost:6100
YOUPI_MERCHANT_ID=<merchant UUID>
YOUPI_API_KEY=<website-specific merchant API key>
YOUPI_WEBHOOK_SECRET=<website-specific webhook HMAC secret>
PUBLIC_STORE_URL=http://localhost:3000
```

Do not commit real values. `YOUPI_API_KEY` and `YOUPI_WEBHOOK_SECRET` must not use a `NEXT_PUBLIC_` prefix or be rendered into HTML.

Use trusted order data from your database; do not trust a browser-supplied amount or order owner.
The `orders` adapter and authentication middleware in this example belong to your website; `req.user` is expected to be set by that middleware.

```js
import express from 'express';

const app = express();
const apiUrl = process.env.YOUPI_API_URL;

app.post('/api/checkout-session', express.json(), async (req, res, next) => {
  try {
    const order = await orders.findPendingForUser(req.user.id, req.body.orderId);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const response = await fetch(`${apiUrl}/api/v1/payments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Merchant-Id': process.env.YOUPI_MERCHANT_ID,
        'X-Merchant-Key': process.env.YOUPI_API_KEY
      },
      body: JSON.stringify({
        orderId: order.gatewayOrderId,
        amount: order.amountDecimal,
        currency: order.currency,
        returnUrl: `${process.env.PUBLIC_STORE_URL}/payment/return`,
        metadata: { website: 'site-a' }
      })
    });

    const result = await response.json();
    if (!response.ok) {
      return res.status(response.status).json({ error: 'Could not create checkout session' });
    }

    await orders.attachGatewayPayment(order.id, result.paymentId);
    res.json({ checkoutUrl: result.checkoutUrl });
  } catch (error) {
    next(error);
  }
});
```

The created URL belongs to YouPI Checkout Portal. Pass it to the browser; never forward either key above.

The repository also has a server SDK (`YoupiPaymentClient` in `@youpi/merchant-sdk`) with `createPayment()` and `verifyWebhook()`. Its package is a workspace package in this repository; public npm distribution is not established. The REST example above avoids depending on that assumption.

## Receive webhooks safely

Configure the merchant's webhook URL to this Express route. For local-only receiver testing, the gateway's outbound-webhook private-address guard may require `YOUPI_ALLOW_PRIVATE_WEBHOOKS=true`; use only a loopback receiver and do not enable this on a public deployment. The local setup guide intentionally does not enable it by default.

The raw-body route must be registered **before** `express.json()` middleware. A separate durable website database should store delivery IDs and fulfilment state transactionally. This sample uses Node's built-in SQLite as an illustrative local store; adapt the transaction and schema to your existing database.

The webhook snippet assumes your website's `orders` table has the columns
`id`, `gateway_order_id`, `gateway_payment_id`, `merchant_id`, `amount_paise`,
`currency`, and `payment_status`.

```js
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('./website-orders.sqlite');
db.exec(`
  CREATE TABLE IF NOT EXISTS webhook_receipts (
    delivery_id TEXT PRIMARY KEY,
    received_at TEXT NOT NULL
  );
`);

function safeEqualText(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

app.post('/api/youpi/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const signature = req.get('X-Gateway-Signature') || '';
  const signatureV2 = req.get('X-Gateway-Signature-V2') || '';
  const timestamp = req.get('X-Gateway-Timestamp') || '';
  const deliveryId = req.get('X-Gateway-Delivery-Id') || '';
  const headerEvent = req.get('X-Gateway-Event') || '';
  const secret = process.env.YOUPI_WEBHOOK_SECRET;

  if (!Buffer.isBuffer(req.body) || !secret
    || !/^sha256=[0-9a-f]{64}$/i.test(signature)
    || !/^sha256=[0-9a-f]{64}$/i.test(signatureV2)) {
    return res.status(400).send('Invalid webhook request');
  }

  const rawBody = req.body.toString('utf8');
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const expectedV2 = `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;

  if (!safeEqualText(signature, expected) || !safeEqualText(signatureV2, expectedV2)) {
    return res.status(401).send('Invalid signature');
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return res.status(400).send('Invalid JSON');
  }

  const timestampMs = Number(timestamp);
  const maxAgeMs = 2 * 60 * 60 * 1000;
  if (!Number.isFinite(timestampMs) || Math.abs(Date.now() - timestampMs) > maxAgeMs) {
    return res.status(401).send('Stale webhook');
  }
  if (!deliveryId || event.deliveryId !== deliveryId || event.event !== headerEvent) {
    return res.status(400).send('Webhook headers do not match payload');
  }

  // The endpoint's configured secret identifies the website/merchant context.
  // The payload has no merchantId field, so bind the order to this merchant in your DB.
  db.exec('BEGIN IMMEDIATE');
  try {
    const receipt = db.prepare(`
      INSERT OR IGNORE INTO webhook_receipts (delivery_id, received_at)
      VALUES (?, ?)
    `).run(deliveryId, new Date().toISOString());

    if (Number(receipt.changes) === 0) {
      db.exec('COMMIT');
      return res.status(200).json({ received: true, duplicate: true });
    }

    const order = db.prepare(`
      SELECT id, gateway_payment_id, merchant_id, amount_paise, currency
      FROM orders
      WHERE gateway_order_id = ?
    `).get(event.orderId);

    const validOrder = order
      && order.merchant_id === process.env.YOUPI_MERCHANT_ID
      && order.gateway_payment_id === event.paymentId
      && Number(order.amount_paise) === Number(event.amountPaise)
      && order.currency === event.currency;
    if (!validOrder) throw new Error('Webhook does not match a pending merchant order');

    if (event.event === 'RECONCILED'
      && event.method === 'UPI'
      && event.settlementState === 'RECONCILED') {
      db.prepare(`
        UPDATE orders SET payment_status = 'PAID'
        WHERE id = ? AND payment_status != 'PAID'
      `).run(order.id);
    }
    // OBSERVED_SUCCESS, MANUAL_REVIEW, COD/counter SUCCESS and other outcomes
    // are recorded/handled separately; none of them fulfils a UPI order here.

    db.exec('COMMIT');
    return res.status(200).json({ received: true });
  } catch (error) {
    db.exec('ROLLBACK');
    console.error('YouPI webhook rejected:', error.message);
    return res.status(400).send('Webhook did not match a pending order');
  }
});

// Register JSON parsing only after the raw-body webhook route.
app.use(express.json());
```

This example verifies both the raw-body signature (`X-Gateway-Signature`) and the timestamp-bound signature (`X-Gateway-Signature-V2`). The repository SDK can also verify these signatures and the delivery ID. If using the SDK's `verifyWebhook`, pass the unparsed body, signature, timestamp header, and `{ deliveryId }` options; do not parse before verification.

Production-grade receiver requirements include durable atomic order updates, unique delivery-ID constraints, bounded request size, validated event schema, monitoring, and safe retry responses. Keep the receiver idempotent: the gateway may retry after your transaction commits but before it receives an acknowledgement.

## Settlement rules

| Event | Website action |
|---|---|
| `OBSERVED_SUCCESS` | Record as observed/pending; **do not fulfil** |
| `RECONCILED` + `method: UPI` + `settlementState: RECONCILED` | Match payment ID/order/amount/currency/merchant and apply idempotent fulfilment policy |
| `MANUAL_REVIEW` | Hold and investigate |
| `SUCCESS` + `COD` | COD order placed, not paid; **do not mark paid** |
| `SUCCESS` + counter method | Counter outcome, not UPI settlement; verify separately |
| `FAILED`, `EXPIRED`, `CANCELLED` | Apply the website's non-paid order handling |

Browser callbacks and `youpi:payment:*` events are presentation signals only. The gateway webhook itself is not a substitute for the event, payment method, amount, order and reconciliation checks above.
