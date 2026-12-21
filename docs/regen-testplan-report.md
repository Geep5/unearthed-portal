# Regen Channel API go-live test plan: staging report

- Run: `UW-TEST-1797878460737`
- Started: 2026-12-21T18:41:00.737Z
- Base URL: https://staging.regentherapy.com/api/channel/v1
- Automated steps passed: **13/13**; manual steps: 1

| # | Step | Expected | Actual | Result |
|---|------|----------|--------|--------|
| 1 | List products (GET /products) | 200 with the product list | 200, 5 products | PASS |
| 2 | Shipping restrictions (GET /shipping-restrictions) | 200 with SKU → restricted states | 200, 3 restricted SKUs | PASS |
| 3 | Create order UW-TEST-1797878460737-1 (POST /orders) | 201 with a status | 201, status=pending_review | PASS |
| 4 | Resend the same order UW-TEST-1797878460737-1 | 200 with Idempotent-Replay: true, same order | 200, Idempotent-Replay: true | PASS |
| 5 | Unknown SKU (UW-TEST-1797878460737-2) | 422 INVALID_LINES | 422 INVALID_LINES | PASS |
| 6 | Missing buyer.verified (UW-TEST-1797878460737-3) | 400 INVALID_INPUT | 400 INVALID_INPUT | PASS |
| 7 | Create then cancel (UW-TEST-1797878460737-4) | create 201, cancel 200 with status cancelled | create 201; cancel 200, status=cancelled | PASS |
| 8 | Poll GET /orders?updatedSince=2026-12-21T18:40:00.737Z | 200 listing this run's orders (UW-TEST-1797878460737-1, UW-TEST-1797878460737-4) with current status | 200, this run's orders: UW-TEST-1797878460737-1=pending_review, UW-TEST-1797878460737-4=cancelled | PASS |
| 9 | Ask Regen to move a test order to shipped, then delivered | Regen staff move the order; we receive order.shipped / order.delivered webhooks and see it via polling | Manual. Send Regen this externalId: UW-TEST-1797878460737-1 (status now pending_review; accept it, then ship and deliver). Cancelled for reference: UW-TEST-1797878460737-4. | MANUAL |
| 10 | Local webhook signature verification (POST /webhooks/regen on the portal, staging signing secret) | valid → 2xx; body altered by 1 byte → 401; timestamp 6 min old → 401; same X-Webhook-Id again → deduped | valid 200; 1-byte-altered 401; stale 401; duplicate 200 duplicate=true | PASS |
| 11 | Statement (GET /statement?from=2026-12-20&to=2026-12-22) | 200 with orders, amounts, paid and outstanding | 200 | PASS |
| X1 | Restricted state: SKU 36 to AL (UW-TEST-1797878460737-5) | 422 SHIPPING_STATE_RESTRICTED (the portal blocks these before calling Regen) | 422 SHIPPING_STATE_RESTRICTED | PASS |
| X2 | Different order under an existing externalId (UW-TEST-1797878460737-1) | 409 DUPLICATE_EXTERNAL_ID | 409 DUPLICATE_EXTERNAL_ID | PASS |
| X3 | Get order (GET /orders/UW-TEST-1797878460737-1) | 200 with the order | 200, status=pending_review, fulfillment=none | PASS |

## Manual step for Regen

Please move test order **`UW-TEST-1797878460737-1`** (currently `pending_review`) on staging to `accepted`, then `shipped` (with a tracking number), then `delivered`,
so we can confirm the `order.shipped` / `order.fulfillment_updated` / `order.delivered` webhooks and polling end to end.
Test orders created by this run: `UW-TEST-1797878460737-1`, `UW-TEST-1797878460737-4` (the others were rejected by validation, as intended).

## Evidence

### 1. List products (GET /products)

```json
[
  {
    "sku": "37",
    "name": "BPC-157 (10ml) 20mg",
    "price": 92,
    "active": true,
    "quantityAvailable": 446
  },
  {
    "sku": "102",
    "name": "5-Amino-1MQ Pen 50mg",
    "price": 60,
    "active": true,
    "quantityAvailable": 91
  },
  {
    "sku": "15",
    "name": "BPC-157 / TB-500 (Wolverine) Pen 10/10mg",
    "price": 125,
    "active": true,
    "quantityAvailable": 166
  },
  {
    "sku": "36",
    "name": "BPC-157 (10ml) 10mg",
    "price": 49,
    "active": true,
    "quantityAvailable": 489
  },
  {
    "sku": "39",
    "name": "BPC-157 / TB-500 (Wolverine) Blend (10ml) 10/10mg",
    "price": 96.8,
    "active": true,
    "quantityAvailable": 754
  }
]
```

### 2. Shipping restrictions (GET /shipping-restrictions)

```json
{
  "data": [
    {
      "sku": "36",
      "restrictedStates": [
        "AL",
        "MS",
        "SC"
      ]
    },
    {
      "sku": "37",
      "restrictedStates": [
        "AL",
        "MS",
        "SC"
      ]
    },
    {
      "sku": "39",
      "restrictedStates": [
        "AL",
        "MS",
        "SC"
      ]
    }
  ],
  "note": "SKUs not listed here have no state restrictions. Orders to a restricted state are rejected with 422 SHIPPING_STATE_RESTRICTED."
}
```

### 3. Create order UW-TEST-1797878460737-1 (POST /orders)

