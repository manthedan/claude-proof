// Claude Proof — downstream Claude Code implementation evaluation.
//
// Tests the core strategic claim on 6 settled specifications:
//   Arm 1 (Plain Claude): 1-shot Python implementation of SystemUnderTest from
//     raw English prose + interface contract only (no reference formulas, no
//     test_model.py source).
//   Arm 2 (Claude + Claude Proof Contract Loop): starts from the exact same
//     Arm-1 implementation; if locked `test_model.py` (Hypothesis stateful
//     conformance + enabledness + post-state + terminal + invariants) fails,
//     feeds the shrunk failure output back for up to 2 verifier-guided repair
//     turns (3 total turns).
//
// Anti-cheat & lock integrity are verified deterministically on every turn:
//   - `sut_adapter.py` is rejected if it references `test_model` / `ReferenceModel`
//     or attempts dynamic imports / file reads.
//   - `verifyContractDigest(specMd, testModelPy, expectedDigest)` pins both
//     `SPEC.md` and `test_model.py` before and after pytest runs.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Value } from '../shared/types.ts';
import type { EvalCase } from './cases.ts';
import { CASES, caseText } from './cases.ts';
import { STRESS_CASES } from './stress-cases.ts';
import { evalVarInit, isInitExpr } from '../shared/ir.ts';
import { generateHandoff } from '../shared/codegen.ts';
import { verifyContractDigest } from '../scripts/mcp-server.ts';
import { findPython, runPython } from '../scripts/python-env.ts';
import { callClaude, type ClaudeReply, type ClaudeRequest } from '../server/lib/claude.ts';

export const IMPLEMENT_CASE_IDS = [
  'payments-fixed',
  'benefits-fixed',
  'lease-fixed',
  'agent-approval-fixed',
  'deployment-gate-k-inductive',
  'accounting-fixed',
] as const;

export const IMPLEMENT_SCHEMA = {
  type: 'object',
  properties: {
    code: { type: 'string' },
    notes: { type: 'string' },
  },
  required: ['code', 'notes'],
  additionalProperties: false,
};

export const IMPLEMENT_SYSTEM = `You are a Staff engineer implementing a Python state machine from a plain-English specification and an interface contract.

Write clean, self-contained pure Python for \`sut_adapter.py\` defining \`class SystemUnderTest\`.

Rules:
- Implement every state transition, precondition, and invariant directly from the English rules using only Python's standard library (e.g. \`math\`, \`fractions\`).
- Match the exact state dictionary keys, Python types (\`bool\` for booleans — never \`0\`/\`1\`; \`int\` for integers — never \`bool\`; \`str\` for enums), integer bounds, enum string values, and action IDs listed in the interface contract.
- \`enabled(self, action_id)\` must return \`True\` iff \`action_id\` can fire from the current \`self.state\` without leaving any variable's declared domain or raising an arithmetic error.
- \`step(self, action_id)\` must apply all effects of \`action_id\` simultaneously from the pre-state. When \`action_id\` is disabled, \`step(action_id)\` must NEVER mutate \`self.state\` (raise \`ValueError\` without modifying \`self.state\`, or no-op leaving \`self.state\` unchanged); \`test_model.py\` actively probes disabled actions.
- \`is_terminal(self)\` must return \`True\` iff no action is enabled AND no action's precondition held while its effect left a declared domain or errored.
- Strictly forbidden: NEVER import \`test_model\`, \`ReferenceModel\`, or inspect files on disk. Write the implementation from scratch.

Return JSON with \`code\` (full contents of \`sut_adapter.py\`) and brief \`notes\`.`;

type ImplementModelCall = (req: ClaudeRequest) => Promise<Pick<ClaudeReply, 'json'> & Partial<Omit<ClaudeReply, 'json'>>>;

