import { MAX_SPEC_CHARS } from '../server/lib/formalize.ts';

const IR_INPUT_SCHEMA = {
  type: 'object',
  description: 'Claude Proof transition-system IR JSON. Expressions use exact rational arithmetic (+ - * / %, comparisons, && || ! / and or not, ? :, min/max/abs/floor/ceil/if) over vars, params, and assumptions; step invariants also see prev_<var>, next_<var>, and action.',
  properties: {
    id: { type: 'string', description: 'Optional slug identifier (derived from title if omitted).' },
    title: { type: 'string', description: 'Human-readable specification title (required).' },
    domain: { type: 'string', description: 'Domain label (e.g. payments, iam, accounting, custom).' },
    summary: { type: 'string', description: 'Short plain-English summary of the system.' },
    depth: { type: 'integer', description: 'Default BFS depth bound (1..40, default 10).' },
    sourceClauses: {
      type: 'array',
      description: 'Plain-English rules with optional {param} placeholders.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Clause identifier (e.g. c1).' },
          text: { type: 'string', description: 'Rule wording, optionally referencing {param_name}.' },
        },
        required: ['id', 'text'],
      },
    },
    unsupportedClauses: {
      type: 'array',
      description: 'Out-of-scope rules explicitly abstained rather than dropped.',
      items: {
        type: 'object',
        properties: {
          clauseId: { type: 'string' },
          text: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['clauseId', 'text', 'reason'],
      },
    },
    vars: {
      type: 'array',
      description: 'Bounded state variables (int with init/min/max, bool with init, or enum with init/values).',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Identifier matching /^[A-Za-z_][A-Za-z0-9_]{0,47}$/.' },
          label: { type: 'string' },
          type: { type: 'string', enum: ['int', 'bool', 'enum'] },
          init: { description: 'Initial value (integer for int, boolean for bool, member string for enum).' },
          min: { type: 'integer', description: 'Lower bound (required for int).' },
          max: { type: 'integer', description: 'Upper bound (required for int; max - min <= 1000000).' },
          values: { type: 'array', items: { type: 'string' }, description: 'Allowed enum strings (required for enum).' },
          unit: { type: 'string' },
          clauseId: { type: 'string' },
        },
        required: ['name', 'type', 'init'],
      },
    },
    params: {
      type: 'array',
      description: 'Editable constants referenced by clauses and expressions.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          label: { type: 'string' },
          type: { type: 'string', enum: ['int', 'bool'] },
          value: { description: 'Integer (for int) or boolean (for bool).' },
          min: { type: 'integer' },
          max: { type: 'integer' },
          step: { type: 'integer' },
          unit: { type: 'string' },
          clauseId: { type: 'string' },
        },
        required: ['name', 'type', 'value'],
      },
    },
    assumptions: {
      type: 'array',
      description: 'Open or resolved yes/no assumptions branched on by the model checker.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          clauseId: { type: 'string' },
          label: { type: 'string' },
          question: { type: 'string' },
          yesLabel: { type: 'string' },
          noLabel: { type: 'string' },
          defaultState: { type: 'string', enum: ['unknown', 'yes', 'no'] },
          lean: { type: 'boolean' },
        },
        required: ['id', 'question'],
      },
    },
    actions: {
      type: 'array',
      description: 'Guarded simultaneous state transitions.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          label: { type: 'string' },
          clauseId: { type: 'string' },
          description: { type: 'string' },
          guardExpr: { type: 'string', description: 'Boolean expression enabling the action.' },
          effects: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                var: { type: 'string', description: 'Target state variable name.' },
                expr: { type: 'string', description: 'Expression evaluated on the pre-state.' },
              },
              required: ['var', 'expr'],
            },
          },
        },
        required: ['id', 'guardExpr', 'effects'],
      },
    },
    invariants: {
      type: 'array',
      description: 'Properties checked over every reachable state (state), transition (step), or terminal state (terminal).',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          kind: { type: 'string', enum: ['state', 'step', 'terminal'] },
          english: { type: 'string' },
          clauseId: { type: 'string' },
          expr: { type: 'string', description: 'Boolean invariant expression.' },
        },
        required: ['id', 'kind', 'expr'],
      },
    },
  },
  required: ['title', 'vars', 'actions', 'invariants'],
};

const verificationOptions = {
  assumptions: { type: 'object', description: 'Optional assumption overrides (assumption id -> "yes" | "no" | "unknown").' },
  params: { type: 'object', description: 'Optional parameter overrides (param name -> integer | boolean).' },
  depth: { type: 'integer', description: 'Optional BFS depth bound (1..40).' },
};

