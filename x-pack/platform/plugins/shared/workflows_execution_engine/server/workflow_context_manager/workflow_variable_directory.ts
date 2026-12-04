/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/** Main-scope (or branch) map of variable name → executions IO document id. */
export type WorkflowVariableDirectory = Record<string, string>;

/**
 * Unions variable directory entries. Reassignment of the same name keeps a stable ioId
 * when callers pass the same id again.
 */
export function upsertVariableDirectoryEntries(
  directory: WorkflowVariableDirectory | undefined,
  entries: ReadonlyArray<{ name: string; ioId: string }>
): WorkflowVariableDirectory {
  const next: WorkflowVariableDirectory = { ...directory };
  for (const { name, ioId } of entries) {
    next[name] = ioId;
  }
  return next;
}

/** True when the execution carries a variable directory (new-path runs). */
export function hasVariableDirectory(
  state: { variables?: WorkflowVariableDirectory } | undefined
): boolean {
  return state?.variables !== undefined;
}
