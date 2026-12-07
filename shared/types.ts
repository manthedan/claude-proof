// Domain contracts for validated models. Wire input can still be malformed after normalization.
export type Value = number | boolean | string;
export type Reading = 'yes' | 'no' | 'unknown';
interface NamedField { name: string; label: string; unit?: string; clauseId?: string }
export type VarDef = NamedField & (
  | { type: 'int'; init: number | string; min: number; max: number }
  | { type: 'bool'; init: boolean | string }
  | { type: 'enum'; init: string; values: string[] }
);
export type ParamDef = NamedField & { id: string; clauseId: string } & (
  | { type: 'int'; value: number; min: number; max: number; step: number }
  | { type: 'bool'; value: boolean }
);
export interface AssumptionDef {
  id: string; clauseId: string; label: string; question: string;
  yesLabel: string; noLabel: string; defaultState: Reading; lean: boolean;
}
export interface ActionDef {
  id: string; name: string; label: string; clauseId: string; description: string;
  guardExpr: string; effects: { var: string; expr: string }[];
}
export interface InvariantDef {
  id: string; name: string; clauseId: string; english: string; expr: string;
  kind: 'state' | 'step' | 'terminal'; custom?: boolean;
}
export interface DiagramDef {
  entities: { id: string; label: string; role: string; vars: string[]; row?: number; col?: number }[];
  edges: { actionId: string; from: string; to: string; label: string; kind: 'flow' | 'retry' }[];
}
export type Edit =
  | { kind: 'param'; name: string; value: number | boolean }
  | { kind: 'assumption'; id: string; value: Reading }
  | { kind: 'guard'; actionId: string; guardExpr: string; english?: string }
  | { kind: 'effect'; actionId: string; var: string; expr: string; english?: string };
export interface IR {
  id: string; title: string; domain: string; summary: string; depth: number;
  group?: string; tagline?: string; diagram: DiagramDef | null;
  sourceClauses: { id: string; text: string }[];
  unsupportedClauses: { clauseId: string; text: string; reason: string }[];
  vars: VarDef[]; params: ParamDef[]; assumptions: AssumptionDef[];
  actions: ActionDef[]; invariants: InvariantDef[];
  suggestedFixes?: { id: string; label: string; english: string; edits: Edit[]; allowDeadActions?: boolean }[];
}

