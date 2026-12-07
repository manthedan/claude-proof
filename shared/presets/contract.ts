// Commercial contract — breach notice, cure period, force majeure, automatic termination fee.
export default {
  id: 'contract' as const,
  title: 'Cure Period vs. Force Majeure',
  domain: 'contract',
  group: 'secondary',
  tagline: 'Breach notice, cure window, automatic termination fee',
  summary: 'A supply agreement gives the Supplier a cure period after a breach notice, terminates automatically with a fee if the breach is not cured, and suspends performance during force majeure.',
  depth: 11,
  sourceClauses: [
    { id: 'c1', text: 'If the Supplier misses a delivery, the Buyer may serve a breach notice.' },
    { id: 'c2', text: 'The Supplier then has {cure_days} to cure the breach.' },
    { id: 'c3', text: 'If the breach is not cured within the cure period, the agreement terminates automatically and the Supplier owes a termination fee of {termination_fee}.' },
    { id: 'c4', text: 'During a force majeure event the Supplier\'s performance is suspended, so the breach cannot be cured.' },
    { id: 'c5', text: 'Force majeure takes precedence over the cure clock: the cure period is tolled while the event lasts: {fm_tolls_cure}' },
    { id: 'c6', text: 'The Supplier must never be terminated without a full cure period of days on which performance was possible.' },
    { id: 'c7', text: 'No automatic termination may trigger while force majeure is in effect.' },
    { id: 'c8', text: 'The Supplier shall use commercially reasonable efforts to mitigate the effects of force majeure.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c8', text: 'The Supplier shall use commercially reasonable efforts to mitigate the effects of force majeure.', reason: '"Commercially reasonable efforts" is an open-textured legal standard decided on the facts; there is no state or transition that captures it.' },
  ],
  vars: [
    { name: 'status', type: 'enum', values: ['performing', 'breached', 'noticed', 'cured', 'terminated'], init: 'performing', label: 'Agreement status' },
    { name: 'fm_active', type: 'bool', init: false, label: 'Force majeure in effect' },
    { name: 'fm_used', type: 'bool', init: false, label: 'Force majeure has occurred' },
    { name: 'clock', type: 'int', init: 0, min: 0, max: 10, label: 'Cure clock', unit: 'days' },
    { name: 'workable', type: 'int', init: 0, min: 0, max: 10, label: 'Days cure was possible', unit: 'days' },
    { name: 'fee_owed', type: 'int', init: 0, min: 0, max: 100000, label: 'Termination fee owed', unit: '$' },
  ],
  params: [
    { id: 'cure_days', name: 'cure_days', label: 'Cure period', type: 'int', value: 3, min: 1, max: 5, step: 1, unit: 'days', clauseId: 'c2' },
    { id: 'termination_fee', name: 'termination_fee', label: 'Termination fee', type: 'int', value: 25000, min: 5000, max: 100000, step: 5000, unit: '$', clauseId: 'c3' },
    { id: 'fm_tolls_cure', name: 'fm_tolls_cure', label: 'Force majeure tolls the cure period', type: 'bool', value: false, clauseId: 'c5' },
  ],
  assumptions: [
    {
      id: 'fm_bars_termination', clauseId: 'c4', label: 'Is termination barred during force majeure?',
      question: 'If the cure period has already run out when force majeure is in effect, is automatic termination held back until the event ends?',
      yesLabel: 'Automatic termination cannot trigger while a force majeure event is in effect.',
      noLabel: 'Automatic termination triggers as soon as the cure period has run, force majeure or not.',
      defaultState: 'unknown', lean: true,
    },
  ],
  actions: [
    {
      id: 'miss_delivery', name: 'miss_delivery', label: 'Supplier misses a delivery', clauseId: 'c1',
      guardExpr: "status == 'performing'",
      effects: [{ var: 'status', expr: "'breached'" }],
      description: 'A breach occurs.',
    },
    {
      id: 'send_breach_notice', name: 'send_breach_notice', label: 'Buyer serves breach notice', clauseId: 'c1',
      guardExpr: "status == 'breached'",
      effects: [{ var: 'status', expr: "'noticed'" }, { var: 'clock', expr: '0' }, { var: 'workable', expr: '0' }],
      description: 'The cure period starts.',
    },
    {
      id: 'fm_begins', name: 'fm_begins', label: 'Force majeure event begins', clauseId: 'c4',
      guardExpr: "!fm_active && !fm_used && status != 'cured' && status != 'terminated'",
      effects: [{ var: 'fm_active', expr: 'true' }, { var: 'fm_used', expr: 'true' }],
      description: 'Performance is suspended.',
    },
    {
      id: 'fm_ends', name: 'fm_ends', label: 'Force majeure event ends', clauseId: 'c4',
      guardExpr: 'fm_active',
      effects: [{ var: 'fm_active', expr: 'false' }],
      description: 'Performance resumes.',
    },
    {
      id: 'day_passes', name: 'day_passes', label: 'A day passes', clauseId: 'c2',
      guardExpr: "status == 'noticed' && clock < cure_days",
      effects: [
        { var: 'clock', expr: '(fm_tolls_cure && fm_active) ? clock : clock + 1' },
        { var: 'workable', expr: 'fm_active ? workable : workable + 1' },
      ],
      description: 'The cure clock advances unless it is tolled.',
    },
    {
      id: 'supplier_cures', name: 'supplier_cures', label: 'Supplier cures the breach', clauseId: 'c2',
      guardExpr: "status == 'noticed' && !fm_active",
      effects: [{ var: 'status', expr: "'cured'" }],
      description: 'The late delivery is made good.',
    },
    {
      id: 'auto_terminate', name: 'auto_terminate', label: 'Agreement terminates automatically', clauseId: 'c3',
      guardExpr: "status == 'noticed' && clock >= cure_days && (!fm_bars_termination || !fm_active)",
      effects: [{ var: 'status', expr: "'terminated'" }, { var: 'fee_owed', expr: 'termination_fee' }],
      description: 'The cure period has lapsed; the termination fee becomes due.',
    },
  ],
  invariants: [
    { id: 'full_cure_window', name: 'Full cure window before termination', kind: 'state', english: 'The Supplier is never terminated without a full cure period of days on which curing was actually possible.', clauseId: 'c6', expr: "status != 'terminated' || workable >= cure_days" },
    { id: 'no_termination_during_fm', name: 'No termination during force majeure', kind: 'state', english: 'Automatic termination never triggers while a force majeure event is in effect.', clauseId: 'c7', expr: "status != 'terminated' || !fm_active" },
    { id: 'fee_only_on_termination', name: 'Fee only on termination', kind: 'state', english: 'A termination fee is owed only if the agreement actually terminated.', clauseId: 'c3', expr: "fee_owed == 0 || status == 'terminated'" },
  ],
  // Who acts on the agreement, and what runs the cure clock. The canvas draws this; the checker ignores it.
  diagram: {
    entities: [
      { id: 'supplier', label: 'Supplier', role: 'must deliver', vars: [], row: 0, col: 0 },
      { id: 'agreement', label: 'Agreement', role: 'supply contract', vars: ['status', 'fee_owed'], row: 0, col: 1 },
      { id: 'buyer', label: 'Buyer', role: 'may serve notice', vars: [], row: 0, col: 2 },
      { id: 'fm', label: 'Force majeure', role: 'suspends performance', vars: ['fm_active'], row: 1, col: 0 },
      { id: 'cure', label: 'Cure clock', role: 'days since notice', vars: ['clock', 'workable'], row: 1, col: 1 },
    ],
    edges: [
      { actionId: 'miss_delivery', from: 'supplier', to: 'agreement', label: 'misses delivery', kind: 'flow' },
      { actionId: 'supplier_cures', from: 'supplier', to: 'agreement', label: 'cures', kind: 'flow' },
      { actionId: 'send_breach_notice', from: 'buyer', to: 'agreement', label: 'breach notice', kind: 'flow' },
      { actionId: 'send_breach_notice', from: 'agreement', to: 'cure', label: 'starts clock', kind: 'flow' },
      { actionId: 'auto_terminate', from: 'cure', to: 'agreement', label: 'terminates', kind: 'flow' },
      { actionId: 'fm_begins', from: 'fm', to: 'cure', label: 'begins / ends', kind: 'flow' },
      { actionId: 'fm_ends', from: 'fm', to: 'cure', label: 'begins / ends', kind: 'flow' },
      { actionId: 'day_passes', from: 'cure', to: 'cure', label: 'day passes', kind: 'flow' },
    ],
  },
  suggestedFixes: [
    {
      id: 'precedence', label: 'Explicit precedence clause',
      english: 'State that force majeure takes precedence: it tolls the cure period and bars automatic termination while it lasts.',
      edits: [
        { kind: 'param', name: 'fm_tolls_cure', value: true },
        { kind: 'assumption', id: 'fm_bars_termination', value: 'yes' },
      ],
    },
  ],
};
