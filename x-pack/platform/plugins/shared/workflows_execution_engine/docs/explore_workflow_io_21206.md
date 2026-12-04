# Explore: Workflow input/output on the executions IO stream

**Issue:** [elastic/security-team#21206](https://github.com/elastic/security-team/issues/21206)  
**Date:** 2026-12-04  
**Status:** Exploration (no implementation)

Goal: store workflow-level input and output on the same executions IO stream as step payloads (`input:<workflowExecutionId>` / `output:<workflowExecutionId>`). The execution document becomes metadata-only for those payloads. Resume input stays on the execution document (out of scope; #20369).

**Decision:** Workflow input/output uses the **same path as step IO** — `StepIoService.write` / `readBatch` / `flush`, shared pending queue, **shared LRU** (same admit/evict rules as step payloads), store-IO-before-docs. No parallel workflow IO service, no pin-forever, no residency bypass.

Path prefixes:

- `engine/` → `x-pack/platform/plugins/shared/workflows_execution_engine/server`
- `mgmt/` → `x-pack/platform/plugins/shared/workflows_management`

---

## Verdict

Storage, id scheme, and most of the read client are ready. The gap is wiring workflow payloads through `StepIoService`, stopping persistence on the execution `context`, and making readers hydrate from IO. Do not invent a second stream, id format, or flush path.

---

## What already exists

### Addressing and client

- `executionIoId(type, executionId)` → `input:<id>` / `output:<id>` (`@kbn/workflows/server/execution_io_id.ts`). `ExecutionIoType` is only `'input' | 'output'`.
- Step execution ids are SHA-256 hex; workflow ids are UUIDv4 — no collision in the shared id space.
- Data stream: `.workflows-executions-io-data-stream`. Doc shape `{ id, executionId, type, size, value, @timestamp }` with `value` unmapped (`dynamic: false`).
- `ExecutionsIoClient.getByIds` / `bulkCreate` (`engine/repositories/.../executions_io/`):
  - `getByIds` checks newest backing indexes, then the data stream, then legacy plain indexes.
  - Legacy fallback already maps workflow docs via `context.inputs` / `context.output` (and step docs via `input` / `output`).
  - `bulkCreate` uses `create`; on id conflict it script-updates `value` and `size`.
- Tests already cover workflow-shaped ids (`input:run-1` / `output:run-1`).

### Pointers

- `withExecutionIoIds` derives `inputId` / `outputId` from any execution id; stored pointer values are not authoritative.
- Today `stampExecutionIoIds: true` is only on the **step** client, not the workflow execution client.

### Shared IO path (steps today; workflow must use this)

- `StepIoService`: sync `write({ executionId, contextId, type, value, sizeBytes? })` → pending + LRU (admit rules) → `flush` → stream.
- Callers supply `executionId` (storage id) and `contextId` (accessibility / LRU key). Service does not invent `contextId`.
- Read order: pending write → stamped cache → `getByIds`.
- Store-IO-before-docs ordering; flush failure fails the run.
- Step docs keep sizes (and derived ids on read); payloads never on the step document.
- Management hydrates via `hydrateExecutionIo` when `includeInput` / `includeOutput` is set.

For workflow IO:

- `executionId` = workflow execution id (durable doc id → `input:<runId>` / `output:<runId>`).
- `contextId` = a stable accessibility key for the run (natural choice: the workflow execution id itself, since there is one input/output per run and no loop lineage).

---

## Where workflow IO still lives

| Concern | Today |
|---|---|
| Inputs | `workflowExecution.context.inputs` at create (~7 paths via `createWorkflowExecution` / `bulkCreateWorkflowExecutions`) |
| Output | `setWorkflowOutputs()` merges into `context.output`; terminal `saveState()` rebuilds whole `context` via `buildWorkflowContext()` |
| Runtime reads | `buildWorkflowRenderContext` reads `context.inputs` / `context.output` synchronously every render |
| Resume input | Stays on the execution document (explicitly out of scope) |
| Error | Top-level `error` stays on the execution doc (IO types have no error type) |

Notes:

- `context` is source-only (not indexed); partial updates cannot delete keys.
- `WorkflowOutputStepImpl` also `finishStep(outputValues)`, so the same payload is already stored as that step’s `output:<stepExecId>` doc. Workflow-level `output:<runId>` is an extra identity for the run, not a new meaning.
- Terminal `saveState` currently rewrites stored inputs as **defaults-applied**, so create-time (raw) and finish-time (with defaults) already disagree.

### API / consumers

- `get_workflow_execution` returns the doc’s whole `context`. `includeInput` / `includeOutput` only affect **step** payloads today.
- List endpoint already omits `context`.
- UI: `workflow_pseudo_step_context.ts`, `build_replay_inputs_from_execution_context.ts`.
- Engine: `readChildExecutionOutput` (sync sub-workflow + await-executions; await path may lack IO client).
- External readers via `management.getWorkflowExecution` (often `omitStepExecutions: true` only): context_engine workflow verifier; nightshift clients; significant_events onboarding client.

---

## Reuse vs change

### Reusable as-is

- Id scheme, data stream, mappings.
- `ExecutionsIoClient` including overwrite-on-conflict and legacy workflow-doc fallback.
- **`StepIoService` write / readBatch / flush / LRU** — workflow uses this, not a fork.
- Store-IO-first ordering and persist failure handling.
- Hydration pattern from `hydrate_execution_io.ts`.

### Must change

- **Write path** — `setWorkflowOutputs` (and input at the chosen write moment) call `StepIoService.write` with workflow `executionId` + stable `contextId`.
- **Runtime reads** — `buildWorkflowRenderContext` (or the setup that feeds it) loads workflow input/output via `readBatch`, same as steps load into a snapshot before use — not by assuming payloads on the execution doc.
- **Stop persisting** `context.inputs` / `context.output` in `saveState()` / `flushWorkflowDoc` (guard similar to `upsertStep` rejecting payloads).
- **Load on start/resume** — empty `StepIoService` cache after a new task; `readBatch` pulls from stream (legacy fallback still covers old docs).
- **Readers** — management detail response, `readChildExecutionOutput`, possibly response types.
- **Telemetry** — workflow payloads go through the same size/metrics path; decide whether to attribute them separately from step stats if labels collide on execution id.
- **Legacy fallback gaps** — `EXECUTION_IO_FALLBACK_INDEXES` lists plain indexes only; older workflow docs in `.workflows-executions-data-stream` may not be found via the IO client.
- **Docs** — `rfc_step_io.md` still says workflow input/output stay on the execution document.

### LRU (decided)

Workflow input and output enter the **same byte-bounded LRU** as step IO, keyed by `type` + `contextId` (for the run: `input:<runId>` / `output:<runId>` cache keys), stamped with `executionId`. Admit/evict/`minPayloadSize` / `maxCacheSize` apply unchanged.

- A fitting workflow input or output stays in the cache after write / `readBatch` refill, same as step payloads (`entryFitsCache` today applies to both types).
- Over-budget or non-admitted values are still returned for the current `readBatch`, then leave the cache the same way steps do.
- After resume, the service starts empty; `readBatch` refills from the stream and re-admits under the same rules.
- Render/setup must tolerate a cache miss (fetch), not assume workflow input is permanently hot.

---

## Ordered work items

### Must

1. **Input write onto the stream** — prefer creation-time durable write (all ~7 create paths) so skipped/blocked/failed-before-start runs still have an input doc; engine then treats it as already-stored and loads via `readBatch`. If create cannot own a `StepIoService`, use `ExecutionsIoClient.bulkCreate` with the same id/doc shape the service would flush (same stream contract). Stop writing `context.inputs` on the execution doc.
2. **Engine load** — on start/resume (and before render as needed), `readBatch([{ executionId: runId, contextId: runId, type: 'input' }])` (and output when set). Hits refill the shared LRU under normal admit rules; misses fetch from the stream. Fallback to legacy `context.inputs` remains in the client.
3. **Output write** — `setWorkflowOutputs()` → `StepIoService.write({ executionId: runId, contextId: runId, type: 'output', value })` so it rides the same flush / store-IO-first path as steps.
4. **Strip** `context.inputs` / `context.output` from terminal `saveState` context rebuild and `flushWorkflowDoc`.
5. **Readers** — hydrate workflow `context.inputs` / `context.output` in `getWorkflowExecution`; fix `readChildExecutionOutput` (and await-executions) to prefer IO.
6. **Tests** — client/hydrate unit tests; `workflow_output` / `workflow_fail` integration; resume-sees-inputs; missing payload leaves field unset; update storms do not rewrite payloads onto the execution doc; workflow write/read goes through `StepIoService` (flush ordering / failure).

### Should

- Stamp derived `inputId` / `outputId` on workflow docs (`stampExecutionIoIds` for workflow client) plus `inputSize` / `outputSize`.
- Clarify telemetry attribution so workflow IO sizes are distinguishable from step IO if needed.
- Extend legacy IO fallback to data-stream storage mode if needed.
- Confirm whether `workflow.output` / workflow input hit the same size-cap enforcement as steps.

### Later

- Dedupe workflow.output step IO doc vs run-level output doc.
- Move large `context.event` (e.g. alert payloads) to IO — same class of problem, out of scope.
- Retention alignment: IO stream has `dataRetention` (~90d); plain execution docs may not expire → older runs keep metadata but lose inputs (breaks replay); steps already behave this way.

---

## Design forks

| Fork | Options | Call |
|---|---|---|
| Service shape | Parallel helper vs `StepIoService` | **Decided: `StepIoService`.** Same write / readBatch / flush. |
| LRU | Bypass / pin vs shared cache | **Decided: shared LRU.** Same admit/evict as step IO; no pin-forever. |
| When to write input | Creation time vs engine start | **Lean: creation time** (same stream doc shape), so non-started runs keep identity. Engine uses `readBatch` / `write` thereafter. |
| API contract | Always hydrate vs gate on `includeInput`/`includeOutput` | **Lean: always hydrate** on detail to keep ~6 plugin consumers working. Gating silently breaks callers that only pass `omitStepExecutions`. Tradeoff: mget on a polled endpoint. |
| Which inputs value is stored | Raw submit-time vs defaults-applied after `saveState` | **Lean: raw submit-time** (identity of the run). Today both meanings already exist; pick before coding. |
| Pointers on execution doc | Derive only vs also store ids/sizes | Optional; derive via `withExecutionIoIds` is enough for correctness. |

---

## Acceptance mapping

| Criterion | How |
|---|---|
| Stream store at `input:` / `output:` + run id | `executionIoId` + `StepIoService` flush / create-time `bulkCreate` |
| Execution doc metadata only for those payloads | Strip from create / `saveState` / flush |
| Resume still sees submitted inputs | `readBatch` (or legacy context) into render context |
| Missing payload → field unset | Same as step hydrate |
| Resume input unchanged | Do not touch |
| Same path as steps | `StepIoService.write` / `readBatch` / `flush` / shared LRU |

---

## Related docs

- `docs/rfc_step_io.md` — step IO contract (still claims workflow IO stays on the execution document; update when implementing).
- `docs/rfc_step_memory_limits.md` / `docs/step_size_limits_enforcement_and_observability.md` — size / memory adjacent.
