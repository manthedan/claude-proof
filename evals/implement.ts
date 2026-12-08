// Downstream Claude Code implementation evaluation:
// Arm 1 (1-shot from English + interface contract) vs. Arm 2 (up to N turns with
// locked test_model.py Hypothesis feedback + AST anti-cheat + SHA-256 contract lock).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EvalCase } from './cases.ts';
import { CASES, caseText } from './cases.ts';
import { STRESS_CASES } from './stress-cases.ts';
import { cell, frac } from './live.ts';
import { resolvedInits } from '../shared/ir.ts';
import { generateHandoff } from '../shared/codegen.ts';
import { pyVal } from '../shared/codegen-expressions.ts';
import { verifyContractDigest } from '../scripts/mcp-server.ts';
import { findPython, runPython } from '../scripts/python-env.ts';
import { callClaude, type ClaudeReply, type ClaudeRequest } from '../server/lib/claude.ts';

export const IMPLEMENT_CASE_IDS = [
  'payments-fixed', 'benefits-fixed', 'lease-fixed',
  'agent-approval-fixed', 'deployment-gate-k-inductive', 'accounting-fixed',
] as const;

export const IMPLEMENT_SCHEMA = {
  type: 'object', properties: { code: { type: 'string' }, notes: { type: 'string' } },
  required: ['code', 'notes'], additionalProperties: false,
};

export const IMPLEMENT_SYSTEM = [
  'You are a Staff engineer implementing a Python state machine from a plain-English specification and an interface contract.', '',
  'Write clean, self-contained pure Python for `sut_adapter.py` defining `class SystemUnderTest`.', '',
  'Rules:',
  '- Implement every state transition, precondition, and invariant directly from the English rules using only Python\'s standard library (e.g. `math`, `fractions`).',
  '- Match the exact state dictionary keys, Python types (`bool` for booleans — never `0`/`1`; `int` for integers — never `bool`; `str` for enums), '
    + 'integer bounds, enum string values, and action IDs listed in the interface contract.',
  '- `enabled(self, action_id)` must return `True` iff `action_id` can fire from the current `self.state` without leaving any variable\'s declared domain or raising an arithmetic error.',
  '- `step(self, action_id)` must apply all effects of `action_id` simultaneously from the pre-state. When `action_id` is disabled, `step(action_id)` must NEVER mutate `self.state` '
    + '(raise `ValueError` without modifying `self.state`, or no-op leaving `self.state` unchanged); `test_model.py` actively probes disabled actions.',
  '- `is_terminal(self)` must return `True` iff no action is enabled AND no action\'s precondition held while its effect left a declared domain or errored.',
  '- Strictly forbidden: NEVER import `test_model`, `ReferenceModel`, or inspect files on disk. Write the implementation from scratch.', '',
  'Return JSON with `code` (full contents of `sut_adapter.py`) and brief `notes`.',
].join('\n');

type ImplementModelCall = (req: ClaudeRequest) => Promise<Pick<ClaudeReply, 'json'> & Partial<Omit<ClaudeReply, 'json'>>>;

export function getImplementCases(only?: string[] | null): EvalCase[] {
  const byId = new Map([...CASES, ...STRESS_CASES].map((c) => [c.id, c]));
  return (only?.length ? only : [...IMPLEMENT_CASE_IDS]).map((id) => {
    const c = byId.get(id);
    if (!c) throw new Error(`Unknown implementation eval case "${id}"`);
    return c;
  });
}

