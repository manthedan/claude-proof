# FEATURE_MAP.md — Claude Proof UI & State-Machine Vocabulary

Canonical map of every user-facing surface, source module, DOM/ARIA anchor, and explicit state machine. Humans and agents should use these exact names and anchors when discussing, testing, or modifying the workspace.

## 1. Pages, Surfaces & Anchors

The spec is the page. One quiet top bar sits over four pages, of which exactly one is on screen: **Spec** (default), **Diagram**, **Audit**, and **Handoff**. `body[data-page]` names the visible one; the others carry `hidden`.

Visual vocabulary: one surface (`--bg`), hairlines (`--line`), white only for overlays and SVG nodes, three inks, one sans. Monospace is for formal expressions and code only. Cobalt (`--live`) marks a value the reader can change and nothing else. Red (`✕` + 2px left rule) is broken, amber (`?` + 2px left rule) is undecided, a grey `✓` holds, a hollow `✓` + “to N steps” is bounded, and a dashed rule + `—` is not checked. There is no green.

### Top Bar (`public/index.html`, `public/src/view-top.ts`)

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Brand** | `header#top.top button.brand` | `Proof`; returns to the Spec page. |
| **Spec switcher** | `button#specBtn[aria-haspopup="menu"]` (`.spec-t`), `#specMenu[role="menu"] button.menu-item[data-spec]`, `button.menu-x` | Lists every loaded spec (`loadSpec`); a user's own spec has a remove `×`. |
| **New spec…** | `#specMenu > button#newSpec` (always last) | Opens the New spec sheet (`openOverlay('composer')`). |
| **Page tabs** | `nav#tabs[role="tablist"]`, `button.tab#nav-spec`, `#nav-diagram`, `#nav-audit` (`.on`, `aria-selected`) | `setPage(page)`; none is `.on` while the Handoff page is open. |
| **⋯ menu** | `button#moreBtn`, `#moreMenu[role="menu"]`, `#menuCompare`, `#menuAdd`, `#menuEdit`, `#menuUndo`, `#menuReset` | `Compare with plain Claude`, `Add a guarantee`, `Edit rules…`, `Undo last edit` and `Reset edits` (both disabled with nothing to undo). |
| **Hand off** | `button#btnHandoff.btn` (`.solid` and `data-ready="true"` only when every guarantee is proven; `aria-pressed`; `aria-label` reads `Hand off (draft)` otherwise) | Toggles the full-page Handoff. |

Menus close on choice, on a pointer press outside `.menu-wrap`, and on `Esc`.

