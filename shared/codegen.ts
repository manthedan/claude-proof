import type { CheckedModel, IR, Verdict, VerifyOptions } from './types.ts';
import { type HandoffOptions, type BaseSnapshot, renderSpecMarkdown, handoffText, isHardened, resolveHandoffProvenance, tallyOpenProblems, claudeCodePrompt } from './codegen-spec.ts';
import { applyConfig, resolvedInits } from './ir.ts';
import { checkVacuity, verify } from './solver.ts';
import { contractStatementLock, extractSpecDigest, sha256Hex, CONTRACT_SHA256_HEADER_PREFIX, header, oneLine, pyStr, pyVal } from './codegen-expressions.ts';
import { renderPytestBody } from './codegen-hypothesis.ts';
import { renderTypescriptBody, typescriptAdapter } from './codegen-ts.ts';
import { renderZ3 } from './codegen-z3.ts';

export { Z3_SYMBOLIC_BUDGET_S } from './codegen-z3.ts';
export {
  toPython, toZ3, isNonlinear, sha256Hex, CONTRACT_SHA256_HEADER_PREFIX, extractSpecDigest,
  utf8ToBase64, base64ToUtf8, extractContractDigestHeader, contractStatementLock,
} from './codegen-expressions.ts';
export {
  type HandoffOptions, type OpenProblems, collectAuditWarnings, hasBlockingAuditCaveats, claudeCodePrompt, tallyOpenProblems, describeOpenProblems, describeUntested, stressTestOutcome,
} from './codegen-spec.ts';

function snapshot(sourceIr: IR, opts: HandoffOptions) {
  const ir = applyConfig(sourceIr, opts), vacuity = checkVacuity(ir, { maxStates: opts?.maxStates });
  const result = vacuity.result ?? verify(ir, { maxStates: opts?.maxStates });
  if (result.ok === false) {
    const first = result.errors?.[0];
    throw new Error(`cannot generate a handoff for an invalid spec${first ? `: ${first.path} ${first.message}` : ''}`);
  }
  const open = result.branchOn, base = result.branches[0].assign;
  const fixed: Record<string, boolean> = Object.assign(
    Object.create(null), Object.fromEntries(ir.assumptions.filter((a) => !open.includes(a.id)).map((a) => [a.id, base[a.id]])),
  );
  const worldKey = (assign: Record<string, boolean>) => open.map((id) => assign[id]);
  const violations: Record<string, boolean[][]> = Object.assign(
    Object.create(null), Object.fromEntries(ir.invariants.map((inv) => [inv.id, result.branches.filter((b) => b.traces[inv.id] || b.errorTraces[inv.id]).map((b) => worldKey(b.assign))])),
  );
  const status: Record<string, Verdict> = Object.assign(Object.create(null), Object.fromEntries(result.invariants.map((v) => [v.id, v.status])));
  const baseSnap: BaseSnapshot = {
    ir, base: sourceIr, result, vacuity, provenance: resolveHandoffProvenance(sourceIr, opts), open, fixed, worldKey, violations, status, lock: contractStatementLock(ir),
  };
  const draftSpecMd = renderSpecMarkdown(baseSnap, opts, '0'.repeat(16));
  const specExtracted = extractSpecDigest(draftSpecMd);
  const specMdSha256 = sha256Hex(specExtracted.ok ? specExtracted.canonicalSpec : draftSpecMd);
  const testModelBody = opts.language === 'typescript' ? renderTypescriptBody(ir, draftSpecMd, result) : renderPytestBody(baseSnap, specMdSha256);
  const contractSha256 = sha256Hex(testModelBody), contractShort = contractSha256.slice(0, 16);
  return { ...baseSnap, specMd: renderSpecMarkdown(baseSnap, opts, contractShort), specMdSha256, testModelBody, contractSha256, contractShort };
}

type Snap = ReturnType<typeof snapshot>;
function z3Input(ir: IR, result: CheckedModel) {
  const open = result.branchOn, base = result.branches[0].assign;
  const fixed: Record<string, boolean> = Object.assign(
    Object.create(null), Object.fromEntries(ir.assumptions.filter((a) => !open.includes(a.id)).map((a) => [a.id, base[a.id]])),
  );
  const worldKey = (assign: Record<string, boolean>) => open.map((id) => assign[id]);
  const status: Record<string, Verdict> = Object.assign(Object.create(null), Object.fromEntries(result.invariants.map((v) => [v.id, v.status])));
  return { ir, result, open, fixed, status, worldKey };
}
export function generateZ3(sourceIr: IR, opts: VerifyOptions & { verified?: CheckedModel } = {}, snap: Snap | null = null) {
  if (snap) return renderZ3(snap, opts);
  const ir = applyConfig(sourceIr, opts);
  const result = opts.verified ?? verify(ir, { maxStates: opts.maxStates });
  if (result.ok === false) {
    const first = result.errors?.[0];
    throw new Error(`cannot generate a handoff for an invalid spec${first ? `: ${first.path} ${first.message}` : ''}`);
  }
  return renderZ3(z3Input(ir, result), opts);
}
export const generateSpecMarkdown = (sourceIr: IR, opts: HandoffOptions = {}, snap: Snap | null = null) => (snap ?? snapshot(sourceIr, opts)).specMd;
export const generatePytest = (sourceIr: IR, opts: HandoffOptions = {}, snap: Snap | null = null) => {
  const { testModelBody, contractSha256 } = snap ?? snapshot(sourceIr, { ...opts, language: 'python' });
  return `${CONTRACT_SHA256_HEADER_PREFIX}${contractSha256}\n${testModelBody}`;
};