export const MCP_TOOLS = [
  {
    name: 'verify_ir',
    description: 'Validate and model-check a Claude Proof IR JSON, returning verdicts, shortest counterexamples, open distinguishing question, and diagnostics. Pass useZ3: true to run Z3 k-induction and reconcile JS BFS + Z3 verdicts via reconcile().',
    inputSchema: {
      type: 'object',
      required: ['ir'],
      properties: {
        ir: IR_INPUT_SCHEMA,
        ...verificationOptions,
        useZ3: { type: 'boolean', description: 'Optional: run Z3 (model_z3.py --inductive) and reconcile JS BFS + Z3 verdicts via reconcile().' },
      },
    },
  },
  {
    name: 'gate_spec',
    description: 'Run the full Claude Proof structural, coverage, parameter-faithfulness, unused-param, and vacuity gate on an IR JSON (optionally checked against verbatim English sourceText).',
    inputSchema: {
      type: 'object',
      required: ['ir'],
      properties: {
        ir: IR_INPUT_SCHEMA,
        sourceText: { type: 'string', description: 'Optional raw English specification text for sentence coverage and parameter-value faithfulness checks.' },
        ...verificationOptions,
      },
    },
  },
  {
    name: 'propose_fix',
    description: 'Deterministically search for the smallest verified rule edit (guard, assumption, or parameter change) that proves all invariants without weakening them or killing the model.',
    inputSchema: {
      type: 'object',
      required: ['ir'],
      properties: {
        ir: IR_INPUT_SCHEMA,
        ...verificationOptions,
      },
    },
  },
  {
    name: 'formalize_spec',
    description: 'Compile a plain-English specification into a validated Claude Proof IR using the validator-guided repair and faithfulness pipeline (requires ANTHROPIC_API_KEY in the server environment).',
    inputSchema: {
      type: 'object',
      required: ['spec'],
      properties: {
        spec: { type: 'string', description: `Plain-English rule specification to formalize (at most ${MAX_SPEC_CHARS} characters).` },
        maxRepairs: { type: 'integer', description: 'Optional maximum validator-guided repair passes (0..4, default 2).' },
        checkFaithfulness: { type: 'boolean', description: 'Run guard-faithfulness and atomic-fold audit (default true).' },
        includeDiagram: { type: 'boolean', description: 'Generate system-map diagram metadata (default false).' },
      },
    },
  },
  {
    name: 'generate_handoff',
    description: 'Generate SPEC.md, model_z3.py, full-file-locked test_model.py, editable sut_adapter.py, and the SHA-256 contractDigest from a Claude Proof IR JSON.',
    inputSchema: {
      type: 'object',
      required: ['ir'],
      properties: {
        ir: IR_INPUT_SCHEMA,
        ...verificationOptions,
        omittedSentences: { type: 'array', items: { type: 'string' }, description: 'Optional source sentences omitted due to clause limits (carried into SPEC.md section 3).' },
      },
    },
  },
  {
    name: 'verify_contract_digest',
    description: 'Cross-check SPEC.md and the full-file-locked test_model.py against its line-1 # CONTRACT_SHA256 header, CONTRACT_STATEMENTS_B64, and optional pinned expectedDigest.',
    inputSchema: {
      type: 'object',
      required: ['specMd', 'testModelPy'],
      properties: {
        specMd: { type: 'string', description: 'Full contents of SPEC.md.' },
        testModelPy: { type: 'string', description: 'Full contents of test_model.py.' },
        expectedDigest: { type: 'string', description: 'Optional expected 64-hex SHA-256 digest (or 16-hex short prefix) from generate_handoff to pin against both files.' },
      },
    },
  },
  {
    name: 'diff_specs',
    description: 'Semantically diff two Claude Proof IR revisions via product-IR model checking over guards, observable state, AND invariants, reporting equivalence, a minimal guard/state/invariant divergence witness or detail, boundedness, or incompatibility.',
    inputSchema: {
      type: 'object',
      required: ['irA', 'irB'],
      properties: {
        irA: IR_INPUT_SCHEMA,
        irB: IR_INPUT_SCHEMA,
        observableVars: { type: 'array', items: { type: 'string' }, description: 'Optional subset of shared variable names to check for state agreement.' },
        ...verificationOptions,
      },
    },
  },
  {
    name: 'must_reach',
    description: 'Check existential reachability of a boolean state predicate via !(expr) safety duality, returning reachable (with shortest replayed witness), unreachable (exhaustive closure), or inconclusive.',
    inputSchema: {
      type: 'object',
      required: ['ir', 'expr'],
      properties: {
        ir: IR_INPUT_SCHEMA,
        expr: { type: 'string', description: 'Boolean state expression over vars, params, and assumptions that must be reachable.' },
        ...verificationOptions,
      },
    },
  },
];