### Spec page (`#page-spec`; `view-spec.ts` renders `article#doc`, `view-checks.ts` renders `aside#evidence`)

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Title & verdict lead** | `#doc h1`, `p#verdict.lead`, `button.lead-lk[data-jump]`, `ul.problems`, `p#auditNote` | One sentence per kind of trouble; each phrase jumps to and selects the first matching guarantee. `#auditNote` appears only with unresolved audit findings and links to Audit. |
| **How it works** | `ol.clauses > li.clause[data-clause]` (`span.gut`, `p.txt`, `p.loose`), `.clause.at-step` | The source sentences in order. The clause the step on screen runs has its numeral inked. A sentence reached from a Diagram reference is scrolled into view and briefly tinted (`.cited`). |
| **Edit rules** | `h2#h-rules button#editRules.lk`, ⋯ `#menuEdit` | Opens the New spec sheet holding the current sentences, one per line. Cancelling leaves the spec on screen untouched. |
| **Live values** | `span.live.num[role="spinbutton"][data-param]` (`.live-v`, `.steppers > button.step.dec/.inc`), `button.live.sw[role="switch"][data-param]` | Drag sideways, arrow keys, or `−`/`+` (always shown ≤900px); the dotted underline sits under the value only (`.live-v`, `.live.sw`), never under the steppers; switches flip on click. Every change re-checks immediately. `html.scrubbing` only during a drag. |
| **Edits line** | `p#edits.aside-note`, `button#undoEdit`, `button#resetEdits`; ⋯ `#menuUndo`, `#menuReset` | Shown once anything has changed: `N edits · Undo · Reset`. Undo steps back exactly one edit. |
| **The one open question** | `div#question.q[data-assumption]` (`p.q-lead` “These rules don’t say: …”, `.q-rows > button.reading.breaks/.holds[data-value]`, `.reading.on`) | Inline under the clause it hinges on (above Guarantees when unattached). Above 900px, hover/focus previews that reading in the evidence column and click locks it. At ≤900px a tap opens the preview in the evidence sheet with `button#useReading[data-value]` (“Use this reading”); closing the sheet leaves the question open. |
| **Other assumptions** | `details#otherAssumptions.alts`, `ul.assume > li[data-assumption]`, `button.seg-b[data-value="yes/unknown/no"]` | Closed by default: every assumption that is neither the open question nor already shown as a Clarified note, each settable to Yes / Unset / No. |
| **Clarified note** | `p.note[data-note="clarified"]`, `button.lk[data-undo]` | What a locked question collapses into; `Undo` reopens it. |
| **Guarantees** | `ol.guarantees > li.g.bad/.warn/.part/.ok[data-inv][data-status]` (`span.gut.mark`, `div.g-b[role="button"]`, `.g-depth`, `.g-x`), `.g.sel` | Click selects; the first broken, else first ambiguous, guarantee is selected on load. `p.g-add > button#addGuarantee` opens the form in place. |
| **Add a guarantee** | `form#addForm.add`, `#addName`, `#addExpr`, `p.names button`, `p.form-status(.bad)` | Opened from `#addGuarantee` or the ⋯ menu; parses and type-checks through `shared/expr.ts`, then re-checks. |
| **Not checked** | `section#notChecked ul.unchecked li` (`.txt`, `.why`) | Every `unsupportedClauses` entry, with the reason it is outside the model. |
| **Evidence column** | `aside#evidence`, `h2#evTitle`, `p#evStatus[data-status]`, `p#evReading` | Only the selected guarantee: `Broken in N steps`, `Depends on open question`, `Holds across every reachable state`, or `Checked N steps deep`. |
| **Trace story** | `.transport` (`#evPrev`, `#evPlay`, `#evNext`), `ol#story > li.st[data-step]` (`.now`, `.ahead`, `.bad`, `button.st-b`), `div#violation` (`p.fact.off`, `p.fact-say code`) | Numbered steps; `←`/`→`, click, or Play. Ends on the violated value with a 2px red rule and the formal expression. |
| **Propose a fix** | `button#proposeFix`, `#fixState[data-state="searching/ready/none/error/applied"]`, `del`/`ins`, `[data-fix="apply/discard/alt"]`, `p#fixBy`, `details.alts`, `details#fixRejected`, `p#fixMore` | Scrolls into view when it settles. Inline diff in plain words (`unset → yes`, `disabled → enabled`) with `Apply` / `Discard`, one line saying where the repair came from, other proven repairs and withheld suggestions behind disclosures, and `Suggest a rule change` when the repair only changed values. Only repairs the checker has proven are offered. |
| **Evidence footer** | `p.ev-foot`, `button#toDiagram`, `button#checkDeeper` | `Diagram →` opens the Diagram page; `Check deeper` appears for bounded guarantees only. |
| **Evidence bottom sheet (≤900px)** | `#evidence.open`, `#sheetBack`, `button#sheetClose` | Tapping a guarantee opens the evidence as a bottom sheet; the question stays in the document. |

### Diagram page (`#page-diagram`; `view-canvas.ts`, `view-step-trace.ts`, `view-state-graph.ts`, `view-system-map.ts`)

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Heading & modes** | `#stageHead h1`, `p.stage-sub`, `label.pick > select#stageInv`, `.modes button#mode-map`, `#mode-trace`, `#mode-all` | **System map** (when `ir.diagram` exists), **Step trace**, **All states**. `#stageInv` switches between the guarantees that have a counterexample without leaving the page. |
| **Stage** | `#stage .banner`, `#stage .graph-scroll svg.graph` (`.map` with `g.ent`, `g.edge`, `g.pill`), `.graph-foot .legend` | The SVG diagram. No node label is cut short at 1440px. |
| **Scrubber** | `#scrub`, `#prevBtn`, `#playBtn`, `#nextBtn`, `ol#dots button.dot` / `ol#film button.fstep`, `#caption` (`.cap-line button.ref`) | Step, play (950ms ticks), or jump to any stop. The clause reference in the caption opens the Spec page at that sentence. |
| **State diff / Walk manually** | `#dock`, `button#tab-diff`, `button#tab-walk`, `#dockPanel[role="tabpanel"]`, `table.diff`, `.evs button.ev.on`, `details.ev-closed` | Per-variable before/after, or fire enabled actions by hand. Leaving the page ends a manual walk. |