/** A commented starting point that names this spec's real state keys and action ids; the active default stays the reference model. */
function adapterTemplate(ir: IR, open: string[]) {
  const inits = resolvedInits(ir), ids = ir.actions.map((a) => pyStr(a.id));
  const kind = (v: IR['vars'][number]) => (v.type === 'int' ? `int ${v.min}..${v.max}` : v.type === 'bool' ? 'bool' : `str, one of ${v.values.map(pyStr).join(' | ')}`);
  const branches = (body: string) => ir.actions.flatMap((a, i) => [
    `        ${i ? 'elif' : 'if'} action_id == ${pyStr(a.id)}:  # ${oneLine([a.clauseId, a.label].filter(Boolean).join(': '))}`, `            ${body}`,
  ]);
  return [
    '#', '# Template: uncomment, fill in every "...", and delete the import above.',
    ...(open.length ? [`# world maps each open assumption id (${open.join(', ')}) to the True/False reading under test.`] : []),
    '#',
    ...[
      'class SystemUnderTest:', '    def __init__(self, world=None):', '        self.world = dict(world or {})', '        self.impl = ...  # build your real system here', '',
      '    @property', '    def state(self):', '        return {',
      ...ir.vars.map((v, i) => `            ${pyStr(v.name)}: ...,  # ${kind(v)}, starts ${pyVal(inits[i])}${v.label ? `: ${oneLine(v.label)}` : ''}`),
      '        }', '',
      '    def enabled(self, action_id):', ...branches('return ...'), '        raise KeyError(action_id)', '',
      '    def step(self, action_id):', '        if not self.enabled(action_id):', '            return  # a disabled action must leave state unchanged',
      ...branches('...'), '',
      '    def is_terminal(self):', `        return not any(self.enabled(a) for a in (${ids.join(', ')}${ids.length === 1 ? ',' : ''}))`,
    ].map((line) => (line ? `# ${line}` : '#')),
    '',
  ];
}

export const generateSutAdapter = (sourceIr: IR, opts: VerifyOptions = {}, snap: Snap | null = null, { ir, open } = snap ?? snapshot(sourceIr, opts)) => [
  ...header([
    `${oneLine(ir.title)}: editable SystemUnderTest adapter for test_model.py.`,
    '',
    'test_model.py is 100% locked by its line-1 # CONTRACT_SHA256 header and must NOT',
    'be edited. Wire your real implementation here instead by replacing SystemUnderTest',
    'with an adapter class implementing four members:',
    '',
    '  state              dict mapping every state variable name to its current value',
    '                     (exact Python types: bool for bools, int for ints, str for enums;',
    '                     0/1 may not substitute for False/True or vice versa)',
    '  enabled(action_id) bool: whether action_id can fire in the current state',
    '  step(action_id)    execute action_id and update state; when action_id is disabled,',
    '                     step(action_id) MUST leave state unchanged (either raise',
    '                     Blocked/ValueError without mutating state, or no-op)',
    '  is_terminal()      bool: true iff no action fires and none was clipped/errored',
    '',
    'Run the locked contract tests against your adapter:',
    '',
    '  pytest test_model.py',
  ]),
  'from test_model import ReferenceModel as SystemUnderTest', '',
  '# NOT WIRED YET: the line above tests ReferenceModel against itself, so `pytest test_model.py` passes out of the box',
  '# and proves nothing about your service until you swap SystemUnderTest for an adapter wrapping your real implementation.',
  ...adapterTemplate(ir, open),
  '__all__ = ["SystemUnderTest"]', '',
].join('\n');

export function generateHandoff(sourceIr: IR, opts: HandoffOptions = {}) {
  const snap = snapshot(sourceIr, opts), hardened = isHardened(snap.result, snap.vacuity, snap.provenance);
  const problems = tallyOpenProblems(snap.ir, snap.result, snap.vacuity, snap.provenance);
  return {
    hardened, problems, openProblems: problems.total, prompt: handoffText(claudeCodePrompt(hardened, problems), opts.language),
    result: snap.result, contractDigest: snap.contractSha256, contractDigestShort: snap.contractShort,
    files: [
      { name: 'SPEC.md', language: 'markdown', content: generateSpecMarkdown(sourceIr, opts, snap) },
      { name: 'model_z3.py', language: 'python', content: generateZ3(sourceIr, opts, snap) },
      ...(opts.language === 'typescript' ? [
        { name: 'test_model.test.ts', language: 'typescript', content: `// CONTRACT_SHA256: ${snap.contractSha256}\n${snap.testModelBody}` },
        { name: 'sut_adapter.ts', language: 'typescript', content: typescriptAdapter(snap.ir) },
      ] : [
        { name: 'test_model.py', language: 'python', content: generatePytest(sourceIr, opts, snap) },
        { name: 'sut_adapter.py', language: 'python', content: generateSutAdapter(sourceIr, opts, snap) },
      ]),
    ],
  };
}
