import { cl, iv, bv, ev, ip, bp, assume, act, inv, ent, edge } from './builders.ts';

const invoiceAllowed = "(!reverse_before_invoice || accrual == 'none' || accrual == 'reversed')";

export default {
  id: 'accounting' as const,
  title: 'Month-End Close & Conservation',
  domain: 'accounting',
  group: 'secondary',
  tagline: 'Accrual reversal, late invoice, period cutoff',
  summary: 'Revenue is accrued in period 1 before the invoice exists. After the close the accrual is reversed, the invoice arrives, and a credit memo may follow.',
  depth: 9,
  sourceClauses: cl([
    'Revenue of {amount} for services delivered in period 1 is accrued before the invoice exists.',
    'Period 1 is then closed.',
    'In period 2 the accrual is reversed. The reversal posts its debit and credit legs as one atomic entry: {atomic_reversal}',
    'The customer invoice for {amount} is posted when it arrives, after the close.',
    'A credit memo of {credit_amount} may then be issued against the invoice.',
    'Once period 1 is closed, new postings are locked out of it and land in period 2 (cutoff lock): {cutoff_lock}',
    'The ledger must balance after every posting: total debits equal total credits.',
    'A closed period\'s revenue never changes.',
    'Revenue for the same service is never recognized twice.',
    'Material misstatements must be disclosed to the auditors.',
  ]),
  unsupportedClauses: [{
    clauseId: 'c10', text: 'Material misstatements must be disclosed to the auditors.',
    reason: '"Material" is an auditing judgment and disclosure happens outside the ledger; neither is a state the model can observe.',
  }],
  vars: [
    bv('p1_closed', false, 'Period 1 closed'),
    ev('accrual', ['none', 'accrued', 'reversing', 'reversed'], 'none', 'Accrual'),
    ev('invoice', ['none', 'posted'], 'none', 'Invoice'),
    bv('credit_memo', false, 'Credit memo issued'),
    iv('debits', 0, 0, 4000, 'Total debits', '$'),
    iv('credits', 0, 0, 4000, 'Total credits', '$'),
    iv('rev_p1', 0, -2000, 2000, 'Period 1 revenue', '$'),
    iv('rev_p2', 0, -2000, 2000, 'Period 2 revenue', '$'),
  ],
  params: [
    ip('amount', 'Service revenue', 100, 50, 500, 50, 'c1', '$'),
    ip('credit_amount', 'Credit memo amount', 30, 10, 50, 10, 'c5', '$'),
    bp('atomic_reversal', 'Accrual reversal is atomic', false, 'c3'),
    bp('cutoff_lock', 'Cutoff lock on closed periods', false, 'c6'),
  ],
  assumptions: [assume(
    'reverse_before_invoice', 'c4', 'Must the accrual be reversed first?',
    'If the invoice arrives while the accrual is still on the books, must the accrual be reversed before the invoice may be posted?',
    'If an accrual was booked for the service, it must be reversed before the invoice can be posted; an invoice with no prior accrual may still be posted.',
    'The invoice is posted whenever it arrives; the accrual is reversed separately.',
  )],
  actions: [
    act('accrue_revenue', 'Accrue period-1 revenue', 'c1', "!p1_closed && accrual == 'none'", [
      ['accrual', "'accrued'"], ['debits', 'debits + amount'], ['credits', 'credits + amount'], ['rev_p1', 'rev_p1 + amount'],
    ], 'Dr accrued receivable, Cr revenue in period 1.'),
    act('close_period', 'Close period 1', 'c2', '!p1_closed', [['p1_closed', 'true']], 'Month-end close; period 2 opens.'),
    act('reverse_accrual', 'Reverse the accrual', 'c3', "p1_closed && accrual == 'accrued'", [
      ['accrual', "atomic_reversal ? 'reversed' : 'reversing'"],
      ['debits', 'debits + amount'],
      ['credits', 'atomic_reversal ? credits + amount : credits'],
      ['rev_p2', 'rev_p2 - amount'],
    ], 'Dr revenue in period 2; the matching credit posts in the same entry only if the reversal is atomic.'),
    act('post_reversal_credit', 'Post the reversal\'s credit leg', 'c3', "accrual == 'reversing'",
      [['accrual', "'reversed'"], ['credits', 'credits + amount']], 'Cr accrued receivable — the second half of a non-atomic reversal.'),
    act('post_invoice', 'Post the customer invoice', 'c4', `p1_closed && invoice == 'none' && ${invoiceAllowed}`, [
      ['invoice', "'posted'"], ['debits', 'debits + amount'], ['credits', 'credits + amount'],
      ['rev_p1', 'cutoff_lock ? rev_p1 : rev_p1 + amount'], ['rev_p2', 'cutoff_lock ? rev_p2 + amount : rev_p2'],
    ], 'Dr receivable, Cr revenue. Without a cutoff lock the invoice is dated to the service period and lands in period 1.'),
    act('post_credit_memo', 'Issue a credit memo', 'c5', "invoice == 'posted' && !credit_memo", [
      ['credit_memo', 'true'], ['debits', 'debits + credit_amount'], ['credits', 'credits + credit_amount'],
      ['rev_p1', 'cutoff_lock ? rev_p1 : rev_p1 - credit_amount'], ['rev_p2', 'cutoff_lock ? rev_p2 - credit_amount : rev_p2'],
    ], 'Dr revenue, Cr receivable, in the same period as the invoice it corrects.'),
  ],
  invariants: [
    inv('ledger_balances', 'Ledger balances', 'state', 'c7', 'debits == credits', 'After every posting, total debits equal total credits.'),
    inv('closed_period_frozen', 'Closed period is frozen', 'step', 'c8', '!prev_p1_closed || next_rev_p1 == prev_rev_p1', 'Once period 1 is closed, its revenue never changes.'),
    inv('no_double_recognition', 'No double recognition', 'state', 'c9', 'rev_p1 + rev_p2 <= amount', 'Recognized revenue across both periods never exceeds what was actually delivered.'),
    inv('revenue_conserved', 'Revenue conserved at quiescence', 'terminal', 'c9',
      "invoice != 'posted' || rev_p1 + rev_p2 == amount - (credit_memo ? credit_amount : 0)",
      'When nothing is left to post, total recognized revenue equals the invoice less any credit memo.'),
  ],
  diagram: {
    entities: [
      ent('accruals', 'Accruals', 'estimate, then reversal', ['accrual'], 0, 0),
      ent('ledger', 'General ledger', 'debits = credits', ['debits', 'credits'], 0, 1),
      ent('billing', 'Billing', 'invoice & credit memo', ['invoice', 'credit_memo'], 0, 2),
      ent('close', 'Month-end close', 'locks period 1', ['p1_closed'], 1, 0),
      ent('revenue', 'Revenue', 'recognised per period', ['rev_p1', 'rev_p2'], 1, 1),
    ],
    edges: [
      edge('accrue_revenue', 'accruals', 'ledger', 'post'),
      edge('accrue_revenue', 'accruals', 'revenue', 'accrue / reverse'),
      edge('close_period', 'close', 'revenue', 'closes P1'),
      edge('reverse_accrual', 'accruals', 'ledger', 'post'),
      edge('reverse_accrual', 'accruals', 'revenue', 'accrue / reverse'),
      edge('post_reversal_credit', 'accruals', 'ledger', 'post'),
      edge('post_invoice', 'billing', 'ledger', 'post'),
      edge('post_invoice', 'billing', 'revenue', 'invoice / memo'),
      edge('post_credit_memo', 'billing', 'ledger', 'post'),
      edge('post_credit_memo', 'billing', 'revenue', 'invoice / memo'),
    ],
  },
  suggestedFixes: [{
    id: 'atomic_and_locked', label: 'Atomic reversal + cutoff lock',
    english: 'Post the accrual reversal as one atomic entry, lock closed periods, and require any booked accrual to be reversed before the invoice is posted.',
    allowDeadActions: true,
    edits: [
      { kind: 'param', name: 'atomic_reversal', value: true },
      { kind: 'param', name: 'cutoff_lock', value: true },
      { kind: 'assumption', id: 'reverse_before_invoice', value: 'yes' },
    ],
  }],
};
