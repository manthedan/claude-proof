# FEATURE_MAP.md — Claude Proof UI & State-Machine Vocabulary

Canonical map of every user-facing surface, source module, DOM/ARIA anchor, and explicit state machine. Humans and agents should use these exact names and anchors when discussing, testing, or modifying the workspace.

## 1. Pages, Surfaces & Anchors

The spec is the page, inside a workbench. A persistent left sidebar lists every check; beside it is exactly one page: **New check** (where the workspace boots), or, for an open check, **Spec**, **Diagram**, **Audit**, or **Handoff**. `body[data-page]` names the visible one (`compose`, `spec`, `diagram`, `audit`, `handoff`) and `body[data-shell]` says `compose` or `spec`; the others carry `hidden`. The address hash follows the open check (`#spec=<id>`, empty on New check) and opens it on load.

Visual vocabulary: one surface (`--bg`), hairlines (`--line`), white only for the composer box, overlays and SVG nodes, three inks, one sans. A serif (`--serif`) is for page titles, the selected guarantee and the brand only. Monospace is for formal expressions and code only. The palette is warm: ivory surface, near-black ink, and a clay brand mark (`--clay`). Blue (`--live`) marks a value the reader can change, plus the one primary action on New check (`Check rules`). Clay red (`--red`, `✕` + 2px left rule) is broken, ochre (`--amber`, `?` + 2px left rule) is undecided, a grey `✓` holds, a hollow `✓` + “to N steps” is bounded, and a dashed rule + `—` is not checked. Proven stays silent in the document; green (`--green`) exists only as the 7px status dot of a check whose guarantees all hold.

