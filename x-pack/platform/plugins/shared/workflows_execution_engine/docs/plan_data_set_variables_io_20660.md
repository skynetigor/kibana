# Implementation plan: `data.set` variables as execution IO documents

**Issue:** [elastic/security-team#20660](https://github.com/elastic/security-team/issues/20660)  
**Design:** [explore_data_set_variables_io_20660.md](./explore_data_set_variables_io_20660.md)  
**Date:** 2026-12-04  
**Status:** Plan (no implementation yet)

## Rules for this plan

- Phases are **self-contained**: each leaves `main` (or the feature branch) buildable and testable.
- Each phase ends with **one commit** (message suggestions below).
- **Parallel is last.** Phases 1–5 ship **main-scope only** (sequential / `foreach` / `on_failure` / `if` all write and read **main**). Inside a parallel branch, behavior may still follow today’s merge until Phase 6–7.
- Do not invent APIs beyond what the explore doc decided; follow existing `StepIoService` / foreach-iteration patterns.
- **Integration and Scout tests are not touched** in any phase. Prefer package **unit tests** (and only the engine-local coverage already implied per phase). Do not add, migrate, or rewrite FTR/Scout/API integration suites for this work unless a later explicit decision reopens that.
- **Code quality is mandatory in every phase** (see below). A phase that ships unclear, unreviewable, or incorrect code is **not done**, even if behavior looks green.
- **Do not refactor existing code without a real need** for that phase’s goal. No drive-by cleanups, renames, or “while we’re here” rewrites.

### Code quality bar (every phase — non-negotiable)

Produced code **MUST** be:

- **Clear** — obvious intent; names and structure match the design vocabulary (directory, scope, variable IO, fallthrough).
- **Reviewable** — small, focused diff; a reviewer can follow the phase goal without archaeology.
- **Easy to read and understand** — linear control flow where possible; early returns; no clever density.
- **Pattern-aligned** — reuse existing engine patterns (`StepIoService`, foreach-iteration synthetics, `prepareContext` rehydration, etc.) where they fit; do not invent a parallel style.
- **Correct** — **no mistakes**: match decided semantics; handle invalid input; preserve legacy paths; types sound; tests prove the phase contract.
- **No needless refactor of existing code** — change only what the phase requires; leave unrelated code alone even if it looks imperfect.

If unsure, prefer the boring match to neighboring code over a novel abstraction.

## Decided constraints (do not re-open in phase PRs)

| Topic | Call |
|---|---|
| Storage | One IO doc per root key; third `ExecutionIoType`; overwrite same id |
| Dual write | Variable IO **and** `data.set` step output |
| Directory | `state.variables`: `varName → ioId` (names/ids only) |
| Main directory home | Workflow execution `state.variables` |
| Branch directory home | Synthetic parallel-branch step `state.variables` (Phases 6–7) |
| Reads | Extract → directory → `readBatch`; LRU; legacy merge if no directory |
| Pinning | No special `data.set` pin for `variables` on **new** runs |
| Parallel semantics (v1) | Write-local, read-parent, shadow mid-fan-out; **join promote** last-wins onto main |
| Parallel semantics (v2) | Die-with-branch (no automatic promote) — deferred |

---

## Phase 1 — Variable IO type and id helper

**Goal:** Introduce the third IO kind and a pure id function for main-scope variables. No runtime behavior change for `data.set` / `variables` yet.

**In scope**

- Extend `ExecutionIoType` with a variable kind (exact enum member name as implemented).
- Id helper: pure function of workflow execution id + **main** scope token + variable name (branch encoding can stub or share the same helper with a scope argument; parallel tokens unused until Phase 7).
- Thread the new type through `StepIoService` write/`readBatch`/cache key composition and executions IO client types as needed so a variable doc can be written/read in unit tests.
- Unit tests for id stability (same inputs → same id) and type plumbing.

**Out of scope**

- `data.set` calling the helper; workflow `state`; read planning; parallel.

**Done when**

- Variable-typed IO docs round-trip in unit tests via existing client/`StepIoService` paths.
- No product behavior change for callers; existing suites left untouched.

**Quality bar:** Code **MUST** be clear, reviewable, easy to read/understand, pattern-aligned, and correct — **no mistakes**. **Do not refactor existing code without a real need.** See [Code quality bar](#code-quality-bar-every-phase--non-negotiable).

**Commit**

```
[Workflows] Add variable execution IO type and id helper
```

---

## Phase 2 — Main variable directory on the workflow execution

**Goal:** Persist `state.variables` (`varName → ioId`) on the workflow execution document.

**In scope**

- Add optional `state` on `EsWorkflowExecution` (or agreed type) with `variables` map.
- Ensure source-only persistence (mappings already `dynamic: false`; confirm `_source` keeps `state`).
- Helpers to read/merge directory entries on the in-memory execution (union keys; id unchanged on reassignment).
- Unit tests: merge/update directory; payloads never stored in `state.variables`.

**Out of scope**

- Writing variable IO from `data.set`; switching `getVariables()`; parallel synthetics.

**Done when**

- Workflow execution can carry and flush `state.variables` without affecting current `variables` merge behavior.

**Quality bar:** Code **MUST** be clear, reviewable, easy to read/understand, pattern-aligned, and correct — **no mistakes**. **Do not refactor existing code without a real need.** See [Code quality bar](#code-quality-bar-every-phase--non-negotiable).

**Commit**

```
[Workflows] Add workflow execution state.variables directory
```

---

## Phase 3 — `data.set` writes variable IO + main directory (dual write)

**Goal:** Successful main-scope `data.set` writes per-key variable IO docs and updates the workflow directory, while still writing step output.

**In scope**

- On successful `data.set` (object `with`): for each root key, `StepIoService.write` variable IO; update `workflow.state.variables`.
- Keep existing step output / finish path (dual write).
- Invalid `with` (array / null / primitive): fail step; **no** variable docs; **no** directory update.
- Reassignment of the same key overwrites the same IO id; directory entry stable.
- Unit tests for `data.set` step; flush ordering still store-IO-before-docs where applicable.

**Out of scope**

- Changing how `variables` is **read** (still merge of `data.set` outputs).
- Removing the `data.set` pin.
- Branch-scoped writes.

**Done when**

- New runs produce variable IO docs + directory entries for each root key.
- Step output and UI/history still see the whole `with` object.
- `variables` in templates still works via the **old** merge path (temporary dual truth).

**Quality bar:** Code **MUST** be clear, reviewable, easy to read/understand, pattern-aligned, and correct — **no mistakes**. **Do not refactor existing code without a real need.** See [Code quality bar](#code-quality-bar-every-phase--non-negotiable).

**Commit**

```
[Workflows] Write data.set root keys as variable IO documents
```

---

## Phase 4 — Read path: plan, fetch, legacy fallback, unpin

**Goal:** New runs resolve `variables` from variable IO via the directory; legacy runs keep the merge path; stop pinning `data.set` outputs for `variables` on new runs.

**In scope**

- Extend template/condition analysis: static keys vs whole-object/dynamic (all visible directory keys).
- `prepareContext` / `resolveRehydrationTargets`: if directory present → `readBatch` variable refs; build `variables` from batch (branch map unused yet — main only).
- If no directory → existing boolean + load all `data.set` outputs + merge (and pinning only on that path).
- Remove special pin of `data.set` outputs for runs that use the new path.
- Unit tests: single-key fetch; bare `variables`; legacy fallback; pin behavior gated on capability.

**Out of scope**

- Parallel fallthrough / shadow.
- Editor schema changes.

**Done when**

- New run: node referencing only `variables.foo` does not load every `data.set` output.
- Legacy run without directory: previous merge behavior preserved.
- Acceptance for main-scope resume: values from variable IO + directory, not eager all-`data.set` merge.

**Quality bar:** Code **MUST** be clear, reviewable, easy to read/understand, pattern-aligned, and correct — **no mistakes**. **Do not refactor existing code without a real need.** See [Code quality bar](#code-quality-bar-every-phase--non-negotiable).

**Commit**

```
[Workflows] Load variables from IO using the execution directory
```

---

## Phase 5 — Main-scope hardening (unit tests only)

**Goal:** Lock main-scope product behavior with **unit** coverage before touching parallel.

**In scope**

- Unit tests: sequential `data.set` + read; reassignment overwrite; `foreach` overwriting same keys without retaining one blob per iteration for `variables`; invalid `with`; resume mid-run with directory + variable IO.
- Fix any gaps in flush/failure handling for variable writes.
- Light telemetry split if cheap (variable vs step output sizes); otherwise defer naming to a follow-up commit called out in the PR.
- Update `rfc_step_io.md` / explore notes only as needed for main-scope (optional in this commit if docs are required for review).

**Out of scope**

- Parallel graph, synthetic branch steps, post-join semantics, editor parallel isolation.
- FTR / Scout / shared integration suites (not touched).

**Done when**

- Main-scope acceptance criteria from #20660 that do not require parallel are covered by unit tests.
- Scoped unit test CI for this package passes.

**Quality bar:** Code **MUST** be clear, reviewable, easy to read/understand, pattern-aligned, and correct — **no mistakes**. **Do not refactor existing code without a real need.** See [Code quality bar](#code-quality-bar-every-phase--non-negotiable).

**Commit**

```
[Workflows] Harden main-scope variable IO with unit tests
```

---

## Phase 6 — Parallel: synthetic branch step executions

**Goal:** Each started parallel branch gets a foreach-iteration-style synthetic step execution that can own `state.variables`.

**In scope**

- Graph node + step type for parallel branch enter/container (name TBD: e.g. `enter-parallel-branch` / `parallel-branch`).
- Create/`startStep` when a branch starts; finish/fail/timeout with branch lifecycle.
- Empty `state.variables` ready for Phase 7.
- Unit tests: synthetic docs exist per started branch; no concurrent writers to one shared directory doc yet required for variables.

**Out of scope**

- Changing `data.set` to write branch directory/IO scope (Phase 7).
- Changing post-join `variables` visibility (Phase 7).
- Editor schema parallel awareness (Phase 8).
- **Execution UI** for synthetic branch rows (Phase 9 — open questions).

**Done when**

- Parallel runs create one synthetic step execution per started branch without regressing parallel orchestration.

**Quality bar:** Code **MUST** be clear, reviewable, easy to read/understand, pattern-aligned, and correct — **no mistakes**. **Do not refactor existing code without a real need.** See [Code quality bar](#code-quality-bar-every-phase--non-negotiable).

**Commit**

```
[Workflows] Add synthetic step executions for parallel branches
```

---

## Phase 7 — Parallel: branch-scoped variable write/read + join promote (v1)

**Goal:** Wire variables to branch synthetics — write-local, read-parent, shadow mid-fan-out; on join promote branch directories onto main (last-wins) so post-join visibility matches today’s merge.

**In scope**

- `data.set` in a branch: variable IO ids use branch scope token (`nodeId` + `scopeId`); update **that** synthetic step’s `state.variables` only.
- Read planning: branch map then main map; shadow semantics.
- After join (exit-parallel): promote started-branch directories onto workflow `state.variables` (ascending index last-wins; rewrite main-scope IO).
- Legacy parallel runs without synthetics/directory: keep old merge behavior.

**Out of scope**

- Die-with-branch as default (parallel v2).
- Explicit author-controlled promote mapping.
- Editor autocomplete isolation (Phase 8).
- Execution UI (Phase 9).

**Done when**

- Sibling branches isolated mid-fan-out; branch reads main; branch cannot mutate main until join; post-join main sees promoted branch keys (last-wins).
- New parallel + `data.set` paths covered by tests; `parallel.test.ts` later-fan-out expectations remain valid.

**Quality bar:** Code **MUST** be clear, reviewable, easy to read/understand, pattern-aligned, and correct — **no mistakes**. **Do not refactor existing code without a real need.** See [Code quality bar](#code-quality-bar-every-phase--non-negotiable).

**Commit**

```
[Workflows] Scope data.set variables per parallel branch
```

---

## Phase 8 — Editor schema parity and engine docs

**Goal:** Align editor/validation with runtime scopes; update engine design docs. No execution-flyout UI work.

**In scope**

- `getVariablesSchema` (and related): respect parallel isolation / shadowing enough that validation does not promise sibling or post-join branch keys the runtime will not see.
- Docs: mark explore/plan items done for engine behavior; update `rfc_step_io.md` for variable IO kind; note divergence from original issue “new doc per write.”
- Telemetry naming polish if skipped in Phase 5.

**Out of scope**

- Execution UI / synthetic row presentation (Phase 9).
- New variable features (promote-on-join, nested object split).

**Done when**

- Editor and runtime agree on main + parallel visibility rules for common templates.
- Engine design docs match shipped runtime behavior.

**Quality bar:** Code **MUST** be clear, reviewable, easy to read/understand, pattern-aligned, and correct — **no mistakes**. **Do not refactor existing code without a real need.** See [Code quality bar](#code-quality-bar-every-phase--non-negotiable).

**Commit**

```
[Workflows] Align variables schema with scoped variable IO
```

---

## Phase 9 — Execution UI (final; not fully specified)

**Goal:** Surface synthetic parallel-branch steps and/or variable semantics in the execution UI as product decides.

**Status:** **Placeholder phase.** Approach is “UI last,” but **open questions block a concrete implementation checklist.** Do not start until the questions below are answered (or explicitly deferred with a minimal default).

### Open questions

1. **Synthetic branch rows** — Show like foreach-iteration, collapse under the parallel step, or hide from the step list entirely?
2. **`state.variables` in the UI** — Show the `varName → ioId` directory anywhere, or keep it engine-only?
3. **Variable values in the flyout** — Continue to rely on `data.set` **step output** only, or add a run/branch “current variables” view hydrated from IO?
4. **Legacy vs new runs** — Any UI affordance when a run still uses merge-of-`data.set` vs directory + variable IO?
5. **Shadowing / post-join** — Does the UI need to explain that branch keys do not appear on main after join?

### In scope (once questions are closed)

- Implement the chosen presentation for synthetic branch steps and any agreed variables surfaces.
- Tests / screenshots as required by UI owners.

### Out of scope until decided

- Shipping speculative UI in Phases 1–8.
- Changing runtime contracts to fit an undecided UI.

**Quality bar:** Code **MUST** be clear, reviewable, easy to read/understand, pattern-aligned, and correct — **no mistakes**. **Do not refactor existing code without a real need.** See [Code quality bar](#code-quality-bar-every-phase--non-negotiable).

**Commit** (when specified)

```
[Workflows] Update execution UI for scoped variable IO
```

---

## Phase dependency graph

```
1 (IO type + id)
  └─ 2 (workflow state.variables)
       └─ 3 (data.set dual write)
            └─ 4 (read path + legacy + unpin)
                 └─ 5 (main-scope unit harden)
                      └─ 6 (synthetic parallel branch steps)
                           └─ 7 (branch-scoped variables)
                                └─ 8 (editor schema + engine docs)
                                     └─ 9 (execution UI — open questions)
```

Phases **1–5** = main-scope engine slice. **6–7** = parallel engine. **8** = editor/docs. **9** = UI last, after product answers the open questions.

## Suggested PR slicing

| PR | Phases | Notes |
|---|---|---|
| PR A | 1–2 | Foundation only |
| PR B | 3–4 | Write + read cutover for main |
| PR C | 5 | Tests / harden |
| PR D | 6–7 | Parallel engine |
| PR E | 8 | Editor + engine docs |
| PR F | 9 | Execution UI — **blocked on open questions** |

One phase per commit inside each PR; do not squash away phase boundaries if review wants bisectability.

## Explicitly deferred

- Die-with-branch as default (parallel v2); v1 uses join promote.
- Moving `context.event` / large non-variable payloads to IO.
- Per-key API “current variables” snapshot (may become Phase 9 if product wants it).
- Changing foreach synthetic docs into their own variable scope (foreach stays on enclosing scope).
- Execution UI details until Phase 9 questions are closed.
- **Integration / Scout / FTR test updates** — out of scope for this plan; unit tests only.