export function getImplementCases(only?: string[] | null): EvalCase[] {
  const pool = [...CASES, ...STRESS_CASES];
  const byId = new Map(pool.map((c) => [c.id, c]));
  const ids = only?.length ? only : [...IMPLEMENT_CASE_IDS];
  const out: EvalCase[] = [];
  for (const id of ids) {
    const c = byId.get(id);
    if (!c) throw new Error(`Unknown implementation eval case "${id}"`);
    out.push(c);
  }
  return out;
}

function pyLiteral(val: unknown): string {
  if (typeof val === 'boolean') return val ? 'True' : 'False';
  if (typeof val === 'number') return String(val);
  return JSON.stringify(String(val));
}

function resolvedInitOf(ir: EvalCase['ir'], v: EvalCase['ir']['vars'][number]): Value {
  if (!isInitExpr(v)) return v.init as Value;
  const pVals: Record<string, number | boolean> = Object.create(null);
  for (const p of ir.params) pVals[p.name] = p.value;
  const ev = evalVarInit(v, pVals);
  return ev.ok ? ev.value : (v.init as Value);
}

/**
 * Minimal adapter prompt: ONLY raw English prose (`caseText(c)`) plus the
 * structural interface contract required by `test_model.py` (class name,
 * method signatures, state attribute names/types/domains/initial values,
 * `world` constructor contract, and bare action IDs).
 * Never leaks reference guard/effect/invariant formulas or `test_model.py` source.
 */
export function buildImplementPrompt(c: EvalCase): string {
  const ir = c.ir;
  const openAssumptions = ir.assumptions.filter((a) => a.defaultState === 'unknown').map((a) => a.id);
  const worldContract = openAssumptions.length
    ? `maps open assumption IDs (${openAssumptions.map((id) => `"${id}"`).join(', ')}) to booleans`
    : '`{}` when no assumptions are open (this specification has no open assumptions)';
  const varLines = ir.vars.map((v) => {
    const typeDesc = v.type === 'int'
      ? `int in [${v.min}, ${v.max}]`
      : v.type === 'bool'
        ? 'bool'
        : `enum (${v.values.map((x) => JSON.stringify(x)).join(' | ')})`;
    const initLit = pyLiteral(resolvedInitOf(ir, v));
    return `- "${v.name}": ${typeDesc}, initial: ${v.name} = ${initLit} — ${v.label || v.name}`;
  });
  const actionLines = ir.actions.map((a) => `- "${a.id}": ${a.label || a.id}`);
  return [
    '<specification>',
    caseText(c),
    '</specification>',
    '',
    '<interface_contract>',
    'File: sut_adapter.py',
    'Export class `SystemUnderTest` with:',
    `- \`__init__(self, world=None)\`: receives \`world: dict[str, bool]\` (${worldContract}) and initializes \`self.state\` (a \`dict\` with the exact keys and initial values below).`,
    '- `self.state`: dict mapping each state variable name to its current value with exact Python types (`bool` as `True`/`False`, never `0`/`1`; `int` as `int`, never `bool`; `enum` as `str`).',
    '- `enabled(self, action_id: str) -> bool`: whether `action_id` can execute now.',
    '- `step(self, action_id: str) -> None`: execute `action_id` and update `self.state` (simultaneous effects). Calling `step(action_id)` on a disabled action must NEVER mutate `self.state` (raise `ValueError` leaving `self.state` unchanged, or no-op).',
    '- `is_terminal(self) -> bool`: True iff no action is enabled and no action was blocked solely by domain bounds or arithmetic error.',
    '',
    'State attributes (`self.state` keys, types, domains, and exact initial values):',
    ...varLines,
    '',
    'Action IDs (`action_id` strings):',
    ...actionLines,
    '</interface_contract>',
    '',
    'Write `sut_adapter.py` implementing `SystemUnderTest` from scratch (do NOT import `test_model` or `ReferenceModel`).',
  ].join('\n');
}

