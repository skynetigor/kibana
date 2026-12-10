/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { estypes } from '@elastic/elasticsearch';
import type { ElasticsearchClient, Logger } from '@kbn/core/server';
import { type ExecutionIoType, parseExecutionIoId } from '@kbn/workflows/server';

import { EXECUTION_IO_FALLBACK_INDEXES } from './constants';
import type { EsExecutionIo } from './types';
import { WORKFLOWS_EXECUTIONS_INDEX } from '../../constants/execution_indexes';
import type {
  BulkRequestOptions,
  BulkResponse,
  DataClient,
  GetExecutionsByIdsOptions,
  GetExecutionsByIdsResponse,
} from '../../types';

export interface ExecutionsIoDataClientDeps {
  streamClient: Pick<DataClient<EsExecutionIo>, 'getByIds' | 'bulk'>;
  esClient: ElasticsearchClient;
  logger: Logger;
}

/** Optional `_source` filter for {@link ExecutionsIoClient.getByIds}. */
export type GetExecutionsIoByIdsOptions = GetExecutionsByIdsOptions<EsExecutionIo>;

/** Client for execution IO documents. */
export interface ExecutionsIoClient {
  getByIds(
    ids: string[],
    options?: GetExecutionsIoByIdsOptions
  ): Promise<GetExecutionsByIdsResponse<EsExecutionIo>>;
  bulk(request: BulkRequestOptions<EsExecutionIo>): Promise<BulkResponse>;
}

interface LegacyExecutionIoSource {
  input?: EsExecutionIo['value'];
  output?: EsExecutionIo['value'];
  context?: {
    inputs?: EsExecutionIo['value'];
    output?: EsExecutionIo['value'];
  };
}

type IoHit = GetExecutionsByIdsResponse<EsExecutionIo>['items'][number];

/**
 * Reads IO from the executions IO data stream via {@link DataStreamDataClient},
 * then from legacy plain workflow and step indexes. Writes go only to the IO
 * data stream via {@link bulk}.
 */
export class ExecutionsIoDataClient implements ExecutionsIoClient {
  private readonly streamClient: Pick<DataClient<EsExecutionIo>, 'getByIds' | 'bulk'>;
  private readonly esClient: ElasticsearchClient;
  private readonly logger: Logger;

  constructor(deps: ExecutionsIoDataClientDeps) {
    this.streamClient = deps.streamClient;
    this.esClient = deps.esClient;
    this.logger = deps.logger;
  }

  public async getByIds(
    ids: string[],
    options?: GetExecutionsIoByIdsOptions
  ): Promise<GetExecutionsByIdsResponse<EsExecutionIo>> {
    if (ids.length === 0) {
      return { items: [], missing: [] };
    }

    const response = await this.streamClient.getByIds(ids, options);
    const byId = new Map(
      response.items.map((item) => [item.document.id, normalizeIoHit(item)] as const)
    );
    const missingIds = ids.filter((id) => !byId.has(id));
    if (missingIds.length === 0) {
      return {
        items: ids.flatMap((id) => {
          const item = byId.get(id);
          return item ? [item] : [];
        }),
        missing: [],
      };
    }

    const sourceIncludes = options?.sourceIncludes?.map(String).filter((field) => field.length > 0);
    const fromLegacy = await this.readPlainIndexes(missingIds, sourceIncludes);
    for (const [id, item] of fromLegacy) {
      byId.set(id, item);
    }

    return {
      items: ids.flatMap((id) => {
        const item = byId.get(id);
        return item ? [item] : [];
      }),
      missing: ids.filter((id) => !byId.has(id)),
    };
  }

  public bulk(request: BulkRequestOptions<EsExecutionIo>): Promise<BulkResponse> {
    return this.streamClient.bulk(request);
  }

