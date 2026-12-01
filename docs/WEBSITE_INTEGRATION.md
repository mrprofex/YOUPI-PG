# Connecting Personal Websites to a Central UPI Flow Installation

This guide describes the existing integration contract. Each website should use its own merchant record and its own server-side credentials. A website's browser talks to **that website's backend**, not to the merchant-authenticated payment-creation API.

## Architecture and trust boundary

```text
Website browser
    │ asks its own backend to start checkout
    ▼
Website backend ── X-Merchant-Id + X-Merchant-Key ──► YouPI Payment API
    │                                                     │
    │ returns checkoutUrl                                 │ creates a session
    ▼                                                     ▼
Browser opens hosted YouPI checkout ◄──────────── Checkout Portal
    │
    ├── browser callbacks/events: UI only
    │
    ◄── signed webhook ── Website backend
                            │ verify signature, delivery ID,
                            │ merchant/order/amount/currency
                            ▼
                     hold until UPI RECONCILED
```

Never put an API key, webhook secret, admin token, or observer token in a script tag, client component, public environment variable, or browser request. The browser SDK's `Youpi.pay()` opens a **server-created** `checkoutUrl` or `paymentId`; it does not create a payment session. Do not use old examples that put `data-youpi-key` in browser JavaScript.

## Separate merchant records

Use the existing admin API or Merchant Admin UI to create one record for each website. The existing route is:

- `POST /api/v1/admin/merchants` — requires `Authorization: Bearer <ADMIN_API_TOKEN>`.
- The response includes the generated merchant `id`, `apiKey`, and `webhookSecret`. Treat the credentials as one-time secrets: store them in that website's backend secret store, then do not log or return them.
- `GET /api/v1/admin/merchants` lists merchant identifiers/configuration, not raw credentials.
- `POST /api/v1/admin/merchants/:id/rotate-key` rotates that merchant's API key.

Create separate records such as `personal-site-a`, `personal-site-b`; give each a unique order ID namespace in its own website database. A payment session is associated with a `merchant_id`, and order lookup/active-order uniqueness is scoped by merchant plus order ID.

The merchant API key and webhook HMAC secret are different credentials. Do not use the admin token as a website key. Configure a webhook URL for each merchant and keep the matching webhook secret only on the receiving website backend.

## Existing payment API contract

The current payment-creation route is:

```http
POST /api/v1/payments
Content-Type: application/json
X-Merchant-Id: <merchant UUID>
X-Merchant-Key: <merchant API key>
```

Example request:

```json
{
  "orderId": "site-a-order-1042",
  "amount": "12.50",
  "currency": "INR",
  "returnUrl": "http://localhost:3000/payment/return",
  "metadata": {
    "website": "site-a"
  }
}
```

`returnUrl` must be an absolute `http:` or `https:` URL whose **origin** is in `YOUPI_ALLOWED_RETURN_ORIGINS`. Prefer keeping metadata minimal; do not include unnecessary customer or banking information.

Successful creation returns fields including `paymentId`, `orderId`, `amount`, `amountPaise`, `currency`, `status`, `queuePosition`, and `checkoutUrl`. Save `paymentId` on the website's own order before returning the checkout URL to the browser. The browser only needs that checkout URL.

The existing server SDK is `@youpi/merchant-sdk` (`YoupiPaymentClient`); see its [`client.js`](../packages/merchant-sdk/src/client.js). The browser SDK is hosted by Checkout Portal at `/youpi.js`; see [`youpi-checkout.js`](../packages/merchant-sdk/src/youpi-checkout.js). The repository does not establish that `@youpi/merchant-sdk` is published to the public npm registry. For a separate website repository, use the existing REST contract with Node's `fetch`, or link the package from a shared workspace; do not assume public package availability.

## Checkout SDK

Load the hosted checkout script from your central installation (local example):

```html
<script src="http://localhost:7000/youpi.js"></script>
```

After your backend returns the `checkoutUrl`, open it:

```js
await window.Youpi.pay({
  checkoutUrl,
  onClose() {
    // Update presentation only.
  }
});
```

The browser SDK also offers `data-youpi-pay` triggers, but the button needs a backend-created `data-checkout-url` or `data-payment-id`. Do not give the button an API credential and do not treat its callbacks or `youpi:payment:*` events as fulfilment authority.

## Read status and event meanings

Existing status route:

```http
GET /api/v1/payments/:id
X-Merchant-Key: <merchant API key>
```

Without merchant credentials, the route returns a redacted public view. A status query is useful for displaying progress, not a substitute for validating a signed webhook and reconciling settlement.

For UPI:

- The API does not use a literal `PENDING` status for all waiting work. `INITIATED`, `QUEUED`, `ACTIVE`, and `PROCESSING` are non-settled states; a website may map these to its own `PENDING` order state.
- `OBSERVED_SUCCESS`: an alert was attributed to the session. `settlementState` is `NOT_RECONCILED`; do not fulfil.
- `RECONCILED`: an imported bank-statement line was matched by the gateway. This is the gateway's statement-reconciliation result, not a bank API or a guarantee against later reversals.
- `MANUAL_REVIEW`: hold the order.
- `FAILED`, `EXPIRED`, `CANCELLED`: no successful UPI settlement.

`SUCCESS` is also used for COD/counter outcomes. In particular, COD `SUCCESS` means the COD order was placed, **not that money was received**. Do not mark an order paid or fulfil it from a `SUCCESS` COD/counter webhook.

Screenshots, browser callbacks, and bank alerts are not final settlement proof. The checkout callback is for UI only; an alert alone leaves the UPI order pending until the required reconciliation and website-side checks succeed.

Detailed server integration and webhook examples: [`EXPRESS_INTEGRATION.md`](./EXPRESS_INTEGRATION.md). Next.js example: [`NEXTJS_INTEGRATION.md`](./NEXTJS_INTEGRATION.md).
