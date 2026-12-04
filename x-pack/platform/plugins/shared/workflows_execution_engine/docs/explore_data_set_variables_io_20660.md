# Explore: Store each `data.set` variable as its own execution IO document

**Issue:** [elastic/security-team#20660](https://github.com/elastic/security-team/issues/20660)  
**Date:** 2026-12-04  
**Status:** Exploration (no implementation)

## Idea

Store each root key the user defines in a `data.set` `with` object as an individual executions IO document.

- **Identity:** composed from the workflow execution and the variable name (plus scope — see below).
- **Reassignment:** same id → value overwritten (create-or-update on conflict).
- **Reads:** when a template references `variables.<key>`, derive the IO id and load from the Step IO cache or fetch from Elasticsearch.
- **Not this:** merging every historical `data.set` step output into a `variables` object; one blob per `data.set` step as the variable store; splitting nested objects (only root keys of `with` are documents).

## Verdict

Direction is right: treat variables as **latest value of a named binding**, not as a merge of every `data.set` output. That matches how workflow engines usually model vars (stable key → current value) and removes the pin-everything-for-merge / eager-load-all-`data.set`-on-resume problem.

**Overwrite-same-id is better than “new doc + drifting pointer.”** `variables.foo` → id is a pure function of run + scope + name; reassignment overwrites that IO doc. A durable **`varName → ioId` directory** (workflow main + per-branch synthetic step) still exists so presence and `readBatch` planning do not scan step history — it is not a pointer that changes every write. The IO client already create-or-updates on id conflict. The issue’s “not in-place update / write a new document” looks like an older create-once assumption, not a product requirement for latest-value semantics.

## Why (problem today)

- The whole `with` object is the step output.
- `variables` walks every `data.set` output in execution order and shallow-merges them.
- A later step can still need a key a later `data.set` did not overwrite → those outputs stay pinned for the run and are eager-loaded on resume.
- A `foreach` that sets the same keys keeps one full object per iteration.
- Each new `data.set` drops the merge cache; the next step walks history again.

One document per root key makes the **latest value of that key** the thing to load. An overwritten value does not stay in the step-output merge map.

## Shape (proposed)

| Concern | Call |
|---|---|
| Write | A successful `data.set` with `{ userId, count }` writes **per-key variable IO docs** (binding store) **and** keeps the usual **step output** blob (history/UI/editor). Same shared IO path (`StepIoService`). |
| Value | Rendered value of that key; nested value under a key stays one value. Step output remains the whole `with` object for the step record. |
| Id | Stable function of workflow execution + **scope** + variable name. Reassignment overwrites **within that scope**. |
| Read | `variables.<key>` → resolve by scope chain (see below) → LRU / pending / ES. |
| Payloads | Never on workflow / synthetic branch docs — only `varName → ioId` in the directory. |
| Key directory | Scoped map **`varName → ioId`** — see below. Answers “what exists?” and supplies ids for `readBatch`. Payloads still not here. |
| Invalid `with` | Array / null / primitive fails the step; writes no variable documents; does not update the key directory. |
| Resume | Key directory from workflow `state.variables` + active **synthetic branch** step `state.variables`; values from variable IO docs. |

## Scope (decided)

Every binding is addressed under an **execution scope**. Ids include that scope; they are not only `workflowExecutionId + variableName`.

| Scope | What it is |
|---|---|
| **Main** | The run’s root / sequential scope (outside a parallel branch). |
| **Branch** | A parallel branch; scope token reuses parallel **`nodeId` + `scopeId`** (same family as step IO accessibility), not a free-form display name alone. |

### Rules

1. **Write is always local to the current scope.** A `data.set` inside a branch writes `scope=branch` documents only. It must **not** mutate main-scope documents for the same key (no overwrite of main).
2. **Read falls through.** In a branch, resolve `variables.<key>` in the branch scope first; if missing, read from **main**. Branch can see main; it cannot change main.
3. **Siblings are isolated.** Branch A does not see branch B’s keys (no cross-branch fallthrough).
4. **`foreach` stays in the same scope** (usually main, or whichever scope the loop runs in). Same key across iterations overwrites that scope’s document — intended.
5. **Branch bindings die with the branch (strict lexical).** After join, main does **not** merge branch `data.set` keys. Later main-scope steps only see main-scope writes (plus whatever an explicit handoff may add later — out of scope for #20660). This **breaks** today’s post-join leak; that is intentional.

Mental model: nested lexical scope — **write-local, read-parent; never write-through to parent; no silent promote on join.**

If a branch `data.set`s a key that already exists on main, that **shadows** (decided — not reject): a **branch-local** binding only. In the branch, reads see the branch value. Main’s document is untouched; main (and post-join) still see the main value. Shadow is not “main can read the branch write.”

```
main:     variables.x → id(run, main, x)
branch-a: write x    → id(run, branch-a, x)   # does not touch main
branch-a: read x     → branch-a hit, else main
branch-b: read x     → branch-b miss → main (not branch-a)
```

## Key directory (decided)

Durable scoped map **`varName → ioId`** so bare `variables`, dynamic access, and resume know what exists and which IO docs to fetch. **Payloads stay on IO** — the map holds ids only.

Because ids are a pure function of run + scope + name and reassignment **overwrites the same id**, the map entry for a key is stable: a later `data.set` of the same name does not change the ioId, only the IO document’s value. The map is still required as a directory (presence + ready ids for `readBatch`), not as a drifting pointer table.

| Scope | Where the map lives |
|---|---|
| **Main** | Workflow execution doc — unindexed **`state.variables`**: `{ [varName]: ioId }`. |
| **Branch** | **Synthetic parallel-branch step execution** (foreach-iteration pattern) — that doc’s **`state.variables`**: `{ [varName]: ioId }`. Not on the shared parallel step doc. |

### Synthetic branch step docs (decided — accepted)

Today parallel has **no** per-branch container step execution (only `ParallelStepState.branches[]` on the one parallel step + body-node step docs). Putting every branch’s directory on the parallel step would mean **concurrent updates to one ES doc**.

**Call:** add synthetic step executions per started branch, same idea as `enter-foreach-iteration` / `foreach-iteration`:

- Create/start when the branch starts (`startStep` on an enter-parallel-branch-style node, or equivalent).
- Own `state.variables` updated only by that branch’s `data.set`s → no sibling write contention.
- Lifecycle follows the branch (strict lexical: after join, main ignores these maps).
- **Implementation work (in scope):** graph node + runtime create/finish with branch lifecycle; wire `data.set` directory updates to that step exec; UI treatment of synthetic rows (foreach-iteration parity). Exact type/node name still a small fork below.

### Rules

1. Successful `data.set` on main → for each root key, set `workflow.state.variables[name] = ioId(run, main, name)` (add or keep; id unchanged on reassignment).
2. Successful `data.set` in a branch → set `branchSyntheticStep.state.variables[name] = ioId(run, branch, name)` on **that branch’s** synthetic doc only.
3. After join, main `variables` uses **only** the workflow map. Synthetic branch maps are not merged onto main.
4. Read planning: visible entries = current branch synthetic map (if any) then main map; prefer branch ioId if present else main ioId; payloads via `readBatch` / LRU.
5. Never store values in either map.

```
workflowExecution.state.variables:
  userId: "<ioId main userId>"
  count:  "<ioId main count>"

// synthetic step exec for branch-a
state.variables:
  count: "<ioId branch-a count>"    # shadow; main untouched

// synthetic step exec for branch-b
state.variables:
  status: "<ioId branch-b status>"
```

## Id space (decided: third IO kind)

Do **not** overload `input:<…>` / `output:<…>` (step or workflow sides). Variables are a **third kind** in the same executions IO stream — extend `ExecutionIoType` (and cache keys, `StepIoService` write/read, metrics) end-to-end, not only an id string convention.

Exact encoding (`variable:<…>` vs hashed id, etc.) is an implementation detail; the contract is: **pure, scoped, stable, overwrite only within scope**, typed as variable IO.

## Agreement with #20660 acceptance

| Criterion | Fit |
|---|---|
| Root keys stored as individual IO documents | Yes |
| `variables.<key>` = latest visible value | Yes (branch → main fallthrough) |
| Repeated key does not keep previous payload for merge | Yes (overwrite within scope; no merge history) |
| `foreach` does not retain one output object per iteration for `variables` | Yes |
| Parallel sibling keys invisible | Yes (branch scopes; no sibling fallthrough) |
| Branch cannot overwrite main; can read main | Yes (write-local / read-parent) |
| Invalid `with` writes nothing | Yes |
| Resume from variable IO docs, not all `data.set` outputs | Yes |

## Divergence from the issue text

| Issue text | Proposed |
|---|---|
| Later `data.set` of the same key writes a **new** document; execution keeps current id per key | **Same id**, overwrite; directory is `varName → ioId` (stable id, not a new pointer each write) |
| “Not … updating an IO document in place” | In-place overwrite via existing create-or-update is the intended durable semantics for latest value |
| Address “separate from input/output” | Keep that; add an explicit variable type/prefix |

## Gaps / open questions

Scope rules (write-local / read-parent / sibling isolation) are decided. These are still open.

### Post-join visibility (decided: strict lexical)

**Today:** after a parallel join (and inside a **later** fan-out), main merges branch `data.set` writes — last-wins. Integration tests assert earlier fan-out branch variables stay visible (`parallel.test.ts`). Sibling isolation applies only while concurrent in the **same** fan-out.

**Call:** branch bindings **die with the branch**. No automatic merge onto main after join. Only main-scope writes define post-join `variables`. Explicit join promote (if ever needed) is a separate feature, not the default.

**Why (how engines usually do this):** during parallel, locals are per-branch; when the branch ends they are discarded; the parent only gets values via **explicit handoff** (return / output mapping / result path). Silent “every branch `set` becomes global `variables`” is the shared-mutable-global footgun (Camunda execution-local + mappings, Step Functions Parallel → outputs array, Temporal parent assigns from results, Airflow/Argo pull by reference).

**Cost:** update `parallel.test.ts` and any product expectation of post-join branch var leak. Dual-read may preserve old merge behavior for legacy runs only.

### Other real gaps

1. **Editor parity** — `getVariablesSchema` merges predecessor `with` keys with **no** parallel isolation; runtime will disagree until that learns scopes/shadowing.
2. **Unclear from code** — Whether nested parallel is a real authoring case; whether any API returns a run-level “current variables” snapshot (appears not — UI shows per-step `data.set` output).

### Read planning wiring (decided)

Replace “any `variables` mention → fetch every `data.set` output” with a planner that ends in `readBatch` of variable IO ids.

1. **Extract** — Static `variables.foo` → need key `foo`. Bare `variables` / `variables | json` / `variables[…]` → all visible keys from the directory.
2. **Resolve ids** — Branch synthetic `state.variables`, then workflow main map; branch ioId if present else main (fallthrough).
3. **Fetch** — `readBatch` those variable refs into the node snapshot; build `variables` from that batch. Stop `computeVariables()` merge of all `data.set` outputs on **new** runs.
4. **Hook** — Same place as today’s rehydration (`prepareContext` / `resolveRehydrationTargets`).
5. **Legacy** — No directory → keep boolean + merge (backward compatibility).

**Done when:** a node that only references `variables.foo` loads that binding (with fallthrough), not full `data.set` history; bare `variables` loads exactly the visible directory entries.

### Dual write (decided)

Keep **both**:

- Per-key **variable** IO docs — source of truth for `variables.*` at runtime.
- **`data.set` step output** — history, execution UI, editor/`with` schemas.

Do not drop the step blob when adding variable docs.

### Pinning cutover (decided)

Stop the special **pin** of `data.set` step outputs outside the LRU that exists for the merge. Runtime `variables` loads variable IO (subject to normal LRU admit/evict). Step output may still be written for history/UI but is not kept resident for `getVariables()` on **new** runs.

### Field names (decided)

- Workflow execution: add source-only **`state`**, directory at **`state.variables`** (`varName → ioId` for main).
- Synthetic parallel-branch step: **`state.variables`** on that step execution (`varName → ioId` for the branch).
- Not on the shared parallel step doc; not a top-level `variableKeys` field.

### Shadow vs reject (decided: shadow)

Branch write of a key that exists on main is allowed. It creates a branch-scoped IO doc + directory entry. It does **not** error, and it does **not** change what main reads.

### Scope token encoding (decided)

- Branch scope id = parallel **`nodeId` + `scopeId`** (reuse existing parallel-branch helpers / same idea as step IO `contextId` lineage); ties the synthetic branch step + variable IO ids.
- Nested fan-outs: each started branch gets its own synthetic step + `state.variables` map.
- `on_failure` / `foreach` / `if` / retry frames are **not** variable scopes — writes go to the enclosing main or branch scope. (Foreach iterations already have synthetic docs; variable scope remains enclosing unless product later opts in.)
- Exact string encoding inside ioIds is implementation detail; token source is decided.

### Backward compatibility (decided)

Keep the previous approaches working for runs that predate variable IO / the directory:

- **New runs** (directory present): values from variable IO; planning from `varName → ioId` maps; no merge-of-all-`data.set` for `variables`.
- **Legacy runs** (no directory / no variable docs): fall back to today’s path — load `data.set` step outputs and merge (including whatever pinning that path still needs for those runs only).
- Mid-branch resume on new runs: that branch’s **synthetic step** (and its `state.variables`) must be loaded before planning.
- No require-migrate-all-open-executions; dual-read by capability, not a one-shot rewrite.

## Open forks (summary)

1. **Telemetry / size** attribution for variable docs vs step IO (third kind should make this separable).
2. **Exact synthetic step type / graph node name** for parallel branches (`parallel-branch` vs `enter-parallel-branch`, UI labeling) — approach accepted; naming only.

## Related

- #20658 — epic
- #19232 — step metadata vs IO split
- #20369 — executions IO data client
- #20052 — do not load every previous step output (`data.set` merge was the holdout)
- `docs/explore_workflow_io_21206.md` — workflow-level input/output on the same stream (different id kind)
- `docs/rfc_step_io.md` — StepIoService / LRU contract