### Audit page (`#page-audit`; `view-audit.ts`)

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Read-back** | `#backState[data-state="unavailable/idle/loading/error/ready"]`, `button#runBack`, `table#auditTable tr[data-clause]` (`.back-item`, `.back-e`, `pre.formal`, `p.back-m[data-modeled="sets/tracks/asks/none"]`) | Each original sentence beside what was checked, including the values it sets, the state it tracks, and the question it leaves open; “Context only” is reserved for sentences with nothing modeled; a blind read-back (`/api/backtranslate`) on demand. When live features are off it says so plainly and shows the checked rule instead. |
| **Translation review** | `ul.facts(.warn)` | Faithfulness-probe findings, resolved and unresolved. |
| **Stress test** | `ul.facts` | The `specTeeth` summary. |
| **Provenance** | `dl#provenance.meta[data-kind]`, `details.alts` | `live_generated` or `reference_fixture`, the model, and the drafting log. |
| **Out of scope** | `#scopeNone` or `ul#scopeList.unchecked` | Every abstention, never dropped. |

### Handoff page (`#page-handoff`; `overlays.ts`)

Overlay kind `handoff` in the overlay machine, rendered as a full page with no scrim.

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Readiness** | `p#handoffReady` or `div#handoffIssues.callout` | Names each unresolved guarantee and links back to the spec. |
| **File tabs** | `#fileTabs button.tab[data-file]` | `SPEC.md`, `model_z3.py`, `test_model.py`, `sut_adapter.py`, `Run & MCP`. |
| **Viewer** | `#viewer` (`.viewer.paper` / `pre.viewer.code`), `.seg-b[data-view="rendered/markdown"]`, `div#mcpSetup.setup` | Rendered or raw `SPEC.md`; tinted code for the others. |
| **Actions** | `.file-actions` (`#copyFile`, `#downloadFile`, `#downloadAll`, `button#copyPrompt`) | Copy and download; `Copy prompt for Claude Code` is on every tab. |

### Sheets (`#overlay > .scrim > [role="dialog"]`; `overlays.ts`)

Changing anything inside an open sheet keeps the `.scrim` and dialog DOM nodes (no re-mount flash). `Esc` closes.

| Sheet | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **New spec** | `.sheet`, `textarea#specInput`, `button.lk.starter` ×3, `input#specFile` + `#uploadBtn` (`.md`/`.txt`), `#composerOffline`, `#composerError.failure`, `#formalizeBtn`, `details#advanced` (`#jsonInput`, `#jsonFromSpec`, `#loadJson`) | Plain-English rules in, checked spec out. Model JSON sits behind **Advanced**. Without live drafting the sheet says so and never substitutes a canned reply. |
| **Compare with plain Claude** | `.sheet.wide`, `.cols > section.col` ×2, `#compareState[data-state]` | A single-turn plain review beside the checked result; plainly unavailable when live features are off. |

### Verification (`scripts/verify-ui.ts`)

`npm run verify:ui` drives headless Chromium at **1440×900** and **390×844**. Pass 1 is a structured smoke over every surface above; Pass 2 is a 40-step seeded fuzzer that also flips between the two sizes. After every action it asserts: no horizontal overflow, exactly one visible page that agrees with the tab strip, a scrim only under an open sheet, no machinery-narrating copy, one selected guarantee whose evidence matches, valid SVG with no clipped node label at 1440px, and the fixed anchors of the Audit and Handoff pages. `--shots` also writes PNGs to `evals/.out/ui-verify/shots/`.

---

## 2. Explicit State Machines

### Frontend Machines (`public/src/machines.ts`)

