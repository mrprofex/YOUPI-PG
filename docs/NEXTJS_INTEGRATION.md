# UPI Flow — Next.js App Router Integration

This example keeps payment creation and credentials in server code. The browser calls a merchant-owned route, receives only a checkout URL, and uses the hosted UPI Flow checkout UI. Webhook processing belongs in a separate server route and follows [`EXPRESS_INTEGRATION.md`](./EXPRESS_INTEGRATION.md).

## Server environment

Set server-only variables in the local environment (not `NEXT_PUBLIC_*`):

```text
YOUPI_API_URL=http://localhost:6100
YOUPI_MERCHANT_ID=<website-specific merchant UUID>
YOUPI_API_KEY=<website-specific merchant API key>
PUBLIC_STORE_URL=http://localhost:3000
```

The repository's `@youpi/merchant-sdk` is a workspace package; do not assume that it is published on npm. This example calls the existing REST route with Node's built-in `fetch`.

## Merchant-owned payment route

Create `app/api/checkout-session/route.ts`:

```ts
import { NextResponse } from 'next/server';

export async function POST(request: Request) {
  const { orderId } = await request.json();
  const user = await requireCurrentUser();
  const order = await findPendingOrderForUser(user.id, orderId);

  if (!order) {
    return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  }

  const response = await fetch(`${process.env.YOUPI_API_URL}/api/v1/payments`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Merchant-Id': process.env.YOUPI_MERCHANT_ID!,
      'X-Merchant-Key': process.env.YOUPI_API_KEY!
    },
    body: JSON.stringify({
      orderId: order.gatewayOrderId,
      amount: order.amountDecimal,
      currency: order.currency,
      returnUrl: `${process.env.PUBLIC_STORE_URL}/payment/return`,
      metadata: { website: 'next-site' }
    }),
    cache: 'no-store'
  });

  const payment = await response.json();
  if (!response.ok) {
    return NextResponse.json({ error: 'Checkout could not be created' }, { status: response.status });
  }

  await attachGatewayPaymentId(order.id, payment.paymentId);
  return NextResponse.json({ checkoutUrl: payment.checkoutUrl });
}
```

`requireCurrentUser`, `findPendingOrderForUser`, and `attachGatewayPaymentId` are application-owned functions, not YouPI endpoints. Load amount/currency/order ownership from your database; never use a browser-provided amount as the source of truth.

The YouPI request is the existing `POST /api/v1/payments` route. It needs the merchant ID and API key on the server. `returnUrl` must use an allowed origin.

## Client component and hosted SDK

Create a client component to call the route and open the server-created URL:

```tsx
'use client';

import Script from 'next/script';
import { useState } from 'react';

declare global {
  interface Window {
    Youpi?: {
      pay(options: { checkoutUrl: string }): Promise<unknown>;
    };
  }
}

export function CheckoutButton({ orderId }: { orderId: string }) {
  const [loading, setLoading] = useState(false);

  async function startCheckout() {
    setLoading(true);
    try {
      const response = await fetch('/api/checkout-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId })
      });
      if (!response.ok) throw new Error('Could not start checkout');
      const { checkoutUrl } = await response.json();
      if (!window.Youpi) throw new Error('YouPI checkout SDK has not loaded');
      await window.Youpi.pay({ checkoutUrl });
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <Script src={`${process.env.NEXT_PUBLIC_YOUPI_CHECKOUT_URL}/youpi.js`} strategy="afterInteractive" />
      <button type="button" disabled={loading} onClick={startCheckout}>
        {loading ? 'Opening checkout…' : 'Continue to checkout'}
      </button>
    </>
  );
}
```

For local development set `NEXT_PUBLIC_YOUPI_CHECKOUT_URL=http://localhost:7000`; it is a public URL, not a secret. In the gateway `.env`, allow the website's exact origin (`http://localhost:3000`) for browser API access, checkout framing, and permitted return URLs.

`Youpi.pay` and browser events only control checkout UI. Do not update an order to paid in this component. Do not send API keys or webhook secrets to the component.

## Webhook handler

Implement a server-only Next.js route (for example `app/api/youpi/webhook/route.ts`) that reads raw request bytes using `await request.text()` or `await request.arrayBuffer()`, verifies `X-Gateway-Signature`, checks timestamp and delivery ID, then atomically validates the corresponding website order, payment ID, merchant context, amount and currency.

Use a unique delivery-ID constraint in the website database. Only a `RECONCILED` event with `method === 'UPI'` and `settlementState === 'RECONCILED'`, matching the website's pending order, may enter your idempotent UPI fulfilment path. `OBSERVED_SUCCESS` is not reconciled; `SUCCESS` for COD is not received funds. See the complete raw-body and deduplication example in [`EXPRESS_INTEGRATION.md`](./EXPRESS_INTEGRATION.md).

## Local runtime note

The safe `npm run dev` configuration keeps observers disabled. The existing payment API's observer-health gate can reject UPI session creation with `503 OBSERVERS_UNHEALTHY` in this mode. Do not bypass that payment-core check or start real observers to test this Next.js integration; use the repository's synthetic tests and treat this code as the future server-side integration pattern.
