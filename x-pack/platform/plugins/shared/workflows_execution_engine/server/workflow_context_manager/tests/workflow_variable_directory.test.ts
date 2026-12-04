/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  hasVariableDirectory,
  upsertVariableDirectoryEntries,
} from '../workflow_variable_directory';

describe('workflow variable directory', () => {
  it('adds names without storing payloads', () => {
    const directory = upsertVariableDirectoryEntries(undefined, [
      { name: 'userId', ioId: 'variable:run-1:main:userId' },
      { name: 'count', ioId: 'variable:run-1:main:count' },
    ]);

    expect(directory).toEqual({
      userId: 'variable:run-1:main:userId',
      count: 'variable:run-1:main:count',
    });
    expect(Object.values(directory).every((ioId) => typeof ioId === 'string')).toBe(true);
  });

  it('keeps the same ioId when a name is reassigned', () => {
    const ioId = 'variable:run-1:main:count';
    const first = upsertVariableDirectoryEntries(undefined, [{ name: 'count', ioId }]);
    const second = upsertVariableDirectoryEntries(first, [{ name: 'count', ioId }]);

    expect(second.count).toBe(ioId);
    expect(second).toEqual(first);
  });

  it('does not mutate the previous directory object', () => {
    const previous = { userId: 'variable:run-1:main:userId' };
    const next = upsertVariableDirectoryEntries(previous, [
      { name: 'count', ioId: 'variable:run-1:main:count' },
    ]);

    expect(previous).toEqual({ userId: 'variable:run-1:main:userId' });
    expect(next).toEqual({
      userId: 'variable:run-1:main:userId',
      count: 'variable:run-1:main:count',
    });
  });

  it('detects whether a directory is present', () => {
    expect(hasVariableDirectory(undefined)).toBe(false);
    expect(hasVariableDirectory({})).toBe(false);
    expect(hasVariableDirectory({ variables: {} })).toBe(true);
    expect(hasVariableDirectory({ variables: { userId: 'variable:run-1:main:userId' } })).toBe(
      true
    );
  });
});
