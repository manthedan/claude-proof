// Accounting month-end close — accrual, reversal, late invoice, credit memo, cutoff.
const invoiceAllowed = "(!reverse_before_invoice || accrual == 'none' || accrual == 'reversed')";

export default {
  id: 'accounting' as const,
  title: 'Month-End Close & Conservation',
  domain: 'accounting',
  group: 'secondary',
  tagline: 'Accrual reversal, late invoice, period cutoff',
  summary: 'Revenue is accrued in period 1 before the invoice exists. After the close the accrual is reversed, the invoice arrives, and a credit memo may follow.',
  depth: 9,
  sourceClauses: [
    { id: 'c1', text: 'Revenue of {amount} for services delivered in period 1 is accrued before the invoice exists.' },
    { id: 'c2', text: 'Period 1 is then closed.' },
    { id: 'c3', text: 'In period 2 the accrual is reversed. The reversal posts its debit and credit legs as one atomic entry: {atomic_reversal}' },
    { id: 'c4', text: 'The customer invoice for {amount} is posted when it arrives, after the close.' },
    { id: 'c5', text: 'A credit memo of {credit_amount} may then be issued against the invoice.' },
    { id: 'c6', text: 'Once period 1 is closed, new postings are locked out of it and land in period 2 (cutoff lock): {cutoff_lock}' },
    { id: 'c7', text: 'The ledger must balance after every posting: total debits equal total credits.' },
    { id: 'c8', text: 'A closed period\'s revenue never changes.' },
    { id: 'c9', text: 'Revenue for the same service is never recognized twice.' },
    { id: 'c10', text: 'Material misstatements must be disclosed to the auditors.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c10', text: 'Material misstatements must be disclosed to the auditors.', reason: '"Material" is an auditing judgment and disclosure happens outside the ledger; neither is a state the model can observe.' },
  ],
  vars: [
    { name: 'p1_closed', type: 'bool', init: false, label: 'Period 1 closed' },
    { name: 'accrual', type: 'enum', values: ['none', 'accrued', 'reversing', 'reversed'], init: 'none', label: 'Accrual' },
    { name: 'invoice', type: 'enum', values: ['none', 'posted'], init: 'none', label: 'Invoice' },
    { name: 'credit_memo', type: 'bool', init: false, label: 'Credit memo issued' },
    { name: 'debits', type: 'int', init: 0, min: 0, max: 4000, label: 'Total debits', unit: '$' },
    { name: 'credits', type: 'int', init: 0, min: 0, max: 4000, label: 'Total credits', unit: '$' },
    { name: 'rev_p1', type: 'int', init: 0, min: -2000, max: 2000, label: 'Period 1 revenue', unit: '$' },
    { name: 'rev_p2', type: 'int', init: 0, min: -2000, max: 2000, label: 'Period 2 revenue', unit: '$' },
  ],
  params: [
    { id: 'amount', name: 'amount', label: 'Service revenue', type: 'int', value: 100, min: 50, max: 500, step: 50, unit: '$', clauseId: 'c1' },
    { id: 'credit_amount', name: 'credit_amount', label: 'Credit memo amount', type: 'int', value: 30, min: 10, max: 50, step: 10, unit: '$', clauseId: 'c5' },
    { id: 'atomic_reversal', name: 'atomic_reversal', label: 'Accrual reversal is atomic', type: 'bool', value: false, clauseId: 'c3' },
    { id: 'cutoff_lock', name: 'cutoff_lock', label: 'Cutoff lock on closed periods', type: 'bool', value: false, clauseId: 'c6' },
  ],
  assumptions: [
    {
      id: 'reverse_before_invoice', clauseId: 'c4', label: 'Must the accrual be reversed first?',
      question: 'If the invoice arrives while the accrual is still on the books, must the accrual be reversed before the invoice may be posted?',
      yesLabel: 'If an accrual was booked for the service, it must be reversed before the invoice can be posted; an invoice with no prior accrual may still be posted.',
      noLabel: 'The invoice is posted whenever it arrives; the accrual is reversed separately.',
      defaultState: 'unknown', lean: true,
    },
  ],
  actions: [
    {
      id: 'accrue_revenue', name: 'accrue_revenue', label: 'Accrue period-1 revenue', clauseId: 'c1',
      guardExpr: "!p1_closed && accrual == 'none'",
      effects: [
        { var: 'accrual', expr: "'accrued'" },
        { var: 'debits', expr: 'debits + amount' },
        { var: 'credits', expr: 'credits + amount' },
        { var: 'rev_p1', expr: 'rev_p1 + amount' },
      ],
      description: 'Dr accrued receivable, Cr revenue in period 1.',
    },
    {
      id: 'close_period', name: 'close_period', label: 'Close period 1', clauseId: 'c2',
      guardExpr: '!p1_closed',
      effects: [{ var: 'p1_closed', expr: 'true' }],
      description: 'Month-end close; period 2 opens.',
    },
    {
      id: 'reverse_accrual', name: 'reverse_accrual', label: 'Reverse the accrual', clauseId: 'c3',
      guardExpr: "p1_closed && accrual == 'accrued'",
      effects: [
        { var: 'accrual', expr: "atomic_reversal ? 'reversed' : 'reversing'" },
        { var: 'debits', expr: 'debits + amount' },
        { var: 'credits', expr: 'atomic_reversal ? credits + amount : credits' },
        { var: 'rev_p2', expr: 'rev_p2 - amount' },
      ],
      description: 'Dr revenue in period 2; the matching credit posts in the same entry only if the reversal is atomic.',
    },
    {
      id: 'post_reversal_credit', name: 'post_reversal_credit', label: 'Post the reversal\'s credit leg', clauseId: 'c3',
      guardExpr: "accrual == 'reversing'",
      effects: [
        { var: 'accrual', expr: "'reversed'" },
        { var: 'credits', expr: 'credits + amount' },
      ],
      description: 'Cr accrued receivable — the second half of a non-atomic reversal.',
    },
    {
      id: 'post_invoice', name: 'post_invoice', label: 'Post the customer invoice', clauseId: 'c4',
      guardExpr: `p1_closed && invoice == 'none' && ${invoiceAllowed}`,
      effects: [
        { var: 'invoice', expr: "'posted'" },
        { var: 'debits', expr: 'debits + amount' },
        { var: 'credits', expr: 'credits + amount' },
        { var: 'rev_p1', expr: 'cutoff_lock ? rev_p1 : rev_p1 + amount' },
        { var: 'rev_p2', expr: 'cutoff_lock ? rev_p2 + amount : rev_p2' },
      ],
      description: 'Dr receivable, Cr revenue. Without a cutoff lock the invoice is dated to the service period and lands in period 1.',
    },
    {
      id: 'post_credit_memo', name: 'post_credit_memo', label: 'Issue a credit memo', clauseId: 'c5',
      guardExpr: "invoice == 'posted' && !credit_memo",
      effects: [
        { var: 'credit_memo', expr: 'true' },
        { var: 'debits', expr: 'debits + credit_amount' },
        { var: 'credits', expr: 'credits + credit_amount' },
        { var: 'rev_p1', expr: 'cutoff_lock ? rev_p1 : rev_p1 - credit_amount' },
        { var: 'rev_p2', expr: 'cutoff_lock ? rev_p2 - credit_amount : rev_p2' },
      ],
      description: 'Dr revenue, Cr receivable, in the same period as the invoice it corrects.',
    },
  ],
  invariants: [
    { id: 'ledger_balances', name: 'Ledger balances', kind: 'state', english: 'After every posting, total debits equal total credits.', clauseId: 'c7', expr: 'debits == credits' },
    { id: 'closed_period_frozen', name: 'Closed period is frozen', kind: 'step', english: 'Once period 1 is closed, its revenue never changes.', clauseId: 'c8', expr: '!prev_p1_closed || next_rev_p1 == prev_rev_p1' },
    { id: 'no_double_recognition', name: 'No double recognition', kind: 'state', english: 'Recognized revenue across both periods never exceeds what was actually delivered.', clauseId: 'c9', expr: 'rev_p1 + rev_p2 <= amount' },
    { id: 'revenue_conserved', name: 'Revenue conserved at quiescence', kind: 'terminal', english: 'When nothing is left to post, total recognized revenue equals the invoice less any credit memo.', clauseId: 'c9', expr: "invoice != 'posted' || rev_p1 + rev_p2 == amount - (credit_memo ? credit_amount : 0)" },
  ],
  // Where each posting goes: both sub-ledgers post to the general ledger and move recognised revenue.
  diagram: {
    entities: [
      { id: 'accruals', label: 'Accruals', role: 'estimate, then reversal', vars: ['accrual'], row: 0, col: 0 },
      { id: 'ledger', label: 'General ledger', role: 'debits = credits', vars: ['debits', 'credits'], row: 0, col: 1 },
      { id: 'billing', label: 'Billing', role: 'invoice & credit memo', vars: ['invoice', 'credit_memo'], row: 0, col: 2 },
      { id: 'close', label: 'Month-end close', role: 'locks period 1', vars: ['p1_closed'], row: 1, col: 0 },
      { id: 'revenue', label: 'Revenue', role: 'recognised per period', vars: ['rev_p1', 'rev_p2'], row: 1, col: 1 },
    ],
    edges: [
      { actionId: 'accrue_revenue', from: 'accruals', to: 'ledger', label: 'post', kind: 'flow' },
      { actionId: 'accrue_revenue', from: 'accruals', to: 'revenue', label: 'accrue / reverse', kind: 'flow' },
      { actionId: 'close_period', from: 'close', to: 'revenue', label: 'closes P1', kind: 'flow' },
      { actionId: 'reverse_accrual', from: 'accruals', to: 'ledger', label: 'post', kind: 'flow' },
      { actionId: 'reverse_accrual', from: 'accruals', to: 'revenue', label: 'accrue / reverse', kind: 'flow' },
      { actionId: 'post_reversal_credit', from: 'accruals', to: 'ledger', label: 'post', kind: 'flow' },
      { actionId: 'post_invoice', from: 'billing', to: 'ledger', label: 'post', kind: 'flow' },
      { actionId: 'post_invoice', from: 'billing', to: 'revenue', label: 'invoice / memo', kind: 'flow' },
      { actionId: 'post_credit_memo', from: 'billing', to: 'ledger', label: 'post', kind: 'flow' },
      { actionId: 'post_credit_memo', from: 'billing', to: 'revenue', label: 'invoice / memo', kind: 'flow' },
    ],
  },
  suggestedFixes: [
    {
      id: 'atomic_and_locked', label: 'Atomic reversal + cutoff lock',
      english: 'Post the accrual reversal as one atomic entry, lock closed periods, and require any booked accrual to be reversed before the invoice is posted.',
      allowDeadActions: true,
      edits: [
        { kind: 'param', name: 'atomic_reversal', value: true },
        { kind: 'param', name: 'cutoff_lock', value: true },
        { kind: 'assumption', id: 'reverse_before_invoice', value: 'yes' },
      ],
    },
  ],
};