export interface SearchBudget { maxStates?: number; maxTotalStates?: number; probeBudget?: number }
export interface VerifyOptions extends SearchBudget {
  assumptions?: Record<string, Reading>; params?: Record<string, number | boolean>;
  depth?: number; track?: boolean; skipValidation?: boolean;
}
export interface GateOptions extends SearchBudget { sourceText?: string | null }
export type Verdict = 'proven' | 'broken' | 'ambiguous' | 'bounded' | 'incomplete' | 'error';
export interface BranchResult {
  assign: Record<string, boolean>;
  traces: Record<string, Trace | null>;
  errorTraces: Record<string, (Trace & { message: string }) | null>;
  states: number; transitions: number; terminals: number; deepest: number;
  complete: boolean; exhaustive: boolean; truncated: boolean; rangeClipped: boolean; sound: boolean;
  enabled: number[];
  evalCounts: Record<string, number>;
  clipped: { actionId: string; varName: string; count: number; example: Value }[];
  evalErrors: { message: string; count: number }[];
  probeStats: Map<string, { evals: number; hits: { t: number; f: number }[] }> | null;
}
export interface CheckedModel {
  ok: true; verdict: Verdict; counts: Record<Verdict, number>;
  config: { assume: Record<string, Reading>; params: Record<string, boolean | number> };
  depth: number; branches: BranchResult[]; invariants: InvariantVerdict[];
  branchOn: string[]; droppedAssumptions: string[]; unreferencedAssumptions: string[];
  statesExplored: number; maxBranchStates: number; transitions: number; ms: number;
  complete: boolean; exhaustive: boolean; incomplete: boolean; truncated: boolean;
  assumptionsTruncated: boolean; depthTruncated: boolean; rangeClipped: boolean; hasEvalErrors: boolean;
  actionStats: { id: string; enabled: number }[];
  warnings: { code: string; message: string }[];
}
export interface InvalidModel {
  ok: false; errors: Diagnostic[]; branches: []; invariants: []; warnings: []; statesExplored: 0; ms: 0;
}
export type CheckResult = CheckedModel | InvalidModel;
export interface Diagnostic { path: string; code: string; message: string }
export interface ValidationResult { ok: boolean; errors: Diagnostic[]; warnings: Diagnostic[] }
export interface GateResult {
  ok: boolean; clean: boolean; diagnostics: (Diagnostic & { blocking: boolean })[];
  validation: ValidationResult;
  vacuity: ReturnType<typeof import('./solver.ts').checkVacuity> | null;
  result: CheckedModel | null;
}
export interface InvariantVerdict extends Omit<InvariantDef, 'custom'> {
  status: Verdict; branches: number; brokenIn: number; errorIn: number; evaluatedIn: number; vacuous: boolean;
  hinges: { id: string; breaksIf: 'yes' | 'no' | 'either'; pairs: number }[];
  counterexample: Trace | null; violation: Trace | null;
  error: { message: string; trace: Trace | null; tainted?: boolean } | null;
}
export interface Trace {
  invariantId: string; kind: InvariantDef['kind']; assign: Record<string, boolean>; violatedAt: number;
  steps: { index: number; actionId: string | null; actionLabel: string | null; state: Record<string, Value>; changed: string[] }[];
}
interface AuditCandidate { candidateId: string | null; kind: string; actionId: string | null }
export interface FaithfulnessAudit {
  ran: boolean; candidates: number; guardCandidates: number; foldCandidates: number;
  converted: (AuditCandidate & { droppedConjunct: string | null; assumptionId: string; clauseId: string; question: string })[];
  rejected: { candidateId: string; assumptionId: string; reason: string }[];
  statedDefaults: (AuditCandidate & { guard: string | null; explanation: string })[];
  unverifiedQuotes: (AuditCandidate & { guard: string | null; quote: string; reason: string })[];
  unresolved: (AuditCandidate & { guard: string | null; reason: string; invariantId?: string; detail?: string; quote?: string })[];
  unresolvedCount: number; truncated: boolean; ms?: number | null; skipped?: string;
}
export interface RoundTripDiscrepancy {
  ref: string;
  kind: 'wrong_rule' | 'missing_condition' | 'hardcoded_ambiguity' | 'wrong_invariant' | 'invented_rule';
  detail: string;
  clauseId: string;
}
export interface RoundTripCheck {
  ran: boolean;
  discrepanciesFound: number;
  repaired: boolean;
  unresolved: RoundTripDiscrepancy[];
  error?: string;
}
export interface Provenance {
  kind: 'live_generated' | 'reference_fixture';
  model?: string; prompt?: string; generatedAt?: string; passes?: number;
  usage?: { input: number; output: number };
  faithfulnessAudit?: FaithfulnessAudit;
  roundTripCheck?: RoundTripCheck;
  specTeeth?: { checked: number; truncated: boolean; withTeeth: string[]; survivedMutations: string[]; inconclusive: string[]; ms: number };
}
export interface SpecRecord {
  id: string; title: string; domain: string; order?: number; ir: IR; provenance: Provenance;
}

export interface MachineResult<State, Effect = never> { state: State; changed: boolean; effects: Effect[] }
type Handler<State, Event, Effect> = (state: State, event: Event) =>
  State | { state: State; changed?: boolean; effects?: Effect[] } | null | undefined;
export interface MachineDef<State, Event extends { type: string }, Context = void, Effect = never> {
  id: string; stateKey?: keyof State & string; states: readonly string[]; events: readonly Event['type'][];
  initial: (context: Context) => State;
  transitions?: Record<string, EventHandlers<State, Event, Effect>>;
  onAny?: EventHandlers<State, Event, Effect>;
}

export type EventHandlers<State, Event extends { type: string }, Effect> = {
  [K in Event['type']]?: Handler<State, Event & { type: K }, Effect>
};
