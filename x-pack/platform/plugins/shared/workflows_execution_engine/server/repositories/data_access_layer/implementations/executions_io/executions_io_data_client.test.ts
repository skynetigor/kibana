/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { elasticsearchServiceMock } from '@kbn/core/server/mocks';
import { loggerMock } from '@kbn/logging-mocks';

import { ExecutionsIoDataClient } from './executions_io_data_client';
import type { EsExecutionIo } from './types';
import { WORKFLOWS_STEP_EXECUTIONS_INDEX } from '../../constants/execution_indexes';
import type { DataClient, GetExecutionsByIdsResponse } from '../../types';

describe('ExecutionsIoDataClient', () => {
  const logger = loggerMock.create();
  let streamClient: { getByIds: jest.Mock; bulk: jest.Mock };
  let esClient: ReturnType<typeof elasticsearchServiceMock.createElasticsearchClient>;
  let client: ExecutionsIoDataClient;

  beforeEach(() => {
    logger.warn.mockClear();
    streamClient = {
      getByIds: jest.fn(async (ids: string[]) => ({ items: [], missing: ids })),
      bulk: jest.fn().mockResolvedValue({ items: [], errors: false }),
    };
    esClient = elasticsearchServiceMock.createElasticsearchClient();
    client = new ExecutionsIoDataClient({
      streamClient: streamClient as unknown as Pick<DataClient<EsExecutionIo>, 'getByIds' | 'bulk'>,
      esClient,
      logger,
    });
  });

  it('returns an empty result without reading the stream or legacy indexes', async () => {
    await expect(client.getByIds([])).resolves.toEqual({ items: [], missing: [] });
    expect(streamClient.getByIds).not.toHaveBeenCalled();
    expect(esClient.mget).not.toHaveBeenCalled();
  });

  it('returns stream hits and normalizes missing size and executionId', async () => {
    streamClient.getByIds.mockResolvedValue({
      items: [
        {
          document: {
            id: 'input:step-1',
            type: 'input',
            value: { a: 1 },
            '@timestamp': '2026-01-01T00:00:00.000Z',
          } as EsExecutionIo,
          index: '.ds-io-000002',
          seqNo: 3,
          primaryTerm: 1,
        },
      ],
      missing: [],
    } satisfies GetExecutionsByIdsResponse<EsExecutionIo>);

    const result = await client.getByIds(['input:step-1']);

    expect(streamClient.getByIds).toHaveBeenCalledWith(['input:step-1'], undefined);
    expect(esClient.mget).not.toHaveBeenCalled();
    expect(result.missing).toEqual([]);
    expect(result.items[0]?.document).toEqual({
      id: 'input:step-1',
      executionId: 'step-1',
      type: 'input',
      value: { a: 1 },
      size: 0,
      '@timestamp': '2026-01-01T00:00:00.000Z',
    });
  });

  it('reads from plain step indexes when the stream misses', async () => {
    streamClient.getByIds.mockResolvedValue({
      items: [],
      missing: ['output:step-1'],
    });
    esClient.mget.mockResolvedValue({
      docs: [
        { _index: '.workflows-executions', _id: 'step-1', found: false },
        {
          _index: WORKFLOWS_STEP_EXECUTIONS_INDEX,
          _id: 'step-1',
          found: true,
          _source: { output: { b: 2 } },
          _seq_no: 7,
          _primary_term: 1,
        },
      ],
    } as never);

    const result = await client.getByIds(['output:step-1']);

    expect(esClient.mget).toHaveBeenCalled();
    expect(result.missing).toEqual([]);
    expect(result.items[0]?.document).toEqual({
      id: 'output:step-1',
      executionId: 'step-1',
      type: 'output',
      value: { b: 2 },
      '@timestamp': '',
    });
  });

  it('does not read variable payloads from legacy indexes', async () => {
    streamClient.getByIds.mockResolvedValue({
      items: [],
      missing: ['variable:run-1:main:foo'],
    });
    esClient.mget.mockResolvedValue({
      docs: [
        { _index: '.workflows-executions', _id: 'run-1:main:foo', found: false },
        {
          _index: WORKFLOWS_STEP_EXECUTIONS_INDEX,
          _id: 'run-1:main:foo',
          found: true,
          _source: { output: { shouldNotUse: true } },
        },
      ],
    } as never);

    const result = await client.getByIds(['variable:run-1:main:foo']);
    expect(result.items).toEqual([]);
    expect(result.missing).toEqual(['variable:run-1:main:foo']);
  });

  it('keeps stream hits when the plain-index read fails', async () => {
    streamClient.getByIds.mockResolvedValue({
      items: [
        {
          document: {
            id: 'input:step-1',
            executionId: 'step-1',
            type: 'input',
            value: { a: 1 },
            size: 4,
            '@timestamp': '2026-01-01T00:00:00.000Z',
          },
          index: '.ds-io-000002',
        },
      ],
      missing: ['output:step-2'],
    });
    esClient.mget.mockRejectedValue(new Error('index unavailable'));

    const result = await client.getByIds(['input:step-1', 'output:step-2']);
    expect(result.items).toHaveLength(1);
    expect(result.missing).toEqual(['output:step-2']);
    expect(logger.warn).toHaveBeenCalledWith(
      'Failed to read legacy execution IO: index unavailable'
    );
  });

  it('delegates bulk to the stream client', async () => {
    const request = {
      refresh: 'wait_for' as const,
      items: [
        {
          operation: 'upsert' as const,
          document: {
            id: 'input:step-1',
            executionId: 'step-1',
            type: 'input' as const,
            value: { a: 1 },
            size: 8,
            '@timestamp': '2026-01-01T00:00:00.000Z',
          },
        },
      ],
    };
    streamClient.bulk.mockResolvedValue({
      errors: false,
      items: [{ id: 'input:step-1', index: '.ds-io-000002', result: 'created' }],
    });

    await expect(client.bulk(request)).resolves.toEqual({
      errors: false,
      items: [{ id: 'input:step-1', index: '.ds-io-000002', result: 'created' }],
    });
    expect(streamClient.bulk).toHaveBeenCalledWith(request);
  });
});