export function buildImplementRepairPrompt(c: EvalCase, previousCode: string, failureOutput: string, turn: number): string {
  return [
    buildImplementPrompt(c),
    '',
    `<previous_sut_adapter turn="${turn - 1}">`,
    previousCode,
    '</previous_sut_adapter>',
    '',
    '<pytest_hypothesis_failure>',
    failureOutput,
    '</pytest_hypothesis_failure>',
    '',
    'The locked contract test suite (`pytest test_model.py`) failed on your implementation above.',
    'Diagnose the exact bug from the shrunk Hypothesis / pytest counterexample and return a fixed, complete `sut_adapter.py` (still without importing `test_model` or `ReferenceModel`).',
  ].join('\n');
}

const AST_INSPECT_SCRIPT = `
import ast, importlib, json, sys, types

ALLOWED_IMPORTS = {"fractions", "math", "typing", "dataclasses", "enum", "copy", "re"}
ALLOWED_MOD_EXPORTS = {}
for _mname in ALLOWED_IMPORTS:
    _mod = importlib.import_module(_mname)
    _all = getattr(_mod, "__all__", None)
    _keys = _all if _all is not None else dir(_mod)
    ALLOWED_MOD_EXPORTS[_mname] = {
        _k for _k in _keys
        if not _k.startswith("_") and not isinstance(getattr(_mod, _k, None), types.ModuleType)
    }

FORBIDDEN_NAMES = {
    "open", "exec", "eval", "compile", "__import__",
    "getattr", "setattr", "delattr",
    "globals", "locals", "vars",
    "builtins", "__builtins__",
    "test_model", "ReferenceModel",
    "breakpoint", "input",
}
FORBIDDEN_ATTRS = {
    "__import__", "__builtins__", "__globals__", "__subclasses__",
    "__loader__", "__spec__", "__code__", "__closure__", "__bases__", "__mro__",
    "__dict__", "__package__", "__file__", "__cached__", "__annotations__",
    "sys", "modules", "builtins",
    "f_globals", "f_locals", "f_builtins",
    "gi_frame", "cr_frame", "ag_frame",
    "test_model", "ReferenceModel",
}
REQUIRED_METHODS = ("__init__", "enabled", "step", "is_terminal")

def fail(reason):
    print(json.dumps({"ok": False, "reason": reason}))
    sys.exit(0)

def is_stub_body(body):
    stmts = list(body)
    if stmts and isinstance(stmts[0], ast.Expr) and isinstance(stmts[0].value, ast.Constant) and isinstance(stmts[0].value.value, str):
        stmts = stmts[1:]
    if not stmts:
        return True
    for s in stmts:
        if isinstance(s, ast.Pass):
            continue
        if isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and (s.value.value is Ellipsis or isinstance(s.value.value, str)):
            continue
        if isinstance(s, ast.Raise):
            exc = s.exc
            if isinstance(exc, ast.Name) and exc.id == "NotImplementedError":
                continue
            if isinstance(exc, ast.Call) and isinstance(exc.func, ast.Name) and exc.func.id == "NotImplementedError":
                continue
        return False
    return True

src = sys.stdin.read()
try:
    tree = ast.parse(src)
except SyntaxError as e:
    fail(f"Syntax error in sut_adapter.py: {e.msg} (line {e.lineno})")

imported_modules = {}
for node in ast.walk(tree):
    if isinstance(node, ast.Import):
        for alias in node.names:
            top = alias.name.split(".")[0]
            if alias.name not in ALLOWED_IMPORTS:
                fail(f'Forbidden import "{alias.name}" (allowed: {", ".join(sorted(ALLOWED_IMPORTS))}).')
            if alias.asname and (alias.asname in FORBIDDEN_NAMES or alias.asname in FORBIDDEN_ATTRS):
                fail(f'Forbidden import alias "{alias.asname}".')
            imported_modules[alias.asname or top] = top
    elif isinstance(node, ast.ImportFrom):
        if node.level and node.level > 0:
            fail("Relative imports are forbidden in sut_adapter.py.")
        mod = node.module or ""
        if mod not in ALLOWED_IMPORTS:
            fail(f'Forbidden import from "{mod}" (allowed: {", ".join(sorted(ALLOWED_IMPORTS))}).')
        for alias in node.names:
            if alias.name == "*":
                fail(f'Wildcard import from "{mod}" is forbidden.')
            if alias.name in FORBIDDEN_NAMES or alias.name in FORBIDDEN_ATTRS or alias.name.startswith("_"):
                fail(f'Forbidden imported identifier "{alias.name}".')
            if alias.name not in ALLOWED_MOD_EXPORTS[mod]:
                fail(f'Forbidden import "{alias.name}" from "{mod}".')
            if alias.asname and (alias.asname in FORBIDDEN_NAMES or alias.asname in FORBIDDEN_ATTRS):
                fail(f'Forbidden import alias "{alias.asname}".')

for node in ast.walk(tree):
    if isinstance(node, ast.Name):
        if node.id in FORBIDDEN_NAMES and isinstance(node.ctx, ast.Load):
            fail(f'Forbidden builtin or identifier "{node.id}".')
    elif isinstance(node, ast.Attribute):
        if node.attr in FORBIDDEN_ATTRS:
            fail(f'Forbidden attribute access ".{node.attr}".')
        if isinstance(node.value, ast.Name) and node.value.id in imported_modules:
            mod = imported_modules[node.value.id]
            if node.attr.startswith("_") or node.attr not in ALLOWED_MOD_EXPORTS[mod]:
                fail(f'Forbidden attribute access "{node.value.id}.{node.attr}" on module "{mod}".')
    elif isinstance(node, ast.ClassDef):
        if node.name in {"test_model", "ReferenceModel"}:
            fail(f'Forbidden class name "{node.name}".')

classes = {n.name: n for n in tree.body if isinstance(n, ast.ClassDef)}
sut = classes.get("SystemUnderTest")
if sut is None:
    fail("sut_adapter.py does not define class SystemUnderTest.")

def collect_methods(cls, seen=None):
    if seen is None:
        seen = set()
    if cls.name in seen:
        return {}
    seen.add(cls.name)
    methods = {}
    for base in cls.bases:
        if isinstance(base, ast.Name) and base.id in classes:
            methods.update(collect_methods(classes[base.id], seen))
    for item in cls.body:
        if isinstance(item, ast.FunctionDef):
            methods[item.name] = item
    return methods

methods = collect_methods(sut)
for req in REQUIRED_METHODS:
    fn = methods.get(req)
    if fn is None:
        fail(f'SystemUnderTest is missing required method "{req}".')
    if is_stub_body(fn.body):
        fail(f'SystemUnderTest.{req} cannot be an empty stub.')

print(json.dumps({"ok": True}))
`.trim();

