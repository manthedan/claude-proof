import { cl, iv, ev, ip, bp, assume, act, inv, ent, edge } from './builders.ts';

const cardRefund = '(promo_clawback ? max(0, refund_amount - promo_spent) : refund_amount)';

export default {
  id: 'payments' as const,
  title: 'Payments & Refunds',
  domain: 'payments',
  group: 'primary',
  tagline: 'Promo credit, partial refunds, webhook retries',
  summary: 'An order paid partly with promo credit is refunded. The processor confirms the refund by webhook and may deliver that webhook more than once.',
  depth: 8,
  sourceClauses: cl([
    'An order costs {price}. Promo credit of {promo_credit} is applied first and the rest is charged to the customer\'s card.',
    'After paying, the customer may request a refund of {refund_amount}, never more than the order price.',
    'The refund takes effect when the processor\'s refund.succeeded webhook arrives: the handler returns the money to the card.',
    'The processor may redeliver the same webhook, up to {webhook_redeliveries}.',
    'The handler deduplicates webhook deliveries by event id, the idempotency key: {dedupe_webhooks}',
    'The merchant must never return more money to a card than it captured from it.',
    'A refund is applied to the ledger exactly once.',
    'Refunds should reach the customer\'s bank within 5–10 business days.',
  ]),
  unsupportedClauses: [{
    clauseId: 'c8', text: 'Refunds should reach the customer\'s bank within 5–10 business days.',
    reason: 'A real-time deadline on a third-party bank is outside the bounded transition-system fragment: there is no clock or external settlement process in the model.',
  }],
  vars: [
    ev('status', ['cart', 'paid', 'refund_pending', 'refunded'], 'cart', 'Order status'),
    iv('card_net', 0, -1000, 400, 'Net captured on card', '$'),
    iv('promo_spent', 0, 0, 100, 'Promo credit used', '$'),
    iv('refunds_applied', 0, 0, 6, 'Refunds applied'),
    iv('deliveries', 0, 0, 6, 'Webhook deliveries'),
  ],
  params: [
    ip('price', 'Order price', 100, 50, 200, 10, 'c1', '$'),
    ip('promo_credit', 'Promo credit applied', 20, 0, 50, 5, 'c1', '$'),
    ip('refund_amount', 'Refund requested', 90, 10, 200, 10, 'c2', '$'),
    ip('webhook_redeliveries', 'Webhook redeliveries', 2, 0, 3, 1, 'c4', 'retries'),
    bp('dedupe_webhooks', 'Webhook handler dedupes by event id', false, 'c5'),
  ],
  assumptions: [assume(
    'promo_clawback', 'c3', 'Promo clawback on refund',
    'When a refunded order was partly paid with promo credit, is the promo portion deducted from what goes back to the card?',
    'Promo credit is clawed back first: the card refund is reduced by the promo credit used.',
    'The full refund amount goes back to the card; promo credit is not clawed back.',
  )],
  actions: [
    act('pay', 'Customer pays', 'c1', "status == 'cart'", [
      ['status', "'paid'"], ['card_net', 'price - promo_credit'], ['promo_spent', 'promo_credit'],
    ], 'Promo credit is applied and the remainder is captured on the card.'),
    act('request_refund', 'Customer requests refund', 'c2', "status == 'paid' && refund_amount <= price",
      [['status', "'refund_pending'"]], 'The refund is sent to the processor and awaits confirmation.'),
    act('webhook_refund_succeeded', 'Refund webhook arrives', 'c3', "status == 'refund_pending'", [
      ['status', "'refunded'"], ['card_net', `card_net - ${cardRefund}`], ['refunds_applied', 'refunds_applied + 1'], ['deliveries', 'deliveries + 1'],
    ], 'The handler books the refund against the card.'),
    act('webhook_redelivered', 'Same webhook redelivered', 'c4', "status == 'refunded' && deliveries <= webhook_redeliveries", [
      ['deliveries', 'deliveries + 1'],
      ['card_net', `dedupe_webhooks ? card_net : card_net - ${cardRefund}`],
      ['refunds_applied', 'dedupe_webhooks ? refunds_applied : refunds_applied + 1'],
    ], 'The processor retries the identical refund.succeeded event.'),
  ],
  invariants: [
    inv('card_never_negative', 'Card is never over-refunded', 'state', 'c6', 'card_net >= 0',
      'The merchant never returns more money to a card than it captured from it.'),
    inv('refund_applied_once', 'Refund applied exactly once', 'state', 'c7', "status == 'refunded' ? refunds_applied == 1 : refunds_applied == 0",
      'Once a refund webhook succeeds, the refund hits the ledger exactly once — never zero times and never twice.'),
    inv('single_refund_within_capture', 'One refund never exceeds the card charge', 'step', 'c6', 'prev_card_net - next_card_net <= price - promo_credit',
      'No single refund sends more to the card than the card originally paid.'),
  ],
  diagram: {
    entities: [
      ent('promo', 'Promo credit', 'applied before the card', ['promo_spent'], 0, 0),
      ent('customer', 'Customer', 'buyer', [], 0, 1),
      ent('card', 'Card ledger', 'merchant balance', ['card_net'], 0, 2),
      ent('queue', 'Webhook queue', 'processor events', ['deliveries'], 1, 1),
      ent('handler', 'Refund handler', 'books each delivery', ['status', 'refunds_applied'], 1, 2),
    ],
    edges: [
      edge('pay', 'customer', 'card', 'pay'),
      edge('pay', 'customer', 'promo', 'promo first'),
      edge('request_refund', 'customer', 'queue', 'request refund'),
      edge('webhook_refund_succeeded', 'queue', 'handler', 'deliver'),
      edge('webhook_refund_succeeded', 'handler', 'card', 'refund to card'),
      edge('webhook_redelivered', 'queue', 'handler', 'redeliver', 'retry'),
      edge('webhook_redelivered', 'handler', 'card', 'refund to card'),
    ],
  },
  suggestedFixes: [{
    id: 'idempotent_clawback', label: 'Idempotent webhooks + promo clawback',
    english: 'Deduplicate refund webhooks by event id, and state that promo credit is clawed back before money returns to the card.',
    edits: [{ kind: 'param', name: 'dedupe_webhooks', value: true }, { kind: 'assumption', id: 'promo_clawback', value: 'yes' }],
  }],
};
