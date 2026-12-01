/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { ExecutionStatus } from '@kbn/workflows';
import {
  beginWorkflowTrace,
  endWorkflowTrace,
  markWorkflowStarted,
  openWorkflowTrace,
  runInWorkflowTrace,
  workflowTraceparent,
} from './workflow_trace';

const setCurrentTransaction = jest.fn();

jest.mock('../workflow_context_manager/apm_internal', () => ({
  setCurrentTransaction: (...args: unknown[]) => setCurrentTransaction(...args),
}));

function fakeTransaction(traceparent: string) {
  return {
    traceparent,
    sampled: true,
    ended: false,
    ids: { 'trace.id': 'ab'.repeat(16), 'transaction.id': 'cd'.repeat(8) },
    setLabel: jest.fn(),
    setOutcome: jest.fn(),
    end: jest.fn(function end(this: { ended: boolean }) {
      this.ended = true;
    }),
    startSpan: jest.fn(() => ({ end: jest.fn() })),
  };
}

const startTransaction = jest.fn();
let currentTransaction: unknown = null;

jest.mock('elastic-apm-node', () => ({
  get currentTransaction() {
    return currentTransaction;
  },
  startTransaction: (...args: unknown[]) => startTransaction(...args),
}));

describe('workflow trace', () => {
  beforeEach(() => {
    currentTransaction = null;
    setCurrentTransaction.mockReset();
    startTransaction.mockReset();
  });

  it('opens one transaction at schedule time and links tasks to its traceparent', () => {
    const transaction = fakeTransaction('00-workflow-trace');
    const requestTransaction = { type: 'request' };
    currentTransaction = requestTransaction;
    startTransaction.mockReturnValue(transaction);

    const traceparent = beginWorkflowTrace({
      id: 'exec-1',
      workflowId: 'wf-1',
      spaceId: 'default',
    });

    expect(startTransaction).toHaveBeenCalledWith('Workflow wf-1', 'workflow');
    expect(traceparent).toBe('00-workflow-trace');
    expect(workflowTraceparent('exec-1')).toBe('00-workflow-trace');
    expect(transaction.setLabel).toHaveBeenCalledWith('workflow_id', 'wf-1');
    expect(transaction.setLabel).toHaveBeenCalledWith('workflow_execution_id', 'exec-1');
    expect(setCurrentTransaction).toHaveBeenCalledWith(expect.anything(), requestTransaction);
    expect(transaction.end).not.toHaveBeenCalled();
  });

  it('marks workflow start as a span on the workflow transaction', () => {
    const transaction = fakeTransaction('00-workflow-trace');
    startTransaction.mockReturnValue(transaction);
    beginWorkflowTrace({ id: 'exec-2', workflowId: 'wf-2' });

    markWorkflowStarted('exec-2');

    expect(transaction.startSpan).toHaveBeenCalledWith(
      'workflow started',
      'workflow',
      'start',
      null,
      { childOf: transaction }
    );
  });

  it('ends the transaction when the execution reaches a terminal status', () => {
    const transaction = fakeTransaction('00-workflow-trace');
    startTransaction.mockReturnValue(transaction);
    beginWorkflowTrace({ id: 'exec-3', workflowId: 'wf-3' });

    endWorkflowTrace('exec-3', 'success');

    expect(transaction.setOutcome).toHaveBeenCalledWith('success');
    expect(transaction.end).toHaveBeenCalledWith('success');
    expect(workflowTraceparent('exec-3')).toBeUndefined();
  });

  it('closes a trace opened for an execution that is already terminal', () => {
    const transaction = fakeTransaction('00-workflow-trace');
    startTransaction.mockReturnValue(transaction);

    openWorkflowTrace({
      id: 'exec-4',
      workflowId: 'wf-4',
      status: ExecutionStatus.FAILED,
    });

    expect(transaction.end).toHaveBeenCalledWith('error');
  });

  it('runs work with the workflow transaction current and restores the previous one', async () => {
    const transaction = fakeTransaction('00-workflow-trace');
    const taskTransaction = { type: 'task-run' };
    startTransaction.mockReturnValue(transaction);
    beginWorkflowTrace({ id: 'exec-5', workflowId: 'wf-5' });
    setCurrentTransaction.mockClear();
    currentTransaction = taskTransaction;

    const result = await runInWorkflowTrace('exec-5', async () => {
      return 'done';
    });

    expect(result).toBe('done');
    expect(setCurrentTransaction).toHaveBeenNthCalledWith(1, expect.anything(), transaction);
    expect(setCurrentTransaction).toHaveBeenNthCalledWith(2, expect.anything(), taskTransaction);
  });

  it('does not keep a transaction the agent did not record', () => {
    startTransaction.mockReturnValue({
      ...fakeTransaction('00-zero'),
      sampled: false,
      ids: { 'trace.id': '00000000000000000000000000000000', 'transaction.id': '0' },
    });

    expect(beginWorkflowTrace({ id: 'exec-6', workflowId: 'wf-6' })).toBeUndefined();
    expect(workflowTraceparent('exec-6')).toBeUndefined();
  });
});
