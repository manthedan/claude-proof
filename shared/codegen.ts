import type { IR, Verdict, VerifyOptions } from './types.ts';
import { type HandoffOptions, type BaseSnapshot, renderSpecMarkdown, isHardened, resolveHandoffProvenance } from './codegen-spec.ts';
import { applyConfig } from './ir.ts';
import { checkVacuity, verify } from './solver.ts';
import { contractStatementLock, extractSpecDigest, sha256Hex, CONTRACT_SHA256_HEADER_PREFIX } from './contract-lock.ts';
import { renderPytestBody } from './codegen-hypothesis.ts';
import { header, oneLine } from './codegen-expressions.ts';
import { renderZ3 } from './codegen-z3.ts';
export { Z3_SYMBOLIC_BUDGET_S } from './codegen-z3.ts';
export { toPython, toZ3, isNonlinear } from './codegen-expressions.ts';
export {
  sha256Hex, CONTRACT_SHA256_HEADER_PREFIX, extractSpecDigest, utf8ToBase64, base64ToUtf8,
  extractContractDigestHeader, contractStatementLock,
} from './contract-lock.ts';
export { type HandoffOptions, collectAuditWarnings } from './codegen-spec.ts';

function snapshot(sourceIr: IR, opts: HandoffOptions) {
  const ir = applyConfig(sourceIr, opts);
  const vacuity = checkVacuity(ir, { maxStates: opts?.maxStates });
  const result = vacuity.result ?? verify(ir, { maxStates: opts?.maxStates });
  if (result.ok === false) {
    const first = result.errors?.[0];
    throw new Error(`cannot generate a handoff for an invalid spec${first ? `: ${first.path} ${first.message}` : ''}`);
  }
  const open = result.branchOn;
  const base = result.branches[0].assign;
  const fixed: Record<string, boolean> = Object.create(null);
  for (const a of ir.assumptions) if (!open.includes(a.id)) fixed[a.id] = base[a.id];
  const worldKey = (assign: Record<string, boolean>) => open.map((id) => assign[id]);
  const violations: Record<string, boolean[][]> = Object.create(null);
  for (const inv of ir.invariants) violations[inv.id] = [];
  for (const b of result.branches) {
    for (const inv of ir.invariants) {
      if (b.traces[inv.id] || b.errorTraces[inv.id]) violations[inv.id].push(worldKey(b.assign));
    }
  }
  const status: Record<string, Verdict> = Object.create(null);
  for (const v of result.invariants) status[v.id] = v.status;
  const lock = contractStatementLock(ir);
  const provenance = resolveHandoffProvenance(sourceIr, opts);
  const baseSnap: BaseSnapshot = { ir, result, vacuity, provenance, open, fixed, worldKey, violations, status, lock };
  const draftSpecMd = renderSpecMarkdown(baseSnap, opts, '0'.repeat(16));
  const specExtracted = extractSpecDigest(draftSpecMd);
  const specMdSha256 = sha256Hex(specExtracted.ok ? specExtracted.canonicalSpec : draftSpecMd);
  const testModelBody = renderPytestBody(baseSnap, specMdSha256);
  const contractSha256 = sha256Hex(testModelBody);
  const contractShort = contractSha256.slice(0, 16);
  const specMd = renderSpecMarkdown(baseSnap, opts, contractShort);
  return { ...baseSnap, specMd, specMdSha256, testModelBody, contractSha256, contractShort };
}

export function generateZ3(sourceIr: IR, opts: VerifyOptions = {}, snap: ReturnType<typeof snapshot> | null = null) {
  return renderZ3(snap ?? snapshot(sourceIr, opts), opts);
}

export function generateSpecMarkdown(sourceIr: IR, opts: HandoffOptions = {}, snap: ReturnType<typeof snapshot> | null = null) {
  return (snap ?? snapshot(sourceIr, opts)).specMd;
}

export function generatePytest(sourceIr: IR, opts: HandoffOptions = {}, snap: ReturnType<typeof snapshot> | null = null) {
  const { testModelBody, contractSha256 } = snap ?? snapshot(sourceIr, opts);
  return `${CONTRACT_SHA256_HEADER_PREFIX}${contractSha256}\n${testModelBody}`;
}

export function generateSutAdapter(sourceIr: IR, opts: VerifyOptions = {}, snap: ReturnType<typeof snapshot> | null = null) {
  const { ir } = snap ?? snapshot(sourceIr, opts);
  const L = [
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
    'from test_model import ReferenceModel as SystemUnderTest',
    '',
    '# Swap SystemUnderTest above for an adapter wrapping your real implementation.',
    '__all__ = ["SystemUnderTest"]',
    '',
  ];
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// Bundle
// ---------------------------------------------------------------------------

/**
 * Generate the full handoff for the current configuration of a spec.
 * Returns { files: [{ name, language, content }], result, hardened, contractDigest, contractDigestShort }.
 */
export function generateHandoff(sourceIr: IR, opts: HandoffOptions = {}) {
  const snap = snapshot(sourceIr, opts);
  return {
    hardened: isHardened(snap.result, snap.vacuity, snap.provenance),
    result: snap.result,
    contractDigest: snap.contractSha256,
    contractDigestShort: snap.contractShort,
    files: [
      { name: 'SPEC.md', language: 'markdown', content: generateSpecMarkdown(sourceIr, opts, snap) },
      { name: 'model_z3.py', language: 'python', content: generateZ3(sourceIr, opts, snap) },
      { name: 'test_model.py', language: 'python', content: generatePytest(sourceIr, opts, snap) },
      { name: 'sut_adapter.py', language: 'python', content: generateSutAdapter(sourceIr, opts, snap) },
    ],
  };
}
