// Payments & Refunds — promo credit, partial refund, async webhook retries.
const cardRefund = '(promo_clawback ? max(0, refund_amount - promo_spent) : refund_amount)';

export default {
  id: 'payments' as const,
  title: 'Payments & Refunds',
  domain: 'payments',
  group: 'primary',
  tagline: 'Promo credit, partial refunds, webhook retries',
  summary: 'An order paid partly with promo credit is refunded. The processor confirms the refund by webhook and may deliver that webhook more than once.',
  depth: 8,
  sourceClauses: [
    { id: 'c1', text: 'An order costs {price}. Promo credit of {promo_credit} is applied first and the rest is charged to the customer\'s card.' },
    { id: 'c2', text: 'After paying, the customer may request a refund of {refund_amount}, never more than the order price.' },
    { id: 'c3', text: 'The refund takes effect when the processor\'s refund.succeeded webhook arrives: the handler returns the money to the card.' },
    { id: 'c4', text: 'The processor may redeliver the same webhook, up to {webhook_redeliveries}.' },
    { id: 'c5', text: 'The handler deduplicates webhook deliveries by event id, the idempotency key: {dedupe_webhooks}' },
    { id: 'c6', text: 'The merchant must never return more money to a card than it captured from it.' },
    { id: 'c7', text: 'A refund is applied to the ledger exactly once.' },
    { id: 'c8', text: 'Refunds should reach the customer\'s bank within 5–10 business days.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c8', text: 'Refunds should reach the customer\'s bank within 5–10 business days.', reason: 'A real-time deadline on a third-party bank is outside the bounded transition-system fragment: there is no clock or external settlement process in the model.' },
  ],
  vars: [
    { name: 'status', type: 'enum', values: ['cart', 'paid', 'refund_pending', 'refunded'], init: 'cart', label: 'Order status' },
    { name: 'card_net', type: 'int', init: 0, min: -1000, max: 400, label: 'Net captured on card', unit: '$' },
    { name: 'promo_spent', type: 'int', init: 0, min: 0, max: 100, label: 'Promo credit used', unit: '$' },
    { name: 'refunds_applied', type: 'int', init: 0, min: 0, max: 6, label: 'Refunds applied' },
    { name: 'deliveries', type: 'int', init: 0, min: 0, max: 6, label: 'Webhook deliveries' },
  ],
  params: [
    { id: 'price', name: 'price', label: 'Order price', type: 'int', value: 100, min: 50, max: 200, step: 10, unit: '$', clauseId: 'c1' },
    { id: 'promo_credit', name: 'promo_credit', label: 'Promo credit applied', type: 'int', value: 20, min: 0, max: 50, step: 5, unit: '$', clauseId: 'c1' },
    { id: 'refund_amount', name: 'refund_amount', label: 'Refund requested', type: 'int', value: 90, min: 10, max: 200, step: 10, unit: '$', clauseId: 'c2' },
    { id: 'webhook_redeliveries', name: 'webhook_redeliveries', label: 'Webhook redeliveries', type: 'int', value: 2, min: 0, max: 3, step: 1, unit: 'retries', clauseId: 'c4' },
    { id: 'dedupe_webhooks', name: 'dedupe_webhooks', label: 'Webhook handler dedupes by event id', type: 'bool', value: false, clauseId: 'c5' },
  ],
  assumptions: [
    {
      id: 'promo_clawback', clauseId: 'c3', label: 'Promo clawback on refund',
      question: 'When a refunded order was partly paid with promo credit, is the promo portion deducted from what goes back to the card?',
      yesLabel: 'Promo credit is clawed back first: the card refund is reduced by the promo credit used.',
      noLabel: 'The full refund amount goes back to the card; promo credit is not clawed back.',
      defaultState: 'unknown', lean: true,
    },
  ],
  actions: [
    {
      id: 'pay', name: 'pay', label: 'Customer pays', clauseId: 'c1',
      guardExpr: "status == 'cart'",
      effects: [
        { var: 'status', expr: "'paid'" },
        { var: 'card_net', expr: 'price - promo_credit' },
        { var: 'promo_spent', expr: 'promo_credit' },
      ],
      description: 'Promo credit is applied and the remainder is captured on the card.',
    },
    {
      id: 'request_refund', name: 'request_refund', label: 'Customer requests refund', clauseId: 'c2',
      guardExpr: "status == 'paid' && refund_amount <= price",
      effects: [{ var: 'status', expr: "'refund_pending'" }],
      description: 'The refund is sent to the processor and awaits confirmation.',
    },
    {
      id: 'webhook_refund_succeeded', name: 'webhook_refund_succeeded', label: 'Refund webhook arrives', clauseId: 'c3',
      guardExpr: "status == 'refund_pending'",
      effects: [
        { var: 'status', expr: "'refunded'" },
        { var: 'card_net', expr: `card_net - ${cardRefund}` },
        { var: 'refunds_applied', expr: 'refunds_applied + 1' },
        { var: 'deliveries', expr: 'deliveries + 1' },
      ],
      description: 'The handler books the refund against the card.',
    },
    {
      id: 'webhook_redelivered', name: 'webhook_redelivered', label: 'Same webhook redelivered', clauseId: 'c4',
      guardExpr: "status == 'refunded' && deliveries <= webhook_redeliveries",
      effects: [
        { var: 'deliveries', expr: 'deliveries + 1' },
        { var: 'card_net', expr: `dedupe_webhooks ? card_net : card_net - ${cardRefund}` },
        { var: 'refunds_applied', expr: 'dedupe_webhooks ? refunds_applied : refunds_applied + 1' },
      ],
      description: 'The processor retries the identical refund.succeeded event.',
    },
  ],
  invariants: [
    { id: 'card_never_negative', name: 'Card is never over-refunded', kind: 'state', english: 'The merchant never returns more money to a card than it captured from it.', clauseId: 'c6', expr: 'card_net >= 0' },
    { id: 'refund_applied_once', name: 'Refund applied exactly once', kind: 'state', english: 'Once a refund webhook succeeds, the refund hits the ledger exactly once — never zero times and never twice.', clauseId: 'c7', expr: "status == 'refunded' ? refunds_applied == 1 : refunds_applied == 0" },
    { id: 'single_refund_within_capture', name: 'One refund never exceeds the card charge', kind: 'step', english: 'No single refund sends more to the card than the card originally paid.', clauseId: 'c6', expr: 'prev_card_net - next_card_net <= price - promo_credit' },
  ],
  // Who holds what, and which action moves something between them. The canvas draws this; the checker ignores it.
  diagram: {
    entities: [
      { id: 'promo', label: 'Promo credit', role: 'applied before the card', vars: ['promo_spent'], row: 0, col: 0 },
      { id: 'customer', label: 'Customer', role: 'buyer', vars: [], row: 0, col: 1 },
      { id: 'card', label: 'Card ledger', role: 'merchant balance', vars: ['card_net'], row: 0, col: 2 },
      { id: 'queue', label: 'Webhook queue', role: 'processor events', vars: ['deliveries'], row: 1, col: 1 },
      { id: 'handler', label: 'Refund handler', role: 'books each delivery', vars: ['status', 'refunds_applied'], row: 1, col: 2 },
    ],
    edges: [
      { actionId: 'pay', from: 'customer', to: 'card', label: 'pay', kind: 'flow' },
      { actionId: 'pay', from: 'customer', to: 'promo', label: 'promo first', kind: 'flow' },
      { actionId: 'request_refund', from: 'customer', to: 'queue', label: 'request refund', kind: 'flow' },
      { actionId: 'webhook_refund_succeeded', from: 'queue', to: 'handler', label: 'deliver', kind: 'flow' },
      { actionId: 'webhook_refund_succeeded', from: 'handler', to: 'card', label: 'refund to card', kind: 'flow' },
      { actionId: 'webhook_redelivered', from: 'queue', to: 'handler', label: 'redeliver', kind: 'retry' },
      { actionId: 'webhook_redelivered', from: 'handler', to: 'card', label: 'refund to card', kind: 'flow' },
    ],
  },
  suggestedFixes: [
    {
      id: 'idempotent_clawback', label: 'Idempotent webhooks + promo clawback',
      english: 'Deduplicate refund webhooks by event id, and state that promo credit is clawed back before money returns to the card.',
      edits: [
        { kind: 'param', name: 'dedupe_webhooks', value: true },
        { kind: 'assumption', id: 'promo_clawback', value: 'yes' },
      ],
    },
  ],
};