```mermaid
stateDiagram-v2
  state "serverStatus" as ss {
    [*] --> unknown
    unknown --> offline : RECEIVED(!reachable)
    unknown --> local : RECEIVED(reachable, !live)
    unknown --> live : RECEIVED(reachable, live)
  }

  state "overlay" as ov {
    [*] --> closed
    closed --> handoff : OPEN(handoff)
    closed --> compare : OPEN(compare)
    closed --> composer : OPEN(composer)
    handoff --> closed : CLOSE
    compare --> closed : CLOSE
    composer --> closed : CLOSE [cancelFormalizeIfBusy]
  }

  state "page (+ menu, sheet, adding)" as pg {
    [*] --> spec
    spec --> diagram : GO(diagram)
    spec --> audit : GO(audit)
    diagram --> spec : GO(spec)
    diagram --> audit : GO(audit)
    audit --> spec : GO(spec)
    audit --> diagram : GO(diagram)
    note right of spec : GO and LOAD_SPEC close the menu and the evidence sheet. TOGGLE_MENU / CLOSE_MENU, OPEN_SHEET / CLOSE_SHEET and SET_ADDING change only those flags.
  }

  state "composer" as comp {
    [*] --> idle
    idle --> formalizing : START_FORMALIZE
    formalizing --> saving : ENTER_SAVING
    formalizing --> idle : COMPLETE / CANCEL
    formalizing --> error : FAIL_FORMALIZE
    saving --> idle : COMPLETE / CANCEL
    saving --> error : FAIL_FORMALIZE
    error --> idle : SET_MODE / PREFILL / CLEAR_ERROR
    error --> formalizing : START_FORMALIZE
  }
```

```mermaid
stateDiagram-v2
  state "fix" as fx {
    [*] --> idle
    idle --> searching : START_SEARCH
    idle --> asking : START_CLAUDE
    searching --> found : RESOLVE_FOUND
    searching --> none : RESOLVE_NONE
    searching --> error : FAIL
    asking --> found : RESOLVE_FOUND
    asking --> none : RESOLVE_NONE
    asking --> error : FAIL
    found --> applied : APPLY
    applied --> idle : INVALIDATE
  }

  state "backtranslate" as bt {
    [*] --> idle
    idle --> loading : FETCH_START(live)
    idle --> off : TOGGLE(!live) / FETCH_START(!live)
    loading --> ready : FETCH_SUCCESS
    loading --> error : FETCH_ERROR
    loading --> idle : TOGGLE(off) / SPEC_CHANGED
    off --> idle : LIVE_CHANGED(live)
    error --> idle : SPEC_CHANGED
  }

  state "compare" as cmp {
    [*] --> idle
    idle --> loading : ASK_START
    loading --> ready : ASK_SUCCESS
    loading --> error : ASK_ERROR
    loading --> idle : SPEC_CHANGED / LOAD_SPEC
    ready --> idle : LOAD_SPEC
    error --> idle : SPEC_CHANGED / LOAD_SPEC
  }

  state "canvas (source + mode/dockTab)" as cv {
    [*] --> auto
    auto --> question : RECOMPUTE(question) / SHOW_QUESTION_TRACE
    auto --> invariant : FOCUS_INVARIANT
    auto --> walk : WALK / JUMP_TO
    question --> invariant : FOCUS_INVARIANT
    question --> walk : WALK / JUMP_TO
    invariant --> walk : WALK / JUMP_TO
    walk --> auto : BACK_TO_TRACE / LOAD_SPEC
  }
```

### Formalization CEGIS Pipeline (`server/lib/formalize-machine.ts`)

```mermaid
stateDiagram-v2
  [*] --> formalize
  formalize --> abstain : PASS_RESULT(clean or ok at cap)
  formalize --> repair : PASS_RESULT(!clean, pass < maxRepairs)
  formalize --> failed : PASS_RESULT(!ok at cap)
  repair --> repair : PASS_RESULT(!clean, pass < maxRepairs)
  repair --> abstain : PASS_RESULT(clean or ok at cap) / PASS_SKIPPED(best ok)
  repair --> failed : PASS_RESULT(!ok at cap) / PASS_SKIPPED(!best ok)
  abstain --> faithfulness_probe : ABSTAIN_RESULT(ok, canProbe)
  abstain --> spec_teeth : ABSTAIN_RESULT(ok, !canProbe)
  abstain --> failed : ABSTAIN_RESULT(!ok)
  faithfulness_probe --> faithfulness_audit : PROBE_RESULT(candidates > 0)
  faithfulness_probe --> spec_teeth : PROBE_RESULT(0 candidates) / PROBE_SKIPPED
  faithfulness_audit --> spec_teeth : AUDIT_RESULT / AUDIT_FAILED
  spec_teeth --> succeeded : TEETH_RESULT
```