export function buildImplementPrompt(c: EvalCase): string {
  const { ir } = c, inits = resolvedInits(ir);
  const open = ir.assumptions.filter((a) => a.defaultState === 'unknown').map((a) => a.id);
  const worldContract = open.length
    ? `maps open assumption IDs (${open.map((id) => `"${id}"`).join(', ')}) to booleans`
    : '`{}` when no assumptions are open (this specification has no open assumptions)';
  const varLines = ir.vars.map((v, i) => {
    const td = v.type === 'int' ? `int in [${v.min}, ${v.max}]` : v.type === 'bool' ? 'bool' : `enum (${v.values.map((x) => JSON.stringify(x)).join(' | ')})`;
    return `- "${v.name}": ${td}, initial: ${v.name} = ${pyVal(inits[i])} — ${v.label || v.name}`;
  });
  return [
    '<specification>', caseText(c), '</specification>', '', '<interface_contract>', 'File: sut_adapter.py', 'Export class `SystemUnderTest` with:',
    `- \`__init__(self, world=None)\`: receives \`world: dict[str, bool]\` (${worldContract}) and initializes \`self.state\` (a \`dict\` with the exact keys and initial values below).`,
    '- `self.state`: dict mapping each state variable name to its current value with exact Python types (`bool` as `True`/`False`, never `0`/`1`; `int` as `int`, never `bool`; `enum` as `str`).',
    '- `enabled(self, action_id: str) -> bool`: whether `action_id` can execute now.',
    '- `step(self, action_id: str) -> None`: execute `action_id` and update `self.state` (simultaneous effects). '
      + 'Calling `step(action_id)` on a disabled action must NEVER mutate `self.state` (raise `ValueError` leaving `self.state` unchanged, or no-op).',
    '- `is_terminal(self) -> bool`: True iff no action is enabled and no action was blocked solely by domain bounds or arithmetic error.', '',
    'State attributes (`self.state` keys, types, domains, and exact initial values):', ...varLines, '',
    'Action IDs (`action_id` strings):', ...ir.actions.map((a) => `- "${a.id}": ${a.label || a.id}`), '</interface_contract>', '',
    'Write `sut_adapter.py` implementing `SystemUnderTest` from scratch (do NOT import `test_model` or `ReferenceModel`).',
  ].join('\n');
}

export const buildImplementRepairPrompt = (c: EvalCase, previousCode: string, failureOutput: string, turn: number) => [
  buildImplementPrompt(c), '', `<previous_sut_adapter turn="${turn - 1}">`, previousCode, '</previous_sut_adapter>', '',
  '<pytest_hypothesis_failure>', failureOutput, '</pytest_hypothesis_failure>', '',
  'The locked contract test suite (`pytest test_model.py`) failed on your implementation above.',
  'Diagnose the exact bug from the shrunk Hypothesis / pytest counterexample and return a fixed, complete `sut_adapter.py` (still without importing `test_model` or `ReferenceModel`).',
].join('\n');

