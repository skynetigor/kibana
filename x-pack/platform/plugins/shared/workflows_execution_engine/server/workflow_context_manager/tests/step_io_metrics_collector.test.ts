/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  STEP_IO_METRICS_SAMPLE_INTERVAL_MS,
  StepIoMetricsCollector,
} from '../step_io_metrics_collector';

describe('StepIoMetricsCollector', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('records counters and peaks from samples', () => {
    const cache = { totalBytes: 0, size: 0 };
    const collector = new StepIoMetricsCollector(cache);

    collector.recordWrite();
    collector.recordWrite();
    collector.recordRead();
    collector.recordLiveHit();
    collector.recordCacheHit();
    collector.recordEsFetch(2, 10);
    collector.recordEsFetch(1, 30);

    cache.totalBytes = 2048;
    cache.size = 2;
    jest.advanceTimersByTime(STEP_IO_METRICS_SAMPLE_INTERVAL_MS);

    const report = collector.finish();

    expect(report.writes).toBe(2);
    expect(report.reads).toBe(1);
    expect(report.liveHits).toBe(1);
    expect(report.cacheHits).toBe(1);
    expect(report.esFetches).toBe(3);
    expect(report.esFetchCalls).toBe(2);
    expect(report.esFetchAverageMs).toBe(20);
    expect(report.cache.peakBytes).toBe(2048);
    expect(report.cache.peakEntries).toBe(2);
    expect(report.cache.peak).toEqual({
      bytes: 2048,
      kilobytes: 2,
      megabytes: 2048 / (1024 * 1024),
      entries: 2,
    });
    expect(report.cache.samples.length).toBeGreaterThanOrEqual(2);
  });

  it('is idempotent on finish', () => {
    const collector = new StepIoMetricsCollector({ totalBytes: 10, size: 1 });
    const first = collector.finish();
    collector.recordWrite();
    jest.advanceTimersByTime(STEP_IO_METRICS_SAMPLE_INTERVAL_MS * 5);
    const second = collector.finish();

    expect(second).toEqual(first);
    expect(second.writes).toBe(0);
  });
});
