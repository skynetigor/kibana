/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { StackFrame } from '@kbn/workflows';
import { MAIN_VARIABLE_SCOPE } from '@kbn/workflows/server';
import { getParallelBranchScopes } from './parallel_branch_scope';
import type { WorkflowExecutionState } from './workflow_execution_state';
import type { WorkflowVariableDirectory } from './workflow_variable_directory';
import type { ParallelBranchState, ParallelStepState } from '../step/parallel_step/types';

/** An enter-parallel scope on the stack with the owning parallel step id. */
export interface ParallelEnterScopeRef {
  nodeId: string;
  stepId: string;
  scopeId: string;
}

/**
 * Lists every `enter-parallel` scope on the stack (outermost first), pairing each
 * with the frame `stepId` (the parallel step) so synthetic branch docs can be found.
 */
export function listParallelEnterScopes(
  stackFrames: readonly StackFrame[]
): ParallelEnterScopeRef[] {
  const scopes: ParallelEnterScopeRef[] = [];
  for (const frame of stackFrames) {
    for (const scope of frame.nestedScopes) {
      if (scope.nodeType === 'enter-parallel' && scope.scopeId !== undefined) {
        scopes.push({
          nodeId: scope.nodeId,
          stepId: frame.stepId,
          scopeId: scope.scopeId,
        });
      }
    }
  }
  return scopes;
}

/**
 * Scope token for variable IO ids: `main`, or the full parallel branch lineage
 * (`fanOut:branch[/fanOut:branch…]`) so nested fan-outs do not collide.
 */
export function buildVariableScopeToken(stackFrames: readonly StackFrame[]): string {
  const branches = getParallelBranchScopes(stackFrames);
  if (branches.length === 0) {
    return MAIN_VARIABLE_SCOPE;
  }
  return branches.map((branch) => `${branch.fanOut}:${branch.branch}`).join('/');
}

/** Reads `syntheticStepExecutionId` for one parallel branch from the parallel step state. */
export function resolveBranchSyntheticStepExecutionId(
  state: WorkflowExecutionState,
  stackFrames: readonly StackFrame[],
  enter: ParallelEnterScopeRef
): string | undefined {
  const parallelExec = state.getLatestStepExecution(enter.stepId, stackFrames);
  const parallelState = parallelExec?.state as ParallelStepState | undefined;
  const branch = parallelState?.branches?.[Number(enter.scopeId)] as
    | ParallelBranchState
    | undefined;
  return branch?.syntheticStepExecutionId;
}

/**
 * Visible `varName → ioId` map for the current stack: main, then each ancestor
 * branch directory outermost-first (inner shadows outer / main).
 */
export function resolveVisibleVariableDirectory(
  state: WorkflowExecutionState,
  stackFrames: readonly StackFrame[]
): WorkflowVariableDirectory | undefined {
  const workflowState = state.getWorkflowExecution().state;
  if (workflowState?.variables === undefined) {
    return undefined;
  }

  let directory: WorkflowVariableDirectory = { ...workflowState.variables };
  for (const enter of listParallelEnterScopes(stackFrames)) {
    const syntheticId = resolveBranchSyntheticStepExecutionId(state, stackFrames, enter);
    if (syntheticId) {
      const synthetic = state.getStepExecution(syntheticId);
      const branchState = synthetic?.state as { variables?: WorkflowVariableDirectory } | undefined;
      const branchDirectory = branchState?.variables;
      if (branchDirectory) {
        directory = { ...directory, ...branchDirectory };
      }
    }
  }
  return directory;
}
