/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { parseExecutionIoId, parseVariableStorageId } from '@kbn/workflows/server';
import type { VariablesReference } from './extract_referenced_step_ids';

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
): state is { variables: WorkflowVariableDirectory } {
  return state?.variables !== undefined;
}

/**
 * Builds a Step IO read ref from a directory ioId (`variable:…`).
 * Returns undefined when the id is not a parseable variable document id.
 */
export function variableStepIoRefFromDirectoryId(ioId: string):
  | {
      executionId: string;
      contextId: string;
      type: 'variable';
    }
  | undefined {
  const parsed = parseExecutionIoId(ioId);
  if (!parsed || parsed.type !== 'variable') {
    return undefined;
  }
  const storage = parseVariableStorageId(parsed.executionId);
  if (!storage) {
    return undefined;
  }
  return {
    executionId: parsed.executionId,
    contextId: `${storage.scope}:${storage.name}`,
    type: 'variable',
  };
}

/** Names to fetch for a variables reference against a directory. */
export function variableNamesForReference(
  reference: VariablesReference,
  directory: WorkflowVariableDirectory
): string[] {
  if (reference === false) {
    return [];
  }
  if ('all' in reference) {
    return Object.keys(directory);
  }
  return [...reference.keys].filter((name) => directory[name] !== undefined);
}

/** Unions two variables references; either side requesting all wins. */
export function combineVariablesReferences(
  a: VariablesReference,
  b: VariablesReference | undefined
): VariablesReference {
  if (b === undefined || b === false) {
    return a;
  }
  if (a === false) {
    return b;
  }
  if ('all' in a || 'all' in b) {
    return { all: true };
  }
  return { keys: new Set([...a.keys, ...b.keys]) };
}