  /**
   * mget legacy plain workflow and step indexes by execution id.
   * Each execution is fetched with only the input and output fields that were requested.
   * A missing index or a failed request leaves those ids unresolved.
   */
  private async readPlainIndexes(
    ioIds: string[],
    sourceIncludes?: string[]
  ): Promise<Map<string, IoHit>> {
    const byId = new Map<string, IoHit>();
    const parsed = ioIds.flatMap((id) => {
      const parts = parseExecutionIoId(id);
      return parts ? [{ id, ...parts }] : [];
    });
    if (parsed.length === 0) {
      return byId;
    }

    const requestedTypes = new Map<string, Set<ExecutionIoType>>();
    for (const entry of parsed) {
      const types = requestedTypes.get(entry.executionId) ?? new Set<ExecutionIoType>();
      types.add(entry.type);
      requestedTypes.set(entry.executionId, types);
    }

    const lookups = [...requestedTypes.entries()].flatMap(([executionId, types]) =>
      EXECUTION_IO_FALLBACK_INDEXES.map((index) => ({
        executionId,
        index,
        sourceIncludes: sourceIncludesFor(index, types, sourceIncludes),
      }))
    );

    let response: estypes.MgetResponse<LegacyExecutionIoSource>;
    try {
      response = await this.esClient.mget<LegacyExecutionIoSource>({
        docs: lookups.map(({ executionId, index, sourceIncludes: legacyIncludes }) => ({
          _index: index,
          _id: executionId,
          _source: { includes: legacyIncludes },
        })),
      });
    } catch (error) {
      this.logger.warn(
        `Failed to read legacy execution IO: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return byId;
    }

    const hitsByExecutionId = new Map<string, FoundMgetDoc<LegacyExecutionIoSource>[]>();
    response.docs.forEach((doc, index) => {
      const executionId = lookups[index]?.executionId;
      if (!executionId || !isFoundMgetDoc(doc)) {
        return;
      }
      const hits = hitsByExecutionId.get(executionId) ?? [];
      hits.push(doc);
      hitsByExecutionId.set(executionId, hits);
    });

    for (const entry of parsed) {
      const hit = (hitsByExecutionId.get(entry.executionId) ?? []).find(
        (doc) => readLegacyIo(doc._index, doc._source, entry.type) !== undefined
      );
      if (hit) {
        byId.set(entry.id, {
          document: {
            id: entry.id,
            executionId: entry.executionId,
            type: entry.type,
            value: readLegacyIo(hit._index, hit._source, entry.type),
            '@timestamp': '',
          },
          index: hit._index,
          seqNo: hit._seq_no,
          primaryTerm: hit._primary_term,
        });
      }
    }

    return byId;
  }
}

/** Fills id-derived fields when the stream source omitted them. */
function normalizeIoHit(item: IoHit): IoHit {
  const parsed = parseExecutionIoId(item.document.id);
  const type = item.document.type ?? parsed?.type;
  if (!type) {
    return item;
  }
  return {
    ...item,
    document: {
      ...item.document,
      id: item.document.id,
      executionId: item.document.executionId || parsed?.executionId || '',
      type,
      size: item.document.size ?? 0,
      '@timestamp': item.document['@timestamp'] ?? '',
    },
  };
}

const isWorkflowIndex = (index: string): boolean => index.includes(WORKFLOWS_EXECUTIONS_INDEX);

/**
 * `value.*` on the data stream is `input` / `output` on a legacy step doc and
 * `context.inputs` / `context.output` on a legacy workflow doc.
 */
function sourceIncludesFor(
  index: string,
  types: Set<ExecutionIoType>,
  sourceIncludes?: string[]
): string[] {
  const workflow = isWorkflowIndex(index);
  const valueFields = (sourceIncludes ?? [])
    .filter((field) => field.startsWith('value.'))
    .map((field) => field.slice('value.'.length))
    .filter((field) => field.length > 0);
  const includes: string[] = [];
  if (types.has('input')) {
    const base = workflow ? 'context.inputs' : 'input';
    includes.push(
      ...(valueFields.length > 0 ? valueFields.map((field) => `${base}.${field}`) : [base])
    );
  }
  if (types.has('output')) {
    const base = workflow ? 'context.output' : 'output';
    includes.push(
      ...(valueFields.length > 0 ? valueFields.map((field) => `${base}.${field}`) : [base])
    );
  }
  // Variable docs never lived on legacy execution documents.
  return includes;
}

function readLegacyIo(
  index: string,
  source: LegacyExecutionIoSource,
  type: ExecutionIoType
): EsExecutionIo['value'] | undefined {
  if (type === 'variable') {
    return undefined;
  }
  if (isWorkflowIndex(index)) {
    return type === 'input' ? source.context?.inputs : source.context?.output;
  }
  return source[type];
}

type FoundMgetDoc<TSource> = estypes.GetGetResult<TSource> & {
  found: true;
  _source: TSource;
};

function isFoundMgetDoc<TSource>(
  doc: estypes.MgetResponseItem<TSource>
): doc is FoundMgetDoc<TSource> {
  return 'found' in doc && doc.found === true && doc._source != null && typeof doc._id === 'string';
}
