/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/** How often the collector snapshots LRU size during a run. */
export const STEP_IO_METRICS_SAMPLE_INTERVAL_MS = 100;

export interface StepIoCacheSample {
  elapsedMs: number;
  bytes: number;
  entries: number;
}

export interface StepIoCachePeak {
  bytes: number;
  kilobytes: number;
  megabytes: number;
  entries: number;
}

export interface StepIoMetricsReport {
  writes: number;
  reads: number;
  /** Satisfied from pendingIo / inFlightIo (not yet left the write pipeline). */
  liveHits: number;
  /** Satisfied from the LRU after the write left pending/inFlight. */
  cacheHits: number;
  /** Count of IO document ids requested from Elasticsearch while rehydrating. */
  esFetches: number;
  /** Count of `getByIds` round trips used for rehydration. */
  esFetchCalls: number;
  /** Mean wall time of those `getByIds` calls in milliseconds; `0` when none ran. */
  esFetchAverageMs: number;
  cache: {
    samples: StepIoCacheSample[];
    peakBytes: number;
    peakEntries: number;
    peak: StepIoCachePeak;
  };
}

export interface StepIoCacheSnapshotSource {
  totalBytes: number;
  size: number;
}

/**
 * In-memory profiling counters and LRU samples for one StepIoService lifetime.
 * Start sampling at construction; call {@link finish} once when the task ends.
 */
export class StepIoMetricsCollector {
  private writes = 0;
  private reads = 0;
  private liveHits = 0;
  private cacheHits = 0;
  private esFetches = 0;
  private esFetchCalls = 0;
  private esFetchTotalMs = 0;
  private readonly samples: StepIoCacheSample[] = [];
  private readonly startedAt = Date.now();
  private interval: ReturnType<typeof setInterval> | undefined;
  private finishedReport: StepIoMetricsReport | undefined;

  constructor(private readonly cache: StepIoCacheSnapshotSource) {
    this.sample();
    this.interval = setInterval(() => {
      this.sample();
    }, STEP_IO_METRICS_SAMPLE_INTERVAL_MS);
    this.interval.unref?.();
  }

  public recordWrite(): void {
    this.writes += 1;
  }

  public recordRead(): void {
    this.reads += 1;
  }

  public recordLiveHit(): void {
    this.liveHits += 1;
  }

  public recordCacheHit(): void {
    this.cacheHits += 1;
  }

  /**
   * Records one rehydration `getByIds` call: how many ids were requested and
   * how long the round trip took.
   */
  public recordEsFetch(idCount: number, durationMs: number): void {
    this.esFetchCalls += 1;
    if (idCount > 0) {
      this.esFetches += idCount;
    }
    if (Number.isFinite(durationMs) && durationMs > 0) {
      this.esFetchTotalMs += durationMs;
    }
  }

  /**
   * Stops sampling and returns the report. Safe to call more than once; later
   * calls return the same finished snapshot without resampling.
   */
  public finish(): StepIoMetricsReport {
    if (this.finishedReport) {
      return this.finishedReport;
    }
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = undefined;
    }
    this.sample();
    this.finishedReport = this.buildReport();
    return this.finishedReport;
  }

  private sample(): void {
    this.samples.push({
      elapsedMs: Date.now() - this.startedAt,
      bytes: this.cache.totalBytes,
      entries: this.cache.size,
    });
  }

  private buildReport(): StepIoMetricsReport {
    let peakBytes = 0;
    let peakEntries = 0;
    for (const sample of this.samples) {
      if (sample.bytes > peakBytes) {
        peakBytes = sample.bytes;
      }
      if (sample.entries > peakEntries) {
        peakEntries = sample.entries;
      }
    }
    return {
      writes: this.writes,
      reads: this.reads,
      liveHits: this.liveHits,
      cacheHits: this.cacheHits,
      esFetches: this.esFetches,
      esFetchCalls: this.esFetchCalls,
      esFetchAverageMs: this.esFetchCalls > 0 ? this.esFetchTotalMs / this.esFetchCalls : 0,
      cache: {
        samples: [...this.samples],
        peakBytes,
        peakEntries,
        peak: {
          bytes: peakBytes,
          kilobytes: peakBytes / 1024,
          megabytes: peakBytes / (1024 * 1024),
          entries: peakEntries,
        },
      },
    };
  }
}