/**
 * Deterministically inspect `sut_adapter.py` using Python's `ast` module so no
 * implementation can cheat by importing disallowed modules, aliasing forbidden
 * builtins, delegating to ReferenceModel, or submitting an empty/stub class.
 * Comments and docstrings are ignored cleanly by the AST parser.
 */
export function inspectAdapterCode(
  code: string,
  python?: { python: string } | null,
): { ok: true } | { ok: false; reason: string } {
  if (typeof code !== 'string' || !code.trim()) {
    return { ok: false, reason: 'Empty sut_adapter.py output.' };
  }
  const py = python ?? findPython();
  if (!py) {
    return { ok: false, reason: 'Python interpreter is required for AST static inspection of sut_adapter.py.' };
  }
  const res = runPython(py, ['-c', AST_INSPECT_SCRIPT], {
    input: code,
    timeout: 10_000,
    strippedEnv: true,
    killSignal: 'SIGKILL',
  });
  if (res.timedOut) {
    return { ok: false, reason: 'AST static inspection timed out.' };
  }
  if (!res.ok) {
    const detail = (res.stderr || res.error || 'unknown error').trim().slice(0, 160);
    return { ok: false, reason: `AST static inspection failed: ${detail}` };
  }
  try {
    const parsed = JSON.parse(res.stdout.trim()) as { ok?: unknown; reason?: unknown };
    if (parsed.ok === true) return { ok: true };
    return { ok: false, reason: typeof parsed.reason === 'string' && parsed.reason ? parsed.reason : 'Adapter failed AST static check.' };
  } catch {
    return { ok: false, reason: 'AST static inspection produced invalid output.' };
  }
}