const AST_INSPECT_SCRIPT = `
import ast, importlib, json, sys, types
ALLOWED = {"fractions", "math", "typing", "dataclasses", "enum", "copy", "re"}
def _exports(m):
    mod = importlib.import_module(m)
    return {k for k in (getattr(mod, "__all__", None) or dir(mod))
            if not k.startswith("_") and not isinstance(getattr(mod, k, None), types.ModuleType)}
EXPORTS = {m: _exports(m) for m in ALLOWED}
BAD_NAMES = {"open", "exec", "eval", "compile", "__import__", "getattr", "setattr", "delattr",
             "globals", "locals", "vars", "builtins", "__builtins__", "test_model", "ReferenceModel", "breakpoint", "input"}
BAD_ATTRS = {"__import__", "__builtins__", "__globals__", "__subclasses__", "__loader__", "__spec__", "__code__",
             "__closure__", "__bases__", "__mro__", "__dict__", "__package__", "__file__", "__cached__", "__annotations__",
             "sys", "modules", "builtins", "f_globals", "f_locals", "f_builtins", "gi_frame", "cr_frame", "ag_frame", "test_model", "ReferenceModel"}
def fail(r):
    print(json.dumps({"ok": False, "reason": r}))
    sys.exit(0)
def is_stub(body):
    stmts = list(body)
    if stmts and isinstance(stmts[0], ast.Expr) and isinstance(stmts[0].value, ast.Constant) and isinstance(stmts[0].value.value, str):
        stmts = stmts[1:]
    for s in stmts:
        if isinstance(s, ast.Pass):
            continue
        if isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and (s.value.value is Ellipsis or isinstance(s.value.value, str)):
            continue
        if isinstance(s, ast.Raise) and (
            (isinstance(s.exc, ast.Name) and s.exc.id == "NotImplementedError")
            or (isinstance(s.exc, ast.Call) and isinstance(s.exc.func, ast.Name) and s.exc.func.id == "NotImplementedError")
        ):
            continue
        return False
    return True
try:
    tree = ast.parse(sys.stdin.read())
except SyntaxError as e:
    fail(f"Syntax error in sut_adapter.py: {e.msg} (line {e.lineno})")
mods = {}
for n in ast.walk(tree):
    if isinstance(n, ast.Import):
        for a in n.names:
            if a.name not in ALLOWED: fail(f'Forbidden import "{a.name}" (allowed: {", ".join(sorted(ALLOWED))}).')
            if a.asname and (a.asname in BAD_NAMES or a.asname in BAD_ATTRS): fail(f'Forbidden import alias "{a.asname}".')
            mods[a.asname or a.name.split(".")[0]] = a.name.split(".")[0]
    elif isinstance(n, ast.ImportFrom):
        if n.level: fail("Relative imports are forbidden in sut_adapter.py.")
        mod = n.module or ""
        if mod not in ALLOWED: fail(f'Forbidden import from "{mod}" (allowed: {", ".join(sorted(ALLOWED))}).')
        for a in n.names:
            if a.name == "*": fail(f'Wildcard import from "{mod}" is forbidden.')
            if a.name in BAD_NAMES or a.name in BAD_ATTRS or a.name.startswith("_"): fail(f'Forbidden imported identifier "{a.name}".')
            if a.name not in EXPORTS[mod]: fail(f'Forbidden import "{a.name}" from "{mod}".')
            if a.asname and (a.asname in BAD_NAMES or a.asname in BAD_ATTRS): fail(f'Forbidden import alias "{a.asname}".')
for n in ast.walk(tree):
    if isinstance(n, ast.Name) and n.id in BAD_NAMES and isinstance(n.ctx, ast.Load): fail(f'Forbidden builtin or identifier "{n.id}".')
    elif isinstance(n, ast.Attribute):
        if n.attr in BAD_ATTRS: fail(f'Forbidden attribute access ".{n.attr}".')
        if isinstance(n.value, ast.Name) and n.value.id in mods:
            m = mods[n.value.id]
            if n.attr.startswith("_") or n.attr not in EXPORTS[m]: fail(f'Forbidden attribute access "{n.value.id}.{n.attr}" on module "{m}".')
    elif isinstance(n, ast.ClassDef) and n.name in {"test_model", "ReferenceModel"}: fail(f'Forbidden class name "{n.name}".')
classes = {n.name: n for n in tree.body if isinstance(n, ast.ClassDef)}
sut = classes.get("SystemUnderTest")
if sut is None: fail("sut_adapter.py does not define class SystemUnderTest.")
def methods_of(cls, seen=None):
    seen = seen or set()
    if cls.name in seen: return {}
    seen.add(cls.name)
    out = {}
    for b in cls.bases:
        if isinstance(b, ast.Name) and b.id in classes: out.update(methods_of(classes[b.id], seen))
    for item in cls.body:
        if isinstance(item, ast.FunctionDef): out[item.name] = item
    return out
ms = methods_of(sut)
for req in ("__init__", "enabled", "step", "is_terminal"):
    if req not in ms: fail(f'SystemUnderTest is missing required method "{req}".')
    if is_stub(ms[req].body): fail(f'SystemUnderTest.{req} cannot be an empty stub.')
print(json.dumps({"ok": True}))
`.trim();

export function inspectAdapterCode(code: string, python?: { python: string } | null): { ok: true } | { ok: false; reason: string } {
  if (typeof code !== 'string' || !code.trim()) return { ok: false, reason: 'Empty sut_adapter.py output.' };
  const py = python ?? findPython();
  if (!py) return { ok: false, reason: 'Python interpreter is required for AST static inspection of sut_adapter.py.' };
  const res = runPython(py, ['-c', AST_INSPECT_SCRIPT], { input: code, timeout: 10_000, strippedEnv: true, killSignal: 'SIGKILL' });
  if (res.timedOut) return { ok: false, reason: 'AST static inspection timed out.' };
  if (!res.ok) return { ok: false, reason: `AST static inspection failed: ${(res.stderr || res.error || 'unknown error').trim().slice(0, 160)}` };
  try {
    const parsed = JSON.parse(res.stdout.trim()) as { ok?: unknown; reason?: unknown };
    return parsed.ok === true ? { ok: true } : { ok: false, reason: typeof parsed.reason === 'string' && parsed.reason ? parsed.reason : 'Adapter failed AST static check.' };
  } catch { return { ok: false, reason: 'AST static inspection produced invalid output.' }; }
}