```json
{
  "request": {
    "externalId": "UW-TEST-1797878460737-1",
    "placedAt": "2026-12-21T18:41:03.726Z",
    "buyer": {
      "externalId": "uw-test-buyer-1",
      "name": "Test Buyer (Unearthed QA)",
      "email": "qa+regen@unearthed-wellness.com",
      "phone": "+15125550100",
      "verified": true
    },
    "shipTo": {
      "name": "Test Buyer",
      "line1": "100 Congress Ave",
      "line2": "Suite 100",
      "city": "Austin",
      "state": "TX",
      "postalCode": "78701",
      "country": "US",
      "phone": "+15125550100"
    },
    "lines": [
      {
        "sku": "102",
        "quantity": 1
      }
    ],
    "notes": "Unearthed Wellness integration test order — do not fulfil."
  },
  "response": {
    "externalId": "UW-TEST-1797878460737-1",
    "status": "pending_review",
    "statusReason": "Waiting for staff approval",
    "orderReference": null,
    "lines": [
      {
        "sku": "102",
        "quantity": 1,
        "unitPrice": null
      }
    ],
    "totals": null,
    "fulfillment": null,
    "updatedAt": "2026-12-21T18:41:04.005Z"
  }
}
```

### 4. Resend the same order UW-TEST-1797878460737-1

```json
{
  "externalId": "UW-TEST-1797878460737-1",
  "status": "pending_review",
  "statusReason": "Waiting for staff approval",
  "orderReference": null,
  "lines": [
    {
      "sku": "102",
      "quantity": 1,
      "unitPrice": null
    }
  ],
  "totals": null,
  "fulfillment": null,
  "updatedAt": "2026-12-21T18:41:04.005Z"
}
```

### 5. Unknown SKU (UW-TEST-1797878460737-2)

```json
{
  "code": "INVALID_LINES",
  "message": "422 INVALID_LINES: Some SKUs are not available on this channel.",
  "details": [
    {
      "sku": "UW-NO-SUCH-SKU",
      "reason": "not_listed"
    }
  ]
}
```

### 6. Missing buyer.verified (UW-TEST-1797878460737-3)

```json
{
  "code": "INVALID_INPUT",
  "message": "400 INVALID_INPUT: buyer.verified must be true: you confirm you have verified this buyer",
  "details": [
    {
      "path": "buyer.verified",
      "message": "buyer.verified must be true: you confirm you have verified this buyer"
    }
  ]
}
```

### 7. Create then cancel (UW-TEST-1797878460737-4)

```json
{
  "externalId": "UW-TEST-1797878460737-4",
  "status": "cancelled",
  "statusReason": null,
  "orderReference": null,
  "lines": [
    {
      "sku": "102",
      "quantity": 1,
      "unitPrice": null
    }
  ],
  "totals": null,
  "fulfillment": null,
  "updatedAt": "2026-12-21T18:41:06.462Z"
}
```

### 8. Poll GET /orders?updatedSince=2026-12-21T18:40:00.737Z

```json
[
  {
    "externalId": "UW-TEST-1797878460737-1",
    "status": "pending_review",
    "statusReason": "Waiting for staff approval",
    "orderReference": null,
    "lines": [
      {
        "sku": "102",
        "quantity": 1,
        "unitPrice": null
      }
    ],
    "totals": null,
    "fulfillment": null,
    "updatedAt": "2026-12-21T18:41:04.005Z"
  },
  {
    "externalId": "UW-TEST-1797878460737-4",
    "status": "cancelled",
    "statusReason": null,
    "orderReference": null,
    "lines": [
      {
        "sku": "102",
        "quantity": 1,
        "unitPrice": null
      }
    ],
    "totals": null,
    "fulfillment": null,
    "updatedAt": "2026-12-21T18:41:06.462Z"
  }
]
```

### 11. Statement (GET /statement?from=2026-12-20&to=2026-12-22)

```json
{
  "channel": "unearthed wellness",
  "period": {
    "from": "2026-12-20T00:00:00.000Z",
    "to": "2026-12-22T00:00:00.000Z"
  },
  "currency": "USD",
  "summary": {
    "orders": 0,
    "cancelledOrders": 0,
    "subtotal": 0,
    "shipping": 0,
    "total": 0,
    "paid": 0,
    "outstanding": 0
  },
  "orders": []
}
```

### X1. Restricted state: SKU 36 to AL (UW-TEST-1797878460737-5)

```json
{
  "code": "SHIPPING_STATE_RESTRICTED",
  "message": "422 SHIPPING_STATE_RESTRICTED: We can't ship BPC-157 to AL. Remove it from your cart or choose a shipping address in another state.",
  "details": [
    {
      "sku": "36",
      "state": "AL"
    }
  ]
}
```

### X2. Different order under an existing externalId (UW-TEST-1797878460737-1)

```json
{
  "code": "DUPLICATE_EXTERNAL_ID",
  "message": "409 DUPLICATE_EXTERNAL_ID: An order with this externalId already exists with different lines or ship-to."
}
```

### X3. Get order (GET /orders/UW-TEST-1797878460737-1)

```json
{
  "externalId": "UW-TEST-1797878460737-1",
  "status": "pending_review",
  "statusReason": "Waiting for staff approval",
  "orderReference": null,
  "lines": [
    {
      "sku": "102",
      "quantity": 1,
      "unitPrice": null
    }
  ],
  "totals": null,
  "fulfillment": null,
  "updatedAt": "2026-12-21T18:41:04.005Z"
}
```