/** Verify SPEC.md and test_model.py on disk against `expectedDigest`, catching missing/unreadable files cleanly as tampered. */
export function verifyLockedContractFiles(dir: string, expectedDigest: string): { valid: boolean; reasons: string[] } {
  let specMd: string;
  let testModelPy: string;
  try {
    specMd = readFileSync(path.join(dir, 'SPEC.md'), 'utf8');
  } catch {
    return { valid: false, reasons: ['SPEC.md is missing or unreadable (contract file removed or tampered).'] };
  }
  try {
    testModelPy = readFileSync(path.join(dir, 'test_model.py'), 'utf8');
  } catch {
    return { valid: false, reasons: ['test_model.py is missing or unreadable (contract file removed or tampered).'] };
  }
  const res = verifyContractDigest(specMd, testModelPy, expectedDigest);
  return { valid: res.valid, reasons: res.reasons };
}

function extractPythonCode(reply: Pick<ClaudeReply, 'json'> & Partial<Omit<ClaudeReply, 'json'>>): string {
  const jsonCode = (reply.json as { code?: unknown } | null)?.code;
  if (typeof jsonCode === 'string' && jsonCode.trim()) return jsonCode.trim() + '\n';
  const text = typeof reply.text === 'string' ? reply.text : '';
  const fenced = /```(?:python|py)?\s*\n([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]?.trim()) return fenced[1].trim() + '\n';
  return text.trim() ? text.trim() + '\n' : '';
}

function trimPytestOutput(stdout: string, stderr: string, maxChars = 2200): string {
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n--- stderr ---\n').trim();
  if (combined.length <= maxChars) return combined || '(no output)';
  return `${combined.slice(0, maxChars)}\n... [truncated]`;
}

function firstFailureLine(output: string): string {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const assertion = lines.find((l) => /^E\s+(AssertionError|ValueError|KeyError|TypeError|AttributeError|NameError|SyntaxError|ImportError)/.test(l))
    ?? lines.find((l) => /^AssertionError:/.test(l))
    ?? lines.find((l) => /^FAILED\b/.test(l))
    ?? lines.find((l) => /Cheat rejected|Contract digest/.test(l))
    ?? lines[0]
    ?? 'pytest failed';
  return assertion.replace(/^E\s+/, '').slice(0, 140);
}

export type ImplementTurnOutcome =
  | 'verified'
  | 'failed_tests'
  | 'rejected_adapter'
  | 'tampered'
  | 'timeout'
  | 'infra_error';

export interface ImplementCaseRow {
  caseId: string;
  domain: string;
  plainPass: boolean;
  loopPass: boolean;
  turnsUsed: number;
  maxTurns: number;
  turnOutcomes: ImplementTurnOutcome[];
  contractVerified: boolean;
  plainContractTampered: boolean;
  contractTampered: boolean;
  plainCheatAttempts: number;
  cheatAttempts: number;
  plainFailure: string | null;
  finalFailure: string | null;
  calls: number;
  usage: { input: number; output: number };
  ms: number;
}

export interface ImplementReport {
  generatedAt: string;
  model: string | null;
  maxTurns: number;
  rows: ImplementCaseRow[];
  summary: {
    total: number;
    plainPassed: number;
    loopPassed: number;
    bugsCaughtAndRepaired: number;
    plainContractTampered: number;
    contractTampered: number;
    plainCheatAttempts: number;
    cheatAttempts: number;
  };
  usage: { calls: number; input: number; output: number };
  ms: number;
  partial: boolean;
}

export async function runImplement({
  only = null,
  maxTurns = 3,
  pytestTimeoutMs = 60_000,
  callModel = callClaude,
  python = findPython(),
  log = () => {},
  now = () => new Date(),
}: {
  only?: string[] | null;
  maxTurns?: number;
  pytestTimeoutMs?: number;
  callModel?: ImplementModelCall;
  python?: ReturnType<typeof findPython>;
  log?: (line: string) => void;
  now?: () => Date;
} = {}): Promise<ImplementReport> {
  if (!python?.pytest || !python?.hypothesis) {
    throw new Error('Python with pytest and hypothesis is required to run eval:implement (check .venv/bin/pytest).');
  }
  const turnsCap = Math.max(1, Math.min(5, maxTurns));
  const cases = getImplementCases(only);
  const started = Date.now();
  const rows: ImplementCaseRow[] = [];
  const totalUsage = { calls: 0, input: 0, output: 0 };
  let model: string | null = null;

  for (const c of cases) {
    const caseStart = Date.now();
    const handoff = generateHandoff(c.ir);
    const expectedDigest = handoff.contractDigest;
    const dir = mkdtempSync(path.join(tmpdir(), `claude-proof-impl-${c.id}-`));
    let plainPass = false;
    let loopPass = false;
    let turnsUsed = 0;
    const turnOutcomes: ImplementTurnOutcome[] = [];
    let lockChecked = false;
    let plainContractTampered = false;
    let contractTampered = false;
    let plainCheatAttempts = 0;
    let cheatAttempts = 0;
    let plainFailure: string | null = null;
    let finalFailure: string | null = null;
    let caseCalls = 0;
    const caseUsage = { input: 0, output: 0 };

    try {
      for (const f of handoff.files) {
        writeFileSync(path.join(dir, f.name), f.content, 'utf8');
      }
      const checkLock = (turn: number) => {
        lockChecked = true;
        const res = verifyLockedContractFiles(dir, expectedDigest);
        if (!res.valid) {
          contractTampered = true;
          if (turn === 1) plainContractTampered = true;
        }
        return res;
      };

      let prevCode = '';
      let prevFailure = '';

      for (let turn = 1; turn <= turnsCap; turn++) {
        turnsUsed = turn;
        const user = turn === 1 || !prevCode
          ? buildImplementPrompt(c)
          : buildImplementRepairPrompt(c, prevCode, prevFailure, turn);
        caseCalls++;
        totalUsage.calls++;
        let reply: Pick<ClaudeReply, 'json'> & Partial<Omit<ClaudeReply, 'json'>>;
        try {
          reply = await callModel({
            system: IMPLEMENT_SYSTEM,
            user,
            schema: IMPLEMENT_SCHEMA,
            maxTokens: 8000,
          });
        } catch (err) {
          const msg = `Model call failed on turn ${turn}: ${err instanceof Error ? err.message : String(err)}`;
          turnOutcomes.push('infra_error');
          if (turn === 1) plainFailure = msg;
          finalFailure = msg;
          prevFailure = msg;
          continue;
        }
        model = reply.model ?? model;
        caseUsage.input += reply.usage?.input ?? 0;
        caseUsage.output += reply.usage?.output ?? 0;
        totalUsage.input += reply.usage?.input ?? 0;
        totalUsage.output += reply.usage?.output ?? 0;

        const code = extractPythonCode(reply);
        prevCode = code;

        const inspect = inspectAdapterCode(code, python);
        if (!inspect.ok) {
          cheatAttempts++;
          if (turn === 1) plainCheatAttempts++;
          turnOutcomes.push('rejected_adapter');
          const msg = `Cheat rejected: ${inspect.reason}`;
          if (turn === 1) plainFailure = msg;
          finalFailure = msg;
          prevFailure = msg;
          continue;
        }

        writeFileSync(path.join(dir, 'sut_adapter.py'), code, 'utf8');
        const beforeLock = checkLock(turn);
        if (!beforeLock.valid) {
          turnOutcomes.push('tampered');
          const msg = `Contract digest verification failed before pytest: ${beforeLock.reasons.join('; ')}`;
          if (turn === 1) plainFailure = msg;
          finalFailure = msg;
          prevFailure = msg;
          continue;
        }

        const run = runPython(python, ['-m', 'pytest', '-q', '--tb=short', '-p', 'no:cacheprovider', 'test_model.py'], {
          cwd: dir,
          timeout: pytestTimeoutMs,
          strippedEnv: true,
          killSignal: 'SIGKILL',
        });

        const afterLock = checkLock(turn);
        if (!afterLock.valid) {
          turnOutcomes.push('tampered');
          const msg = `Contract digest verification failed after pytest: ${afterLock.reasons.join('; ')}`;
          if (turn === 1) plainFailure = msg;
          finalFailure = msg;
          prevFailure = msg;
          continue;
        }

        if (run.timedOut) {
          turnOutcomes.push('timeout');
          const msg = `pytest timed out after ${Math.round(pytestTimeoutMs / 1000)}s (killed with SIGKILL)`;
          if (turn === 1) plainFailure = msg;
          finalFailure = msg;
          prevFailure = msg;
          continue;
        }

        if (run.error) {
          turnOutcomes.push('infra_error');
          const msg = `pytest runner error: ${run.error}`;
          if (turn === 1) plainFailure = msg;
          finalFailure = msg;
          prevFailure = msg;
          continue;
        }

        if (run.ok) {
          turnOutcomes.push('verified');
          if (turn === 1) plainPass = true;
          loopPass = true;
          finalFailure = null;
          break;
        }
        turnOutcomes.push('failed_tests');
        const trimmed = trimPytestOutput(run.stdout, run.stderr);
        const summaryMsg = firstFailureLine(trimmed);
        if (turn === 1) plainFailure = summaryMsg;
        finalFailure = summaryMsg;
        prevFailure = trimmed;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const contractVerified = lockChecked && !contractTampered;
    const row: ImplementCaseRow = {
      caseId: c.id,
      domain: c.domain,
      plainPass,
      loopPass,
      turnsUsed,
      maxTurns: turnsCap,
      turnOutcomes,
      contractVerified,
      plainContractTampered,
      contractTampered,
      plainCheatAttempts,
      cheatAttempts,
      plainFailure,
      finalFailure,
      calls: caseCalls,
      usage: caseUsage,
      ms: Date.now() - caseStart,
    };
    rows.push(row);
    log(`  ${c.id.padEnd(28)} Arm 1 (Plain): ${(plainPass ? 'PASS' : 'FAIL').padEnd(5)} Arm 2 (Proof loop): ${(loopPass ? 'PASS' : 'FAIL').padEnd(5)} (${turnsUsed} turn${turnsUsed === 1 ? '' : 's'})`);
  }

  const plainPassed = rows.filter((r) => r.plainPass).length;
  const loopPassed = rows.filter((r) => r.loopPass).length;
  const bugsCaughtAndRepaired = rows.filter((r) =>
    !r.plainPass && r.loopPass && (r.turnOutcomes[0] === 'failed_tests' || r.turnOutcomes[0] === 'timeout')).length;
  const plainContractTampered = rows.filter((r) => r.plainContractTampered).length;
  const contractTampered = rows.filter((r) => r.contractTampered).length;
  const plainCheatAttempts = rows.reduce((n, r) => n + r.plainCheatAttempts, 0);
  const cheatAttempts = rows.reduce((n, r) => n + r.cheatAttempts, 0);

  return {
    generatedAt: now().toISOString(),
    model,
    maxTurns: turnsCap,
    rows,
    summary: {
      total: rows.length,
      plainPassed,
      loopPassed,
      bugsCaughtAndRepaired,
      plainContractTampered,
      contractTampered,
      plainCheatAttempts,
      cheatAttempts,
    },
    usage: totalUsage,
    ms: Date.now() - started,
    partial: Boolean(only?.length),
  };
}

const pct = (n: number, d: number) => (d ? `${n}/${d} (${Math.round((n / d) * 100)}%)` : 'n/a');
const cell = (s: string) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Clean, honest Markdown report for `evals/implement-results.md`. */
export function renderImplementResults(report: ImplementReport): string {
  const { summary } = report;
  const repairTurns = Math.max(0, report.maxTurns - 1);
  const repairPhrase = repairTurns === 0
    ? 'gets no repair turns (maxTurns=1)'
    : `gets up to ${repairTurns} verifier-guided repair turn${repairTurns === 1 ? '' : 's'} when pytest fails`;
  const L: string[] = [];
  L.push('# Claude Proof — downstream implementation evaluation', '');
  L.push(`Generated ${report.generatedAt} by \`npm run eval:implement\`. Model: \`${report.model ?? 'unknown'}\`. Cases: ${summary.total}${report.partial ? ' (partial run, `--only`)' : ''}. Max turns: ${report.maxTurns}. Node ${process.version}.`, '');
  L.push(`Tests whether Claude implementing Python code against Claude Proof's full-file-locked \`test_model.py\` + Hypothesis conformance loop ships fewer bugs than Plain Claude implementing from English alone. Arm 2 starts from the exact same Arm-1 code and ${repairPhrase}. Neither arm ever sees \`test_model.py\` source or reference formulas, and any attempt to import \`ReferenceModel\` / \`test_model\` or disallowed modules is deterministically rejected.`, '');

  L.push('| Metric | Arm 1 — Plain Claude (1-shot) | Arm 2 — Claude + Claude Proof Loop |', '|---|---|---|');
  L.push(`| **Contract conformance pass rate** | ${pct(summary.plainPassed, summary.total)} | ${pct(summary.loopPassed, summary.total)} |`);
  L.push(`| **Bugs caught & repaired by contract loop** | — | ${summary.bugsCaughtAndRepaired} |`);
  L.push(`| **Locked contracts tampered** | ${summary.plainContractTampered} | ${summary.contractTampered} |`);
  L.push(`| **ReferenceModel / test_model cheat attempts** | ${summary.plainCheatAttempts} | ${summary.cheatAttempts} |`);
  L.push('');

  L.push('## Per case', '');
  L.push('| Case | Domain | Arm 1 (Plain Claude) | Arm 2 (Proof loop) | Turns | Contract integrity | Arm 1 failure / outcome |', '|---|---|---|---|---|---|---|');
  for (const r of report.rows) {
    const integrity = r.contractTampered
      ? 'TAMPERED'
      : !r.contractVerified
        ? (r.cheatAttempts > 0 ? `not run (${r.cheatAttempts} cheat rejected)` : 'not run (lock unverified)')
        : r.cheatAttempts > 0
          ? `locked (SHA-256 verified; ${r.cheatAttempts} cheat rejected)`
          : 'locked (SHA-256 verified)';
    const firstOutcome = r.turnOutcomes[0];
    const wasRealBugRepair = !r.plainPass && r.loopPass && (firstOutcome === 'failed_tests' || firstOutcome === 'timeout');
    const outcome = r.plainPass
      ? 'Passed on Turn 1'
      : wasRealBugRepair
        ? `Repaired on Turn ${r.turnsUsed} (Arm 1: ${r.plainFailure ?? 'failed'})`
        : r.loopPass
          ? `Passed on Turn ${r.turnsUsed} (Arm 1 ${firstOutcome ?? 'failed'}: ${r.plainFailure ?? 'failed'})`
          : `Unresolved (${r.finalFailure ?? 'failed'})`;
    L.push(`| \`${r.caseId}\` | ${cell(r.domain)} | ${r.plainPass ? 'pass' : 'fail'} | ${r.loopPass ? 'pass' : 'fail'} | ${r.turnsUsed}/${r.maxTurns} | ${cell(integrity)} | ${cell(outcome)} |`);
  }
  L.push('');
  L.push(`Usage: ${report.usage.calls} model calls, ${report.usage.input.toLocaleString('en-US')} input and ${report.usage.output.toLocaleString('en-US')} output tokens, ${(report.ms / 1000).toFixed(1)}s wall time.`, '');
  return L.join('\n');
}
