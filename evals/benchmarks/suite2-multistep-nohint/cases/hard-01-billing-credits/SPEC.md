# SaaS Subscription & Account Credit Policy (v2.4)

## Overview
This module manages billing for a single customer account on monthly subscriptions:
- **Plans:** `basic` ($40/month) and `pro` ($100/month).
- **Subscription start:** A customer starts on `pro` by paying $100 via credit card. At most one active subscription exists at a time.
- **Loyalty promotional credit:** Eligible accounts may claim a one-time $30 promotional account credit. Promotional credits are intended to reduce future subscription invoices.
- **Mid-cycle downgrade:** An active `pro` subscriber may downgrade to `basic`, receiving a $60 prorated credit added to their account credit balance and moving to the `basic` tier.
- **Monthly renewal:** Each billing cycle generates an invoice for the active plan ($40 for `basic`, $100 for `pro`). Invoices consume available account credit first, charging any remaining balance to the customer's card.
- **Credit cash-out:** When a customer has positive account credit, support may process a credit refund to their card for the remaining credit balance.
- **Cooling-off / card refund:** Within the first billing cycle, a customer may request a refund of card charges paid on their subscription, up to the total amount charged to their card minus prior card refunds.
- **Cancellation:** A customer may cancel their subscription at any time, moving the account to `canceled` status.

## Accounting & Product Expectations
- All balances remain non-negative and accurately reflect customer payments, service delivered, and refunds issued.
- Promotional credit is a one-time $30 incentive; no sequence of plan changes, renewals, credit cash-outs, or refunds should let a customer extract more cash back to their card than they actually paid in by card.
