/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import agent from 'elastic-apm-node';
import type { ExecutionStatus } from '@kbn/workflows';
import { isTerminalStatus } from '@kbn/workflows';
import { setCurrentTransaction } from '../workflow_context_manager/apm_internal';

const ZERO_TRACE_ID = '00000000000000000000000000000000';

interface RecordedTransaction extends agent.Transaction {
  sampled?: boolean;
  ended?: boolean;
}

/**
 * Open workflow transactions, keyed by execution id. One Kibana process holds
 * the transaction from scheduling until a terminal status. Task Manager links
 * each later task by the traceparent stored here.
 */
const openWorkflowTransactions = new Map<string, RecordedTransaction>();

function isRecorded(transaction: agent.Transaction): transaction is RecordedTransaction {
  const recorded = transaction as RecordedTransaction;
  const traceId = recorded.ids?.['trace.id'];
  return recorded.sampled !== false && typeof traceId === 'string' && traceId !== ZERO_TRACE_ID;
}

function outcomeForStatus(status: ExecutionStatus | string): 'success' | 'failure' | 'unknown' {
  if (status === 'completed') {
    return 'success';
  }
  if (status === 'skipped') {
    return 'unknown';
  }
  return 'failure';
}

/**
 * Opens the workflow transaction when an execution is scheduled. The transaction
 * stays open until {@link endWorkflowTrace}. Returns the traceparent tasks must
 * carry so they join this trace. No-op when the APM agent is not recording.
 */
export function beginWorkflowTrace(execution: {
  id?: string;
  workflowId?: string;
  spaceId?: string;
}): string | undefined {
  const executionId = execution.id;
  const workflowId = execution.workflowId;
  if (!executionId || !workflowId) {
    return undefined;
  }
  const existing = openWorkflowTransactions.get(executionId);
  if (existing && !existing.ended) {
    return existing.traceparent;
  }

  const previous = agent.currentTransaction;
  const transaction = agent.startTransaction(`Workflow ${workflowId}`, 'workflow');
  if (!isRecorded(transaction)) {
    return undefined;
  }

  transaction.setLabel('workflow_id', workflowId);
  transaction.setLabel('workflow_execution_id', executionId);
  if (execution.spaceId) {
    transaction.setLabel('space_id', execution.spaceId);
  }
  openWorkflowTransactions.set(executionId, transaction);
  // startTransaction makes this the current transaction. Put the caller's
  // transaction back so an HTTP request that scheduled the run keeps its own.
  if (previous && previous !== transaction) {
    setCurrentTransaction(agent, previous);
  }
  return transaction.traceparent;
}

/** Traceparent of the open workflow transaction, if this process still holds it. */
export function workflowTraceparent(executionId: string | undefined): string | undefined {
  if (!executionId) {
    return undefined;
  }
  const transaction = openWorkflowTransactions.get(executionId);
  if (!transaction || transaction.ended) {
    return undefined;
  }
  return transaction.traceparent;
}

/**
 * Marks the moment the execution leaves the queue and starts running, as a span
 * on the workflow transaction rather than on the task that happens to run it.
 */
export function markWorkflowStarted(executionId: string | undefined): void {
  if (!executionId) {
    return;
  }
  const transaction = openWorkflowTransactions.get(executionId);
  if (!transaction || transaction.ended) {
    return;
  }
  const span = transaction.startSpan('workflow started', 'workflow', 'start', null, {
    childOf: transaction,
  });
  span?.end();
}

/** Ends the workflow transaction when the execution reaches a terminal status. */
export function endWorkflowTrace(
  executionId: string | undefined,
  outcome: 'success' | 'failure' | 'unknown'
): void {
  if (!executionId) {
    return;
  }
  const transaction = openWorkflowTransactions.get(executionId);
  if (!transaction || transaction.ended) {
    openWorkflowTransactions.delete(executionId);
    return;
  }
  openWorkflowTransactions.delete(executionId);
  transaction.setOutcome(outcome);
  transaction.end(outcome === 'success' ? 'success' : outcome === 'unknown' ? 'skipped' : 'error');
}

/** Opens a trace for a new execution and closes it immediately when already terminal. */
export function openWorkflowTrace(execution: {
  id?: string;
  workflowId?: string;
  spaceId?: string;
  status?: ExecutionStatus | string;
}): void {
  beginWorkflowTrace(execution);
  if (execution.id && execution.status && isTerminalStatus(execution.status as ExecutionStatus)) {
    endWorkflowTrace(execution.id, outcomeForStatus(execution.status));
  }
}

/**
 * Runs `fn` with the workflow transaction current, so spans opened inside it
 * belong to the workflow rather than to whichever task transaction is active.
 */
export async function runInWorkflowTrace<T>(
  executionId: string | undefined,
  fn: () => Promise<T>
): Promise<T> {
  const transaction = executionId ? openWorkflowTransactions.get(executionId) : undefined;
  if (!transaction || transaction.ended) {
    return fn();
  }
  const previous = agent.currentTransaction;
  setCurrentTransaction(agent, transaction);
  try {
    return await fn();
  } finally {
    if (previous && previous !== transaction) {
      setCurrentTransaction(agent, previous);
    }
  }
}