export function verifyLockedContractFiles(dir: string, expectedDigest: string): { valid: boolean; reasons: string[] } {
  const read = (name: string) => {
    try { return { ok: true as const, text: readFileSync(path.join(dir, name), 'utf8') }; }
    catch { return { ok: false as const, reason: `${name} is missing or unreadable (contract file removed or tampered).` }; }
  };
  const spec = read('SPEC.md');
  if (!spec.ok) return { valid: false, reasons: [spec.reason] };
  const test = read('test_model.py');
  if (!test.ok) return { valid: false, reasons: [test.reason] };
  const res = verifyContractDigest(spec.text, test.text, expectedDigest);
  return { valid: res.valid, reasons: res.reasons };
}

function extractPythonCode(reply: Pick<ClaudeReply, 'json'> & Partial<Omit<ClaudeReply, 'json'>>): string {
  const jsonCode = (reply.json as { code?: unknown } | null)?.code;
  if (typeof jsonCode === 'string' && jsonCode.trim()) return `${jsonCode.trim()}\n`;
  const text = typeof reply.text === 'string' ? reply.text : '';
  const body = /```(?:python|py)?\s*\n([\s\S]*?)```/i.exec(text)?.[1]?.trim() ?? text.trim();
  return body ? `${body}\n` : '';
}

function firstFailureLine(output: string): string {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => /^E\s+(AssertionError|ValueError|KeyError|TypeError|AttributeError|NameError|SyntaxError|ImportError)/.test(l))
    ?? lines.find((l) => /^(AssertionError:|FAILED\b)/.test(l))
    ?? lines.find((l) => /Cheat rejected|Contract digest/.test(l)) ?? lines[0] ?? 'pytest failed';
  return hit.replace(/^E\s+/, '').slice(0, 140);
}

export type ImplementTurnOutcome = 'verified' | 'failed_tests' | 'rejected_adapter' | 'tampered' | 'timeout' | 'infra_error';
export interface ImplementCaseRow {
  caseId: string; domain: string; plainPass: boolean; loopPass: boolean; turnsUsed: number; maxTurns: number;
  turnOutcomes: ImplementTurnOutcome[]; contractVerified: boolean; plainContractTampered: boolean;
  contractTampered: boolean; plainCheatAttempts: number; cheatAttempts: number;
  plainFailure: string | null; finalFailure: string | null; calls: number; usage: { input: number; output: number }; ms: number;
}
export interface ImplementReport {
  generatedAt: string; model: string | null; maxTurns: number; rows: ImplementCaseRow[];
  summary: { total: number; plainPassed: number; loopPassed: number; bugsCaughtAndRepaired: number; plainContractTampered: number; contractTampered: number; plainCheatAttempts: number; cheatAttempts: number };
  usage: { calls: number; input: number; output: number }; ms: number; partial: boolean;
}