### Sidebar (`aside#sidebar.side`; `public/src/view-sidebar.ts`)

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Brand** | `button#brand.brand` (`svg.brand-mark` + `Claude Proof`) | Opens New check (`newCheck`). |
| **+ New check** | `button#newCheck.side-new` (`.on` + `aria-current="page"` while composing) | Opens the full-page composer. |
| **Checks** | `nav#sideList` → `ul#sideMine` (the user's own, only when any) then `div#sideBundled` → one `section.side-group[data-group="real" \| "example"]` per non-empty group (`h2.side-label` "Real-world" / "Examples" + `ul`); `li.side-row > button.side-item#side-<id>[data-spec][data-tone]` (`.on` + `aria-current="page"` for the open one; `title` = full title) | `loadSpec(id)`. Bundled checks show a short name from their domain (`shortName` in `shell.ts`: Medicaid, AWS IAM, Payments, …); the user's own show their title. Built-in presets list under Examples and other bundled records under Real-world; secondary presets (`PRESET_GROUPS.secondary`) are listed only while open (`isListed`), though `#spec=<id>` still loads them. |
| **Status dot** | `span.dot-s[data-tone="bad" \| "warn" \| "ok"]` | Red = something is broken or the two checkers disagree; amber = an open question or only partly checked; green = every guarantee holds. `specStatus` reads the live result for the open check, so a scrub, an answered question, or a fix moves its dot at once; the rest use `storedResult` (cached `verify`). |
| **Delete** | `button.side-x` (only on checks the user created in this browser) | `removeCustom(id)`; deleting the open check returns to New check. |
| **Status line** | `p#sideStatus.side-foot[data-status]` | `Connecting…`, `Offline · checks run locally`, `Local` or `Live Claude`, plus ` · Z3 ready` when the independent check is available. Directly above it, `p#sideLegend.side-legend` names the three status dots in one line: `broken`, `question`, `holds`. |
| **Drawer (≤1180px)** | `button#menuBtn[aria-controls="sidebar"][aria-expanded]` in the header, `#sidebar.open`, `div#drawerBack`, `button#sideClose` | Below 1180px the sidebar leaves the layout and slides over the page. The menu button toggles it; the backdrop, `×`, and `Esc` close it; picking a check or `+ New check` closes it. |

### New check (`#page-compose`; `public/src/view-compose.ts`)

A page, never a modal. The header shows only the menu button (narrow) and `New check`.

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Headline** | `h1#composeTitle`, `p.compose-sub` | “Check your rules before you ship.” |
| **Back link** | `button#backToSpec` | Only after `Edit rules`: `← Back to <check>` returns to the untouched check and clears the prefill. |
| **Composer** | `div#composer.composer` (`.busy`, `.drop`), `textarea#specInput`, `input#specFile` + `button#uploadBtn` (`Upload .md / .txt`; files can also be dropped on the box), `span#specCount`, `button#formalizeBtn.btn.go` (`Check rules`, ⌘/Ctrl+Enter) | Plain-English rules in, checked spec out. |
| **Progress** | `div#composerBusy`, `ol#composerPhases`, `p#composerNow[data-phase]`, `#elapsed`, `button#cancelFormalize` | Server phases in place (`Compiling rules → Checking coverage → Testing unstated assumptions → Auditing translation → …`); the check opens as soon as its model is ready. `Cancel` aborts. |
| **Offline note** | `p#composerOffline.composer-off` (inside `#composer`, directly above the disabled `Check rules`) | When the server has no live drafting: says the ready checks work right now, that live rule checking isn’t connected on this server, and that checking new text needs `ANTHROPIC_API_KEY` in the server’s environment (every offline notice names it only inside `code.env`, as “requires `ANTHROPIC_API_KEY` on the server”; there is never a key field). Never substitutes a canned reply. `Check rules` stays disabled. |
| **Failure** | `#composerError.failure` | Error, gap summary, and diagnostics. |
| **Starter cards** | `ul#starters > li > button.starter[data-spec]` ×3 (`.starter-t`, `.starter-d`, `.starter-s[data-tone]` + `.dot-s`) | The first three bundled checks: name, one-line hook (the record's tagline, else the consequence-first question in `HOOKS` in `shell.ts`, else `hookOf`), live status. Click opens the check. |
| **Advanced** | `details#advanced` (`#jsonInput`, `#jsonFromSpec`, `#loadJson`) | Model JSON in, through the same deterministic gate. |

### Workspace header (`header#top`; `public/src/view-top.ts`)

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Title** | `button#menuBtn` (≤1180px), `span#specTitle` | The open check's full title. |
| **Page tabs** | `nav#tabs[role="tablist"]`, `button.tab#nav-spec`, `#nav-diagram`, `#nav-audit` (`.on`, `aria-selected`) | `setPage(page)`. Exactly three tabs; one is `.on`, none while the Handoff page is open (that page belongs to the `Hand off` button). |
| **Edit rules** | `button#btnEdit` (⋯ `#menuEdit` at ≤900px) | Opens New check holding the current sentences, one per line. Hidden on the Spec page while the inline `#editRules` link is showing, so the action is never offered twice at once. |
| **Reset** | `button#btnReset` (only once something changed; ⋯ `#menuReset` at ≤900px) | Discards every edit to this check. |
| **⋯ menu** | `button#moreBtn`, `#moreMenu[role="menu"]`, `#menuCompare`, `#menuAdd`, `#menuEdit`, `#menuUndo`, `#menuReset` | `Compare with plain Claude`, `Add a guarantee`, `Undo last edit`; `Edit rules` and `Reset edits` appear here on narrow screens. |
| **Hand off** | `button#btnHandoff.btn` (`.solid` and `data-ready="true"` only when every guarantee is proven; `aria-pressed`; `aria-label` reads `Hand off (draft)` otherwise; `.on` ring while the Handoff page is open) | The one way into the full-page Handoff; pressing it again returns to the page behind. |

Menus close on choice, on a pointer press outside `.menu-wrap`, and on `Esc`.

### Spec page (`#page-spec`; `view-spec.ts` renders `article#doc`, `view-checks.ts` renders `aside#evidence`)

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Title & verdict lead** | `#doc h1`, `p#verdict.lead`, `button.lead-lk[data-jump]`, `ul.problems`, `p#auditNote` | One sentence per kind of trouble; each phrase jumps to and selects the first matching guarantee. When every guarantee holds but some actions can never fire, the green lead is qualified in place (`span#allHold` + `span#idleActions`: “All 5 guarantees hold · 5 actions unreachable at these values”). `#auditNote[data-open]` states the shared open-problem tally (the same count and breakdown as Hand off, `SPEC.md`, and the Claude Code prompt) whenever audit findings or untested-by-construction guarantees add to it, then what was not stress-tested (never counted as open), and links to Audit. |
| **How it works** | `ol.clauses > li.clause[data-clause]` (`span.gut`, `p.txt`, `p.loose`), `.clause.at-step` | The source sentences in order, numbered by their position in `sourceClauses` (the same numbers as `SPEC.md`). A sentence is left out only when none of it was modeled (its whole text is unsupported, or nothing in the model cites it); a partly unsupported sentence stays, with a quiet `p.note[data-note="unchecked"]` quoting the part that is not checked and a `Why` link to **Not checked**. `p#liveHint.live-hint` says the blue values are live. The clause the step on screen runs has its numeral inked. A sentence reached from a Diagram reference is scrolled into view and briefly tinted (`.cited`). |
| **Edit rules** | `h2#h-rules button#editRules.lk`, header `#btnEdit`, ⋯ `#menuEdit` | Opens New check holding the current sentences, one per line. `Back to <check>` leaves the spec untouched. |
| **Live values** | `span.live.num[role="spinbutton"][data-param]` (`.live-v`, `.steppers > button.step.dec/.inc`), `button.live.sw[role="switch"][data-param]` | Drag sideways, arrow keys, or `−`/`+`: a small shadowed popover just below the value on focus or after a short hover (always inline ≤900px); `Esc`, an outside click, or releasing a drag dismisses it (`.live.num.hush`). A count of exactly one takes the singular unit (`1 sample to 5 samples`). A parameter's unit is dropped when the sentence already names it (`1 service token`, `3 times`, `3 repeat samples`); the dotted underline sits under the value only (`.live-v`, `.live.sw`), never under the steppers; switches flip on click. Every change re-checks immediately. `html.scrubbing` only during a drag. |
| **Edits line** | `div.h-row > span#edits.edits`, `button#undoEdit`, `button#resetEdits`; ⋯ `#menuUndo`, `#menuReset` | Shown once anything has changed: `N edits · Undo · Reset`, at the right end of the “How it works” heading row, so appearing mid-drag never moves the text under the pointer. Undo steps back exactly one edit: a whole drag is one edit, and so is a quick burst of key or stepper presses on one value. |
| **The one open question** | `div#question.q[data-assumption]` (`p.q-lead` “These rules don’t say: …”, `.q-rows > button.reading.breaks/.holds[data-value]`, `.reading.on` with its `span.pv` **Preview** pill) | Inline under the clause it hinges on (above Guarantees when unattached). Above 900px, hover/focus previews that reading in the evidence column and click locks it. At ≤900px a tap opens the preview in the evidence sheet with `button#useReading[data-value]` (“Use this reading”); closing the sheet leaves the question open. |
| **Other assumptions** | `details#otherAssumptions.alts`, `ul.assume > li[data-assumption]`, `button.seg-b[data-value="yes/unknown/no"]` | Closed by default: every assumption that is neither the open question nor already shown as a Clarified note, each settable to Yes / Unset / No. |
| **Clarified note** | `p.note[data-note="clarified"]`, `button.lk[data-undo]` | What a locked question collapses into; `Undo` reopens it. |
| **Guarantees** | `ol.guarantees > li.g.bad/.warn/.part/.ok[data-inv][data-status]` (`span.gut.mark`, `div.g-b[role="button"]`, `.g-depth`, `.g-x`), `.g.sel` | Click selects; the first broken, else first ambiguous, guarantee is selected on load. `p.g-add > button#addGuarantee` opens the form in place. |
| **Add a guarantee** | `form#addForm.add`, `#addName`, `#addExpr`, `p.names button`, `p.form-status(.bad)` | Opened from `#addGuarantee` or the ⋯ menu; parses and type-checks through `shared/expr.ts`, then re-checks. |
| **Not checked** | `section#notChecked ul.unchecked li` (`.txt`, `.why`) | Every `unsupportedClauses` entry, with the reason it is outside the model. |
| **Evidence column** | `aside#evidence`, `h2#evTitle`, `p#evStatus[data-status]`, `p#evReading` | Only the selected guarantee: `Broken in N steps`, `Depends on open question`, `Holds across every reachable state`, or `Checked N steps deep`. |
| **Trace story** | `.transport` (`#evPrev`, `#evPlay`, `#evNext`), `ol#story > li.st[data-step]` (`.now`, `.ahead`, `.bad`, `button.st-b`), `div#violation` (`p.fact.off`, `p.fact-say code`) | Numbered steps; `←`/`→`, click, or Play. Ends on the broken value with a 2px red rule; the formal expression sits behind `details.fact-say` (“Show formula”), as does the selected guarantee’s own (`details#evFormal`). |
| **Propose a fix** | `button#proposeFix`, `#fixState[data-state="searching/ready/none/error/applied"]`, `del`/`ins`, `[data-fix="apply/discard/alt"]`, `p#fixBy`, `details.alts`, `details#fixRejected`, `p#fixMore` | Scrolls into view when it settles. Inline diff in plain words (`unset → yes`, `disabled → enabled`) with `Apply` / `Discard`, one line saying where the repair came from, other proven repairs and withheld suggestions behind disclosures, and `Suggest a rule change` when the repair only changed values. Only repairs the checker has proven are offered. A repair that works by answering an open question (`div.fix[data-kind="reading"]`) is framed as `Test reading (confirm against real policy)` with a `Test this reading` button, never as a fix to the rules. |
| **Evidence footer** | `p.ev-foot`, `button#toDiagram`, `button#checkDeeper` | `Diagram →` opens the Diagram page; `Check deeper` appears for bounded guarantees only. |
| **Evidence bottom sheet (≤900px)** | `#evidence.open`, `#sheetBack`, `button#sheetClose` | Tapping a guarantee opens the evidence as a bottom sheet; the question stays in the document. |

### Diagram page (`#page-diagram`; `view-canvas.ts`, `view-step-trace.ts`, `view-state-graph.ts`, `view-system-map.ts`)

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Heading & modes** | `#stageHead h1`, `p.stage-sub`, `label.pick > select#stageInv`, `.modes button#mode-map`, `#mode-trace`, `#mode-all` | **System map** (when `ir.diagram` exists), **Step trace**, **All states**. `#stageInv` switches between the guarantees that have a counterexample without leaving the page. `.readings > .reading[data-assumption]` (`.hinge`, `.miniseg` Yes/No, `span.reading-g` spelling out the reading on show) under a “Open questions, previewing:” lead (`span.readings-k`) flips every open assumption, the ones the shown guarantee hinges on first. |
| **Stage** | `#stage .banner`, `#stage .graph-scroll svg.graph` (`.map` with `g.ent`, `g.edge`, `g.pill`), `.graph-foot .legend` | The SVG diagram. No node label is cut short at 1440px. |
| **Scrubber** | `#scrub`, `#prevBtn`, `#playBtn`, `#nextBtn`, `ol#dots button.dot` / `ol#film button.fstep`, `#caption` (`.cap-line button.ref`) | Step, play (950ms ticks), or jump to any stop. The clause reference in the caption opens the Spec page at that sentence. |
| **State diff / Walk manually** | `#dock`, `button#tab-diff`, `button#tab-walk`, `#dockPanel[role="tabpanel"]`, `table.diff`, `.evs button.ev.on`, `details.ev-closed` | Per-variable before/after, or fire enabled actions by hand. A path with no steps opens on `Walk manually` (the State diff would be empty) until a tab is picked. Leaving the page ends a manual walk. |

### Audit page (`#page-audit`; `view-audit.ts`)

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Read-back** | `#backState[data-state="unavailable/idle/loading/error/ready"]`, `button#runBack`, `table#auditTable tr[data-clause]` (`.back-item`, `.back-e`, `pre.formal`, `p.back-m[data-modeled="sets/tracks/asks/none"]`) | Each original sentence beside what was checked, including the values it sets, the state it tracks, and the question it leaves open; “Context only” is reserved for sentences with nothing modeled; a blind read-back (`/api/backtranslate`) on demand. When live features are off it says so plainly and shows the checked rule instead. |
| **Independent check** | `section#z3Section`, `p#z3State[data-state][data-cached]`, `p#z3Sub`, `button#runZ3`, `p#z3Legend`, `p#z3Hint`, `ul#z3Receipts li[data-inv]` | The Z3 cross-check: `Independent Z3 solver agrees` with the subtitle `Both solvers reached the same verdict on every guarantee below` (`(cached)` only after the user re-runs it for the same values in this session), then one plain line for each basis on screen (`exhaustive`, `bounded`, `unbounded · k=N`, or `counterexample` for a violated guarantee, never `bounded`) directly under the result, then the search depth and the `python model_z3.py` command to repeat it. |
| **Translation review** | `p#reviewNote`, `p#reviewLost`, `ul.facts(.warn)` | `Checked N candidate assumptions`, then the findings, resolved and unresolved. `#reviewLost` says so plainly when a saved snapshot kept an unresolved count but not the details. |
| **Stress test** | `p#teethNote[data-total]`, `ul.facts` (`li[data-inv]`, `li[data-note="echo"]`) | The `specTeeth` summary. The lead sentence splits every guarantee into exactly one bucket (caught a broken rule, only repeats a rule’s own condition, did not react, could not be tested, not reached), so the numbers sum to the total. A guarantee that merely echoes a rule’s guard is listed under a muted `Holds by construction`, never as an unqualified catch. |
| **Provenance** | `dl#provenance.meta[data-kind]`, `details.alts` | `live_generated` or `reference_fixture`, the model, and the drafting log. |
| **Out of scope** | `#scopeNone` or `ul#scopeList.unchecked` | Every abstention, never dropped. |

### Handoff page (`#page-handoff`; `overlays.ts`)

Overlay kind `handoff` in the overlay machine, rendered as a full page with no scrim.

| Surface | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Readiness** | `p#handoffReady` or `div#handoffIssues.callout[data-open]` (`p#handoffOpen`, `p#handoffAudit`), `p#handoffUntested`, `p#handoffZ3.z3-receipt` | Leads with the one open-problem tally (`N open problems: …`, identical on Spec, in `SPEC.md`, and in the prompt); guarantees that were merely not stress-tested are listed apart as not blocking. Names each unresolved guarantee and links back to the spec; unresolved translation audit caveats also keep the spec unhardened and link to Audit. Once Z3 has run and agreed on the current values, a quiet `Cross-checked with Z3` receipt follows (with `unbounded, k=N` only when every guarantee is proven by induction). |
| **File tabs** | `#fileTabs button.tab[data-file]` | `SPEC.md`, `model_z3.py`, `test_model.py`, `sut_adapter.py`, `Run & MCP`. |
| **Viewer** | `#viewer` (`.viewer.paper` / `pre.viewer.code`), `.seg-b[data-view="rendered/markdown"]`, `div#mcpSetup.setup` | Rendered or raw `SPEC.md`; tinted code for the others. `Run & MCP` opens with `p#adapterNote` (the tests pass against `ReferenceModel` until `sut_adapter.py` is wired), then the copy-paste `claude mcp add claude-proof -- npm run mcp` (run from the Claude Proof checkout), its absolute-path variant, and the `.mcp.json` block. `sut_adapter.py` keeps the reference model active and adds a commented adapter template naming the spec's state keys and action ids. |
| **Actions** | `.file-actions` (`#copyFile`, `#downloadFile`, `#downloadAll`, `button#copyPrompt`) | Copy and download; `Copy prompt for Claude Code` is on every tab; `#copyPrompt[data-hardened="false"]` copies a prompt that leads with `STOP — DO NOT IMPLEMENT AS-IS`. |

### Sheets (`#overlay > .scrim > [role="dialog"]`; `overlays.ts`)

Changing anything inside an open sheet keeps the `.scrim` and dialog DOM nodes (no re-mount flash). `Esc` closes.

| Sheet | DOM / ARIA Anchor | Behavior |
|---|---|---|
| **Compare with plain Claude** | `.sheet.wide`, `.cols > section.col` ×2, `#compareState[data-state]` | A single-turn plain review beside the checked result; plainly unavailable when live features are off. |

### Verification (`scripts/verify-ui.ts`)

`npm run verify:ui` drives headless Chromium at **1440×900** and **390×844**. Pass 1 is a structured smoke of 17 checks over every surface above (`scripts/ui-verification.ts`, shell checks in `scripts/ui-shell-smoke.ts`); Pass 2 is a 40-step seeded fuzzer that also flips between the two sizes and works the drawer and New check. After every action it asserts (`scripts/ui-invariants.ts`): no horizontal overflow, exactly one visible page that agrees with the tab strip, the sidebar highlight and the address hash, a red/amber/green dot on every check with the open check's dot agreeing with its document, three starter cards agreeing with the sidebar, a docked sidebar above 1180px and a drawer whose `aria-expanded`, backdrop and visibility agree below it, a scrim only under an open sheet, no machinery-narrating copy, one selected guarantee whose evidence matches, valid SVG with no clipped node label at 1440px, and the fixed anchors of the Audit and Handoff pages. `--shots` also writes PNGs to `evals/.out/ui-verify/shots/`.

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
    handoff --> closed : CLOSE
    compare --> closed : CLOSE
  }

  state "shell (+ drawer, editing)" as sh {
    [*] --> compose
    compose --> spec : OPEN_SPEC [cancelFormalizeIfBusy]
    spec --> compose : NEW_CHECK(editing?) [clearComposerError]
    note right of compose : OPEN_SPEC and NEW_CHECK close the drawer. TOGGLE_DRAWER / CLOSE_DRAWER change only that flag. editing names the check whose rules are prefilled.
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