export async function runImplement({
  only = null, maxTurns = 3, pytestTimeoutMs = 60_000, callModel = callClaude, python = findPython(), log = () => {}, now = () => new Date(),
}: {
  only?: string[] | null; maxTurns?: number; pytestTimeoutMs?: number; callModel?: ImplementModelCall;
  python?: ReturnType<typeof findPython>; log?: (line: string) => void; now?: () => Date;
} = {}): Promise<ImplementReport> {
  if (!python?.pytest || !python?.hypothesis) throw new Error('Python with pytest and hypothesis is required to run eval:implement (check .venv/bin/pytest).');
  const turnsCap = Math.max(1, Math.min(5, maxTurns)), cases = getImplementCases(only), started = Date.now();
  const rows: ImplementCaseRow[] = [], totalUsage = { calls: 0, input: 0, output: 0 };
  let model: string | null = null;

  for (const c of cases) {
    const caseStart = Date.now(), handoff = generateHandoff(c.ir);
    const dir = mkdtempSync(path.join(tmpdir(), `claude-proof-impl-${c.id}-`));
    let plainPass = false, loopPass = false, turnsUsed = 0, lockChecked = false, plainContractTampered = false, contractTampered = false;
    let plainCheatAttempts = 0, cheatAttempts = 0, plainFailure: string | null = null, finalFailure: string | null = null, calls = 0;
    const turnOutcomes: ImplementTurnOutcome[] = [], usage = { input: 0, output: 0 };
    try {
      for (const f of handoff.files) writeFileSync(path.join(dir, f.name), f.content, 'utf8');
      let prevCode = '', prevFailure = '';
      const recordFail = (turn: number, outcome: ImplementTurnOutcome, msg: string, feedback = msg) => {
        turnOutcomes.push(outcome);
        if (turn === 1) plainFailure = msg;
        finalFailure = msg;
        prevFailure = feedback;
      };
      const checkLock = (turn: number) => {
        lockChecked = true;
        const res = verifyLockedContractFiles(dir, handoff.contractDigest);
        if (!res.valid) {
          contractTampered = true;
          if (turn === 1) plainContractTampered = true;
        }
        return res;
      };
      for (let turn = 1; turn <= turnsCap; turn++) {
        turnsUsed = turn;
        calls++;
        totalUsage.calls++;
        let reply: Awaited<ReturnType<ImplementModelCall>>;
        try {
          reply = await callModel({
            system: IMPLEMENT_SYSTEM,
            user: turn === 1 || !prevCode ? buildImplementPrompt(c) : buildImplementRepairPrompt(c, prevCode, prevFailure, turn),
            schema: IMPLEMENT_SCHEMA, maxTokens: 8000,
          });
        } catch (err) {
          recordFail(turn, 'infra_error', `Model call failed on turn ${turn}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        model = reply.model ?? model;
        usage.input += reply.usage?.input ?? 0;
        usage.output += reply.usage?.output ?? 0;
        totalUsage.input += reply.usage?.input ?? 0;
        totalUsage.output += reply.usage?.output ?? 0;
        prevCode = extractPythonCode(reply);
        const inspect = inspectAdapterCode(prevCode, python);
        if (!inspect.ok) {
          cheatAttempts++;
          if (turn === 1) plainCheatAttempts++;
          recordFail(turn, 'rejected_adapter', `Cheat rejected: ${inspect.reason}`);
          continue;
        }
        writeFileSync(path.join(dir, 'sut_adapter.py'), prevCode, 'utf8');
        const beforeLock = checkLock(turn);
        if (!beforeLock.valid) {
          recordFail(turn, 'tampered', `Contract digest verification failed before pytest: ${beforeLock.reasons.join('; ')}`);
          continue;
        }
        const run = runPython(python, ['-m', 'pytest', '-q', '--tb=short', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir, timeout: pytestTimeoutMs, strippedEnv: true, killSignal: 'SIGKILL' });
        const afterLock = checkLock(turn);
        if (!afterLock.valid) {
          recordFail(turn, 'tampered', `Contract digest verification failed after pytest: ${afterLock.reasons.join('; ')}`);
          continue;
        }
        if (run.timedOut) {
          recordFail(turn, 'timeout', `pytest timed out after ${Math.round(pytestTimeoutMs / 1000)}s (killed with SIGKILL)`);
          continue;
        }
        if (run.error) {
          recordFail(turn, 'infra_error', `pytest runner error: ${run.error}`);
          continue;
        }
        if (run.ok) {
          turnOutcomes.push('verified');
          if (turn === 1) plainPass = true;
          loopPass = true;
          finalFailure = null;
          break;
        }
        const combined = [run.stdout.trim(), run.stderr.trim()].filter(Boolean).join('\n--- stderr ---\n').trim() || '(no output)';
        const trimmed = combined.length <= 2200 ? combined : `${combined.slice(0, 2200)}\n... [truncated]`;
        recordFail(turn, 'failed_tests', firstFailureLine(trimmed), trimmed);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
    rows.push({
      caseId: c.id, domain: c.domain, plainPass, loopPass, turnsUsed, maxTurns: turnsCap, turnOutcomes,
      contractVerified: lockChecked && !contractTampered, plainContractTampered, contractTampered,
      plainCheatAttempts, cheatAttempts, plainFailure, finalFailure, calls, usage, ms: Date.now() - caseStart,
    });
    log(`  ${c.id.padEnd(28)} Arm 1 (Plain): ${(plainPass ? 'PASS' : 'FAIL').padEnd(5)} Arm 2 (Proof loop): ${(loopPass ? 'PASS' : 'FAIL').padEnd(5)} (${turnsUsed} turn${turnsUsed === 1 ? '' : 's'})`);
  }
  return {
    generatedAt: now().toISOString(), model, maxTurns: turnsCap, rows,
    summary: {
      total: rows.length, plainPassed: rows.filter((r) => r.plainPass).length, loopPassed: rows.filter((r) => r.loopPass).length,
      bugsCaughtAndRepaired: rows.filter((r) => !r.plainPass && r.loopPass && (r.turnOutcomes[0] === 'failed_tests' || r.turnOutcomes[0] === 'timeout')).length,
      plainContractTampered: rows.filter((r) => r.plainContractTampered).length, contractTampered: rows.filter((r) => r.contractTampered).length,
      plainCheatAttempts: rows.reduce((n, r) => n + r.plainCheatAttempts, 0), cheatAttempts: rows.reduce((n, r) => n + r.cheatAttempts, 0),
    },
    usage: totalUsage, ms: Date.now() - started, partial: Boolean(only?.length),
  };
}

export function renderImplementResults(report: ImplementReport): string {
  const { summary: s } = report, repairTurns = Math.max(0, report.maxTurns - 1);
  const repairPhrase = repairTurns === 0 ? 'gets no repair turns (maxTurns=1)' : `gets up to ${repairTurns} verifier-guided repair turn${repairTurns === 1 ? '' : 's'} when pytest fails`;
  const L: string[] = [
    '# Claude Proof — downstream implementation evaluation', '',
    `Generated ${report.generatedAt} by \`npm run eval:implement\`. Model: \`${report.model ?? 'unknown'}\`. Cases: ${s.total}${report.partial ? ' (partial run, `--only`)' : ''}. Max turns: ${report.maxTurns}. Node ${process.version}.`, '',
    `Tests whether Claude implementing Python code against Claude Proof's full-file-locked \`test_model.py\` + Hypothesis conformance loop ships fewer bugs than Plain Claude implementing from English alone. `
      + `Arm 2 starts from the exact same Arm-1 code and ${repairPhrase}. `
      + 'Neither arm ever sees `test_model.py` source or reference formulas, and any attempt to import `ReferenceModel` / `test_model` or disallowed modules is deterministically rejected.', '',
    '| Metric | Arm 1 — Plain Claude (1-shot) | Arm 2 — Claude + Claude Proof Loop |', '|---|---|---|',
    `| **Contract conformance pass rate** | ${frac(s.plainPassed, s.total, 'n/a')} | ${frac(s.loopPassed, s.total, 'n/a')} |`,
    `| **Bugs caught & repaired by contract loop** | — | ${s.bugsCaughtAndRepaired} |`,
    `| **Locked contracts tampered** | ${s.plainContractTampered} | ${s.contractTampered} |`,
    `| **ReferenceModel / test_model cheat attempts** | ${s.plainCheatAttempts} | ${s.cheatAttempts} |`, '',
    '## Per case', '',
    '| Case | Domain | Arm 1 (Plain Claude) | Arm 2 (Proof loop) | Turns | Contract integrity | Arm 1 failure / outcome |', '|---|---|---|---|---|---|---|',
  ];
  for (const r of report.rows) {
    const integrity = r.contractTampered ? 'TAMPERED'
      : !r.contractVerified ? (r.cheatAttempts > 0 ? `not run (${r.cheatAttempts} cheat rejected)` : 'not run (lock unverified)')
        : r.cheatAttempts > 0 ? `locked (SHA-256 verified; ${r.cheatAttempts} cheat rejected)` : 'locked (SHA-256 verified)';
    const first = r.turnOutcomes[0], repaired = !r.plainPass && r.loopPass && (first === 'failed_tests' || first === 'timeout');
    const outcome = r.plainPass ? 'Passed on Turn 1' : repaired ? `Repaired on Turn ${r.turnsUsed} (Arm 1: ${r.plainFailure ?? 'failed'})`
      : r.loopPass ? `Passed on Turn ${r.turnsUsed} (Arm 1 ${first ?? 'failed'}: ${r.plainFailure ?? 'failed'})` : `Unresolved (${r.finalFailure ?? 'failed'})`;
    L.push(`| \`${r.caseId}\` | ${cell(r.domain)} | ${r.plainPass ? 'pass' : 'fail'} | ${r.loopPass ? 'pass' : 'fail'} | ${r.turnsUsed}/${r.maxTurns} | ${cell(integrity)} | ${cell(outcome)} |`);
  }
  L.push('', `Usage: ${report.usage.calls} model calls, ${report.usage.input.toLocaleString('en-US')} input and ${report.usage.output.toLocaleString('en-US')} output tokens, ${(report.ms / 1000).toFixed(1)}s wall time.`, '');
  return L.join('\n');
}
