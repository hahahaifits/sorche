import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  ContextExclusionError,
  assembleCacheSafePrompt,
  createMockWorkerAdapter,
} from '../apps/server/src/adapters/worker-adapter';
import { SharedRateLimiter } from '../apps/server/src/adapters/rate-limiter';
import { TelemetryLedger } from '../apps/server/src/telemetry/event-ledger';
import {
  calculateUsageCost,
  refreshPricingCache,
} from '../apps/server/src/telemetry/pricing-cache';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join('/tmp', prefix));
}

describe('pricing-cache', () => {
  test('refreshes from an injected OpenRouter payload, caches by TTL, and calculates cost', async () => {
    const root = makeTempDir('sorche-telemetry-pricing-');
    try {
      const dbPath = join(root, 'sorche.db');
      let calls = 0;
      const payload = {
        data: [
          {
            id: 'openai/gpt-test',
            pricing: {
              prompt: '0.000003',
              completion: '0.000015',
              input_cache_read: '0.0000003',
              internal_reasoning: '0.000006',
            },
          },
          {
            id: 'model/no-cache-price',
            pricing: {
              prompt: '0.000001',
              completion: '0.000002',
            },
          },
        ],
      };
      const fetcher = async (url: string): Promise<unknown> => {
        calls++;
        expect(url).toContain('openrouter.ai');
        return payload;
      };

      const first = await refreshPricingCache(dbPath, { fetcher });
      expect(first.refreshed).toBe(true);
      expect(first.source).toBe('network');
      expect(first.fetchedCount).toBe(2);
      expect(calls).toBe(1);
      const gpt = first.models.find(
        (model) => model.modelId === 'openai/gpt-test',
      );
      expect(gpt).toBeDefined();
      expect(gpt?.promptPerMillionUsd).toBe(3);
      expect(gpt?.completionPerMillionUsd).toBe(15);
      expect(gpt?.cachedReadPerMillionUsd).toBeCloseTo(0.3, 10);
      expect(gpt?.reasoningPerMillionUsd).toBe(6);
      const noCache = first.models.find(
        (model) => model.modelId === 'model/no-cache-price',
      );
      expect(noCache?.cachedReadPerMillionUsd).toBe(1);

      // Within TTL: cache hit must not call the network fetcher again.
      const second = await refreshPricingCache(dbPath, { fetcher });
      expect(second.refreshed).toBe(false);
      expect(second.source).toBe('cache');
      expect(calls).toBe(1);

      const forced = await refreshPricingCache(dbPath, {
        fetcher,
        force: true,
      });
      expect(forced.refreshed).toBe(true);
      expect(calls).toBe(2);

      const db = new Database(dbPath, { readonly: true });
      try {
        const row = db
          .query<{ count: number }, []>(
            'SELECT COUNT(*) AS count FROM model_pricing',
          )
          .get();
        expect(row?.count).toBe(2);
      } finally {
        db.close();
      }

      const cost = calculateUsageCost(
        {
          prompt_tokens: 1_000_000,
          cached_tokens: 200_000,
          completion_tokens: 500_000,
          reasoning_tokens: 100_000,
        },
        {
          promptPerMillionUsd: 3,
          cachedReadPerMillionUsd: 0.3,
          completionPerMillionUsd: 15,
          reasoningPerMillionUsd: 6,
        },
      );
      expect(cost.prompt_tokens).toBe(1_000_000);
      expect(cost.uncached_tokens).toBe(800_000);
      expect(cost.cache_hit_ratio).toBeCloseTo(0.2, 10);
      // Reasoning is a subset of completion: 0.8*3 + 0.2*0.3 + 0.4*15 + 0.1*6
      expect(cost.estimated_cost_usd).toBeCloseTo(9.06, 10);

      const clamped = calculateUsageCost(
        {
          prompt_tokens: -10,
          cached_tokens: Number.NaN,
          completion_tokens: -5,
        },
        {
          promptPerMillionUsd: -1,
          cachedReadPerMillionUsd: Number.NaN,
          completionPerMillionUsd: 2,
        },
      );
      expect(clamped.uncached_tokens).toBe(0);
      expect(clamped.cache_hit_ratio).toBe(0);
      expect(clamped.estimated_cost_usd).toBe(0);
      expect(Number.isNaN(clamped.estimated_cost_usd)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('bills reasoning as a completion subset and clamps cached tokens (M3, L6)', () => {
    // 1M completion + 1M reasoning at $10/M must bill $10, not $20.
    const reasoningOnly = calculateUsageCost(
      {
        prompt_tokens: 0,
        completion_tokens: 1_000_000,
        reasoning_tokens: 1_000_000,
      },
      {
        promptPerMillionUsd: 0,
        cachedReadPerMillionUsd: 0,
        completionPerMillionUsd: 10,
        reasoningPerMillionUsd: 10,
      },
    );
    expect(reasoningOnly.estimated_cost_usd).toBe(10);

    // Without a reasoning rate the full completion is billed at completion rate.
    const noReasoningRate = calculateUsageCost(
      { prompt_tokens: 0, completion_tokens: 1_000_000, reasoning_tokens: 1_000_000 },
      {
        promptPerMillionUsd: 0,
        cachedReadPerMillionUsd: 0,
        completionPerMillionUsd: 10,
      },
    );
    expect(noReasoningRate.estimated_cost_usd).toBe(10);

    // cached > prompt must clamp so the ratio never exceeds 1.
    const clamped = calculateUsageCost(
      { prompt_tokens: 50, cached_tokens: 100 },
      {
        promptPerMillionUsd: 1,
        cachedReadPerMillionUsd: 1,
        completionPerMillionUsd: 1,
      },
    );
    expect(clamped.cached_tokens).toBe(50);
    expect(clamped.uncached_tokens).toBe(0);
    expect(clamped.cache_hit_ratio).toBe(1);
    // 50 cached tokens at $1/M only.
    expect(clamped.estimated_cost_usd).toBeCloseTo(0.00005, 10);
  });

  test('skips models with no valid completion price instead of billing $0 (M5)', async () => {
    const root = makeTempDir('sorche-telemetry-m5-');
    try {
      const result = await refreshPricingCache(join(root, 'sorche.db'), {
        force: true,
        fetcher: async () => ({
          data: [
            {
              id: 'ok/model',
              pricing: { prompt: '0.000003', completion: '0.000015' },
            },
            { id: 'missing/completion', pricing: { prompt: '0.000002' } },
            { id: 'bad/completion', pricing: { prompt: '0.000002', completion: 'n/a' } },
            { id: 'free/model', pricing: { prompt: '0.000001', completion: '0' } },
          ],
        }),
      });
      expect(result.fetchedCount).toBe(2);
      expect(result.models.map((model) => model.modelId).sort()).toEqual([
        'free/model',
        'ok/model',
      ]);
      // An explicit "0" is still a valid price.
      expect(
        result.models.find((model) => model.modelId === 'free/model')
          ?.completionPerMillionUsd,
      ).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('event-ledger', () => {
  test('writes SQLite + JSONL, rejects traversal run ids, and summarizes run metrics', () => {
    const root = makeTempDir('sorche-telemetry-ledger-');
    try {
      const dbPath = join(root, 'sorche.db');
      const runsRoot = join(root, 'runs');
      const ledger = TelemetryLedger.open(dbPath, runsRoot);
      try {
        ledger.recordEvent({
          run_id: 'run-abc',
          node_id: 'planner',
          event_type: 'read',
          payload: { path: 'src/app.ts' },
        });
        ledger.recordEvent({
          run_id: 'run-abc',
          node_id: 'executor',
          event_type: 'edit',
          payload: { path: 'src/app.ts', summary: '+line' },
        });
        ledger.recordEvent({
          run_id: 'run-abc',
          node_id: 'executor',
          event_type: 'shell',
          payload: { command: 'bun test', exitCode: 0 },
        });
        ledger.recordEvent({
          run_id: 'run-abc',
          node_id: 'executor',
          event_type: 'search',
          payload: { query: 'auth' },
        });
        ledger.recordEvent({
          run_id: 'run-abc',
          node_id: 'executor',
          event_type: 'usage',
          payload: {
            prompt_tokens: 1000,
            cached_tokens: 900,
            completion_tokens: 100,
            cache_hit_ratio: 0.9,
            estimated_cost_usd: 0.1,
          },
        });
        ledger.recordEvent({
          run_id: 'run-abc',
          node_id: 'executor',
          event_type: 'usage',
          payload: {
            prompt_tokens: 2000,
            cached_tokens: 400,
            completion_tokens: 200,
            cache_hit_ratio: 0.2,
            estimated_cost_usd: 0.2,
            retry: true,
          },
        });
        ledger.recordEvent({
          run_id: 'run-abc',
          node_id: 'executor',
          event_type: 'gate',
          payload: { passed: true, exitCode: 0 },
        });
        ledger.recordEvent({
          run_id: 'run-abc',
          node_id: 'executor',
          event_type: 'gate',
          payload: { passed: false, exitCode: 1 },
        });
        ledger.recordEvent({
          run_id: 'run-abc',
          node_id: 'executor',
          event_type: 'waste',
          payload: { kind: 'unscoped_recursive_scan' },
        });

        const summary = ledger.summarizeRun('run-abc');
        expect(summary.totalCostUsd).toBeCloseTo(0.3, 10);
        expect(summary.totalPromptTokens).toBe(3000);
        expect(summary.totalCachedTokens).toBe(1300);
        // Token-weighted: 1300 / 3000, not the mean of the per-event ratios.
        expect(summary.avgCacheHitRatio).toBeCloseTo(1300 / 3000, 10);
        expect(summary.passedGates).toBe(1);
        expect(summary.failedGates).toBe(1);
        expect(summary.costPerPassedGate).toBeCloseTo(0.3, 10);
        expect(summary.wastedTokens).toBe(2200);
        expect(summary.toolFootprint).toEqual({
          read: 1,
          edit: 1,
          shell: 1,
          search: 1,
        });
        expect(summary.cacheDecayDetected).toBe(true);
        expect(summary.eventCount).toBe(9);
        expect(ledger.getTotalSpendUsd('run-abc')).toBeCloseTo(0.3, 10);

        // Steady cache ratio must not be flagged as decay.
        ledger.recordEvent({
          run_id: 'run-steady',
          event_type: 'usage',
          payload: { prompt_tokens: 100, cached_tokens: 90 },
        });
        ledger.recordEvent({
          run_id: 'run-steady',
          event_type: 'usage',
          payload: { prompt_tokens: 100, cached_tokens: 85 },
        });
        expect(ledger.summarizeRun('run-steady').cacheDecayDetected).toBe(
          false,
        );

        // Path traversal in run_id is rejected before touching disk.
        expect(() =>
          ledger.recordEvent({
            run_id: '../escape',
            event_type: 'status',
          }),
        ).toThrow();
        expect(existsSync(join(root, 'escape', 'events.jsonl'))).toBe(false);

        const jsonlPath = join(runsRoot, 'run-abc', 'events.jsonl');
        expect(existsSync(jsonlPath)).toBe(true);
        const lines = readFileSync(jsonlPath, 'utf8')
          .trim()
          .split('\n');
        expect(lines.length).toBe(9);
        const parsedFirst = JSON.parse(lines[0]!);
        expect(parsedFirst.run_id).toBe('run-abc');
        expect(parsedFirst.event_type).toBe('read');
        expect(parsedFirst.seq).toBe(1);
        for (const line of lines) {
          expect(line).not.toContain('\n');
          expect(() => JSON.parse(line)).not.toThrow();
        }
      } finally {
        ledger.close();
      }

      const db = new Database(dbPath, { readonly: true });
      try {
        const row = db
          .query<{ count: number }, []>(
            'SELECT COUNT(*) AS count FROM telemetry_events',
          )
          .get();
        expect(row?.count).toBe(11);
        const mode = db.query<{ journal_mode: string }, []>(
          'PRAGMA journal_mode',
        ).get();
        expect(mode?.journal_mode.toLowerCase()).toBe('wal');
      } finally {
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('costPerPassedGate is null when no gate passed', () => {
    const root = makeTempDir('sorche-telemetry-nogate-');
    try {
      const ledger = new TelemetryLedger(
        join(root, 'sorche.db'),
        join(root, 'runs'),
      );
      try {
        ledger.recordEvent({
          run_id: 'run-fail',
          event_type: 'usage',
          payload: { prompt_tokens: 10, estimated_cost_usd: 0.05 },
        });
        ledger.recordEvent({
          run_id: 'run-fail',
          event_type: 'gate',
          payload: { passed: false },
        });
        const summary = ledger.summarizeRun('run-fail');
        expect(summary.passedGates).toBe(0);
        expect(summary.failedGates).toBe(1);
        expect(summary.costPerPassedGate).toBeNull();
      } finally {
        ledger.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('clamps ratios, scopes decay per prefix, dedupes waste, ignores empty gates, and appends JSONL after commit', () => {
    const root = makeTempDir('sorche-telemetry-regress-');
    try {
      const runsRoot = join(root, 'runs');
      const ledger = TelemetryLedger.open(join(root, 'sorche.db'), runsRoot);
      try {
        // M1: cached > prompt is clamped on record.
        ledger.recordEvent({
          run_id: 'run-clamp',
          event_type: 'usage',
          prompt_tokens: 50,
          cached_tokens: 100,
        });
        const clamped = ledger.summarizeRun('run-clamp');
        expect(clamped.totalCachedTokens).toBe(50);
        expect(clamped.avgCacheHitRatio).toBe(1);

        // M2: a cold second prefix is not decay.
        ledger.recordEvent({
          run_id: 'run-prefix',
          event_type: 'usage',
          prompt_tokens: 1000,
          cached_tokens: 950,
          payload: { prefix_hash: 'A' },
        });
        ledger.recordEvent({
          run_id: 'run-prefix',
          event_type: 'usage',
          prompt_tokens: 100,
          cached_tokens: 0,
          payload: { prefix_hash: 'B' },
        });
        expect(ledger.summarizeRun('run-prefix').cacheDecayDetected).toBe(false);

        // A real drop on the SAME prefix is still decay.
        ledger.recordEvent({
          run_id: 'run-decay',
          event_type: 'usage',
          prompt_tokens: 100,
          cached_tokens: 95,
          payload: { prefix_hash: 'A' },
        });
        ledger.recordEvent({
          run_id: 'run-decay',
          event_type: 'usage',
          prompt_tokens: 100,
          cached_tokens: 10,
          payload: { prefix_hash: 'A' },
        });
        expect(ledger.summarizeRun('run-decay').cacheDecayDetected).toBe(true);

        // L5: weighted average is totalCached / totalPrompt (950/1100),
        // not the unweighted mean of the per-event ratios (0.475).
        const weighted = ledger.summarizeRun('run-prefix');
        expect(weighted.avgCacheHitRatio).toBeCloseTo(950 / 1100, 10);
        expect(weighted.avgCacheHitRatio).not.toBeCloseTo(0.475, 3);

        // M4: a shared dedupe_key prevents double-counting retry waste.
        ledger.recordEvent({
          run_id: 'run-dedupe',
          event_type: 'usage',
          prompt_tokens: 1000,
          completion_tokens: 0,
          payload: { retry: true, dedupe_key: 'step-1' },
        });
        ledger.recordEvent({
          run_id: 'run-dedupe',
          event_type: 'waste',
          payload: { dedupe_key: 'step-1', wasted_tokens: 1000 },
        });
        expect(ledger.summarizeRun('run-dedupe').wastedTokens).toBe(1000);

        // L1: an empty gate payload is ignored, not counted as a failure.
        ledger.recordEvent({
          run_id: 'run-gate',
          event_type: 'gate',
          payload: {},
        });
        ledger.recordEvent({
          run_id: 'run-gate',
          event_type: 'gate',
          payload: { passed: true },
        });
        ledger.recordEvent({
          run_id: 'run-gate',
          event_type: 'gate',
          payload: { exit_code: 1 },
        });
        const gateSummary = ledger.summarizeRun('run-gate');
        expect(gateSummary.passedGates).toBe(1);
        expect(gateSummary.failedGates).toBe(1);

        // M6: a failed JSONL append must not roll back the committed DB row.
        mkdirSync(join(runsRoot, 'run-disk', 'events.jsonl'), {
          recursive: true,
        });
        expect(() =>
          ledger.recordEvent({ run_id: 'run-disk', event_type: 'status' }),
        ).toThrow();
        expect(ledger.summarizeRun('run-disk').eventCount).toBe(1);

        // M6: JSONL mirror matches committed rows one-for-one.
        const jsonlPath = join(runsRoot, 'run-gate', 'events.jsonl');
        expect(existsSync(jsonlPath)).toBe(true);
        const lines = readFileSync(jsonlPath, 'utf8').trim().split('\n');
        expect(lines.length).toBe(3);
      } finally {
        ledger.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('cache decay is scoped per parallel lane instead of comparing interleaved events', () => {
    const root = makeTempDir('sorche-telemetry-lanes-');
    try {
      const ledger = TelemetryLedger.open(
        join(root, 'sorche.db'),
        join(root, 'runs'),
      );
      try {
        // Interleaved lanes sharing the same node adapter:
        // Lane A stays warm (90% -> 92%) while Lane B cold-starts (0% -> 85%).
        const recordLaneUsage = (
          runId: string,
          scopeId: string,
          cachedTokens: number,
        ): void => {
          ledger.recordEvent({
            run_id: runId,
            scope_id: scopeId,
            node_id: 'executor',
            event_type: 'usage',
            prompt_tokens: 100,
            cached_tokens: cachedTokens,
          });
        };
        recordLaneUsage('run-lanes', 'lane-a', 90);
        recordLaneUsage('run-lanes', 'lane-b', 0);
        recordLaneUsage('run-lanes', 'lane-a', 92);
        recordLaneUsage('run-lanes', 'lane-b', 85);
        expect(ledger.summarizeRun('run-lanes').cacheDecayDetected).toBe(
          false,
        );

        // A genuine intra-lane drop still flags decay.
        recordLaneUsage('run-lane-drop', 'lane-a', 90);
        recordLaneUsage('run-lane-drop', 'lane-a', 20);
        expect(ledger.summarizeRun('run-lane-drop').cacheDecayDetected).toBe(
          true,
        );
      } finally {
        ledger.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('listRuns, listEvents, and setOnTelemetryEvent hook', () => {
    const root = makeTempDir('sorche-telemetry-list-');
    try {
      const ledger = TelemetryLedger.open(
        join(root, 'sorche.db'),
        join(root, 'runs'),
      );
      try {
        const received: Array<{
          run_id: string;
          event_type: string;
          seq: number;
        }> = [];
        ledger.setOnTelemetryEvent((event) => {
          received.push({
            run_id: event.run_id,
            event_type: event.event_type,
            seq: event.seq,
          });
          if (event.seq === 2) throw new Error('listener boom');
        });
        ledger.recordEvent({
          run_id: 'run-a',
          scope_id: 'scope-1',
          event_type: 'usage',
          payload: {
            prompt_tokens: 100,
            cached_tokens: 40,
            completion_tokens: 10,
            estimated_cost_usd: 0.25,
          },
        });
        expect(() =>
          ledger.recordEvent({
            run_id: 'run-a',
            scope_id: 'scope-2',
            event_type: 'gate',
            payload: { passed: true },
          }),
        ).not.toThrow();
        ledger.recordEvent({
          run_id: 'run-a',
          scope_id: 'scope-1',
          event_type: 'gate',
          payload: { passed: false },
        });
        ledger.recordEvent({
          run_id: 'run-b',
          scope_id: 'scope-1',
          event_type: 'status',
          payload: { note: 'newer' },
        });

        expect(received.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
        expect(received[0]).toEqual({
          run_id: 'run-a',
          event_type: 'usage',
          seq: 1,
        });

        const runs = ledger.listRuns();
        expect(runs.map((run) => run.runId)).toEqual(['run-b', 'run-a']);
        const runA = runs.find((run) => run.runId === 'run-a')!;
        expect(runA.eventCount).toBe(3);
        expect(runA.totalCostUsd).toBeCloseTo(0.25, 10);
        expect(runA.passedGates).toBe(1);
        expect(runA.failedGates).toBe(1);
        expect(typeof runA.firstAt).toBe('string');
        expect(typeof runA.lastAt).toBe('string');

        const events = ledger.listEvents('run-a');
        expect(events.map((event) => event.id)).toEqual([1, 2, 3]);
        expect(events[0]?.run_id).toBe('run-a');
        expect(events[0]?.scope_id).toBe('scope-1');
        expect(events[0]?.event_type).toBe('usage');
        expect(events[0]?.payload.prompt_tokens).toBe(100);
        expect(events[0]?.cached_tokens).toBe(40);
        expect(events[0]?.estimated_cost_usd).toBeCloseTo(0.25, 10);
        expect(ledger.listEvents('run-a', { sinceId: 1 }).map((e) => e.id))
          .toEqual([2, 3]);
        expect(ledger.listEvents('run-a', { limit: 2 }).map((e) => e.id))
          .toEqual([1, 2]);
        expect(
          ledger.listEvents('run-a', { scopeId: 'scope-2' }).map((e) => e.id),
        ).toEqual([2]);

        ledger.setOnTelemetryEvent(undefined);
        ledger.recordEvent({ run_id: 'run-c', event_type: 'status' });
        expect(received.length).toBe(4);
      } finally {
        ledger.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('rate-limiter', () => {
  function makeClock(start = 0) {
    let current = start;
    const sleeps: number[] = [];
    const hooks: Array<() => void> = [];
    return {
      now: () => current,
      sleep: async (ms: number): Promise<void> => {
        sleeps.push(ms);
        current += ms;
        // Run any one-shot hook registered for the next sleep (lets a sibling
        // lane record a 429 while this caller is parked).
        for (const hook of hooks.splice(0)) hook();
      },
      advance: (ms: number): void => {
        current += ms;
      },
      onNextSleep: (hook: () => void): void => {
        hooks.push(hook);
      },
      sleeps,
    };
  }

  test('staggers Lane 2 on matching (modelId, prefixHash) but lets other models proceed', async () => {
    const clock = makeClock();
    const limiter = new SharedRateLimiter({
      laneStartStaggerMs: 3000,
      maxRequestsPerWindow: 100,
      windowMs: 60_000,
      baseBackoffMs: 1000,
      maxBackoffMs: 8000,
      now: clock.now,
      sleep: clock.sleep,
    });

    await limiter.acquire({
      modelId: 'model-a',
      prefixHash: 'prefix-1',
      laneId: 'lane-1',
    });
    expect(clock.now()).toBe(0);

    // Owner lane and different model/prefix keys proceed immediately.
    await limiter.acquire({
      modelId: 'model-a',
      prefixHash: 'prefix-1',
      laneId: 'lane-1',
    });
    await limiter.acquire({
      modelId: 'model-b',
      prefixHash: 'prefix-1',
      laneId: 'lane-2',
    });
    await limiter.acquire({
      modelId: 'model-a',
      prefixHash: 'prefix-2',
      laneId: 'lane-2',
    });
    expect(clock.now()).toBe(0);

    await limiter.acquire({
      modelId: 'model-a',
      prefixHash: 'prefix-1',
      laneId: 'lane-2',
    });
    expect(clock.now()).toBe(3000);
    expect(clock.sleeps).toEqual([3000]);
  });

  test('shared 429 cooldown pauses all lanes and respects exponential backoff/Retry-After', async () => {
    const clock = makeClock();
    const limiter = new SharedRateLimiter({
      laneStartStaggerMs: 0,
      maxRequestsPerWindow: 100,
      windowMs: 60_000,
      baseBackoffMs: 1000,
      maxBackoffMs: 8000,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(limiter.recordRateLimit()).toBe(1000);
    expect(limiter.getCooldownRemainingMs()).toBe(1000);
    await limiter.acquire({
      modelId: 'model-a',
      prefixHash: 'prefix-1',
      laneId: 'lane-1',
    });
    expect(clock.now()).toBe(1000);

    expect(limiter.recordRateLimit(5000)).toBe(5000);
    expect(limiter.getCooldownRemainingMs()).toBe(5000);
    await limiter.acquire({
      modelId: 'model-b',
      prefixHash: 'prefix-2',
      laneId: 'lane-2',
    });
    expect(clock.now()).toBe(6000);

    const expClock = makeClock();
    const exponential = new SharedRateLimiter({
      laneStartStaggerMs: 0,
      maxRequestsPerWindow: 100,
      windowMs: 60_000,
      baseBackoffMs: 1000,
      maxBackoffMs: 4000,
      now: expClock.now,
      sleep: expClock.sleep,
    });
    expect(exponential.recordRateLimit()).toBe(1000);
    expect(exponential.recordRateLimit()).toBe(2000);
    expect(exponential.recordRateLimit()).toBe(4000);
    expect(exponential.recordRateLimit()).toBe(4000);
    expect(exponential.getCooldownRemainingMs()).toBe(4000);
    expect(exponential.recordRateLimit(6000)).toBe(6000);
  });

  test('shared token bucket throttles across lanes/models', async () => {
    const clock = makeClock();
    const limiter = new SharedRateLimiter({
      laneStartStaggerMs: 0,
      maxRequestsPerWindow: 2,
      windowMs: 1000,
      baseBackoffMs: 1000,
      maxBackoffMs: 8000,
      now: clock.now,
      sleep: clock.sleep,
    });

    await limiter.acquire({
      modelId: 'model-a',
      prefixHash: 'p',
      laneId: 'lane-1',
    });
    await limiter.acquire({
      modelId: 'model-b',
      prefixHash: 'q',
      laneId: 'lane-2',
    });
    expect(clock.now()).toBe(0);

    await limiter.acquire({
      modelId: 'model-c',
      prefixHash: 'r',
      laneId: 'lane-3',
    });
    expect(clock.now()).toBeGreaterThan(0);
    expect(clock.sleeps.length).toBe(1);
    const afterThird = clock.now();
    await limiter.acquire({
      modelId: 'model-d',
      prefixHash: 's',
      laneId: 'lane-4',
    });
    expect(clock.now()).toBeGreaterThan(afterThird);
    expect(clock.sleeps.length).toBeGreaterThanOrEqual(2);
  });

  test('a 429 recorded while a sibling lane waits blocks admission until it expires (H1)', async () => {
    const clock = makeClock();
    const limiter = new SharedRateLimiter({
      laneStartStaggerMs: 3000,
      maxRequestsPerWindow: 100,
      windowMs: 60_000,
      baseBackoffMs: 1000,
      maxBackoffMs: 60_000,
      now: clock.now,
      sleep: clock.sleep,
    });

    await limiter.acquire({
      modelId: 'model-a',
      prefixHash: 'prefix-1',
      laneId: 'lane-1',
    });
    expect(clock.now()).toBe(0);

    // A sibling lane records a 429 while lane-2 is parked in the stagger wait.
    clock.onNextSleep(() => {
      limiter.recordRateLimit(10_000);
    });

    await limiter.acquire({
      modelId: 'model-a',
      prefixHash: 'prefix-1',
      laneId: 'lane-2',
    });

    // 3000ms lane stagger, then the full 10s cooldown recorded at t=3000.
    expect(clock.now()).toBe(13_000);
    expect(limiter.getCooldownRemainingMs()).toBe(0);
  });

  test('resetBackoff does not clear an active future cooldown (L3)', () => {
    const clock = makeClock();
    const limiter = new SharedRateLimiter({
      laneStartStaggerMs: 0,
      maxRequestsPerWindow: 100,
      windowMs: 60_000,
      baseBackoffMs: 1000,
      maxBackoffMs: 8000,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(limiter.recordRateLimit()).toBe(1000);
    expect(limiter.getCooldownRemainingMs()).toBe(1000);
    limiter.resetBackoff();
    // The fresh 429 cooldown must survive the backoff reset.
    expect(limiter.getCooldownRemainingMs()).toBe(1000);

    clock.advance(1000);
    limiter.resetBackoff();
    // Once expired, the cooldown is cleared.
    expect(limiter.getCooldownRemainingMs()).toBe(0);
  });

  test('prunes elapsed lane-stagger entries to bound memory (L4)', async () => {
    const clock = makeClock();
    const limiter = new SharedRateLimiter({
      laneStartStaggerMs: 1000,
      maxRequestsPerWindow: 1000,
      windowMs: 60_000,
      now: clock.now,
      sleep: clock.sleep,
    });
    const map = (limiter as unknown as { staggerByKey: Map<string, unknown> })
      .staggerByKey;

    await limiter.acquire({ modelId: 'm', prefixHash: 'p1', laneId: 'a' });
    await limiter.acquire({ modelId: 'm', prefixHash: 'p2', laneId: 'a' });
    expect(map.size).toBe(2);

    clock.advance(1000);
    await limiter.acquire({ modelId: 'm', prefixHash: 'p3', laneId: 'a' });
    // The two elapsed entries were pruned; only the new key remains.
    expect(map.size).toBe(1);
  });
});

describe('worker-adapter', () => {
  const baseInput = {
    role: 'executor',
    agentsInstructions: '# AGENTS\n- Rules mention ROADMAP.md in prose only.',
    progressActiveSlice: '## Ringkasan\n- Active: Bagian 4 =ACT',
    resumePointer: '- Next: edit src/app.ts',
    activeClusterRegistry: { cluster: 'auth', symbols: ['login'] },
    moduleDocSlice: 'docs/modules/auth.md content',
    errorFixes: [
      { content: 'active fix one', status: 'active' as const },
      { content: 'stale fix', status: 'stale' as const },
      { content: 'active fix two', status: 'active' as const },
      { content: 'active fix three', status: 'active' as const },
    ],
    skills: ['skill one'],
    fallbackRecoverySlice: '3: fallback source line',
    handoff: '[handoff role=executor_fail]\nGate exit code: 1',
  };

  test('assembles exact Slot1 -> Slot2 -> Slot3 order and stable prefix hash', () => {
    const first = assembleCacheSafePrompt(baseInput);
    expect(first.staticPrefix).toContain('# AGENTS');
    expect(first.staticPrefix).toContain('Output contract (executor)');
    expect(first.staticPrefix).toContain('error_report');
    expect(first.semiStatic).toBe(baseInput.progressActiveSlice);

    // Full prompt byte order: Slot 1, then Slot 2, then Slot 3 last.
    expect(first.fullPrompt.startsWith(first.staticPrefix)).toBe(true);
    expect(
      first.fullPrompt.slice(first.staticPrefix.length).startsWith(
        `\n\n${first.semiStatic}`,
      ),
    ).toBe(true);
    expect(
      first.fullPrompt.indexOf(first.dynamicTail),
    ).toBe(first.staticPrefix.length + 2 + first.semiStatic.length + 2);
    expect(first.fullPrompt.endsWith(first.dynamicTail)).toBe(true);

    const order = [
      '## Resume Pointer',
      '## Active Cluster Registry',
      '## Module Docs',
      '## Active Error Fixes',
      '## Skills',
      '## Fallback Recovery Slice',
      '## Handoff',
    ].map((marker) => first.dynamicTail.indexOf(marker));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);

    // Stale fixes dropped and active fixes capped at two.
    expect(first.dynamicTail).toContain('active fix one');
    expect(first.dynamicTail).toContain('active fix two');
    expect(first.dynamicTail).not.toContain('stale fix');
    expect(first.dynamicTail).not.toContain('active fix three');

    const mutated = assembleCacheSafePrompt({
      ...baseInput,
      resumePointer: '- Next: completely different',
      activeClusterRegistry: { cluster: 'billing' },
      errorFixes: [{ content: 'another active fix', status: 'active' }],
      handoff: '[handoff role=executor_pass]',
    });
    expect(mutated.staticPrefix).toBe(first.staticPrefix);
    expect(mutated.semiStatic).toBe(first.semiStatic);
    expect(mutated.staticPrefixHash).toBe(first.staticPrefixHash);
    expect(mutated.dynamicTail).not.toBe(first.dynamicTail);
    const prefixBytes = `${first.staticPrefix}\n\n${first.semiStatic}\n\n`;
    expect(
      mutated.fullPrompt.startsWith(prefixBytes),
    ).toBe(true);
    expect(mutated.fullPrompt.startsWith(first.fullPrompt.slice(0, prefixBytes.length))).toBe(true);
  });

  test('rejects ROADMAP.md, events.jsonl, sorche.db, .env, PANDUAN, and [human-only]', () => {
    const badInputs = [
      {
        role: 'planner',
        moduleDocSlice: {
          path: 'workspace/governance/ROADMAP.md',
          content: 'secret roadmap',
        },
      },
      {
        role: 'planner',
        handoff: { sourcePath: 'runs/run-1/events.jsonl', content: '{}' },
      },
      {
        role: 'planner',
        activeClusterRegistry: 'sorche.db',
      },
      {
        role: 'planner',
        skills: [{ path: 'docs/PANDUAN-PENGISIAN.md', content: 'x' }],
      },
      {
        role: 'planner',
        errorFixes: [
          { path: '.env.local', content: 'SECRET=1', status: 'active' },
        ],
      },
      {
        role: 'planner',
        moduleDocSlice: {
          path: 'docs/human.md',
          tags: ['[human-only]'],
          content: 'human secret',
        },
      },
      {
        role: 'planner',
        handoff: 'docs/secret.md [human-only]',
      },
    ];
    for (const input of badInputs) {
      expect(() => assembleCacheSafePrompt(input as any)).toThrow(
        ContextExclusionError,
      );
    }
    const stable = assembleCacheSafePrompt(baseInput);
    expect(stable.fullPrompt).toContain(
      'ROADMAP.md in prose only',
    );
  });

  test('blocks JSON-embedded forbidden paths outside the AGENTS slot (H2)', () => {
    const badSlots = [
      { handoff: '{"path":"workspace/governance/ROADMAP.md"}' },
      { handoff: '{"src":"runs/abc/events.jsonl"}' },
      { moduleDocSlice: '{"src":"runs/abc/events.jsonl"}' },
      { moduleDocSlice: '{"db":"sorche.db-wal"}' },
      { handoff: '{"env":".env.local"}' },
      { skills: ['{"path":"docs/PANDUAN-PENGISIAN.md"}'] },
    ];
    for (const patch of badSlots) {
      expect(() =>
        assembleCacheSafePrompt({ role: 'executor', ...patch } as any),
      ).toThrow(ContextExclusionError);
    }

    // AGENTS prose that merely names a forbidden artifact still assembles.
    const prose = assembleCacheSafePrompt({
      role: 'executor',
      agentsInstructions:
        '# AGENTS\n- ROADMAP.md is never read; rules mention ROADMAP.md in prose only.',
    });
    expect(prose.staticPrefix).toContain('ROADMAP.md is never read');
  });

  test('cachePrefixHash tracks the PROGRESS slice while staticPrefixHash is stable (L2)', () => {
    const first = assembleCacheSafePrompt(baseInput);
    const shifted = assembleCacheSafePrompt({
      ...baseInput,
      progressActiveSlice: '## Ringkasan\n- Active: Bagian 5 =ACT',
    });
    expect(shifted.staticPrefixHash).toBe(first.staticPrefixHash);
    expect(shifted.cachePrefixHash).not.toBe(first.cachePrefixHash);
    // Deterministic for identical input.
    expect(assembleCacheSafePrompt(baseInput).cachePrefixHash).toBe(
      first.cachePrefixHash,
    );
  });

  test('stringifies structured objects with sorted keys for deterministic bytes (L9)', () => {
    const a = assembleCacheSafePrompt({
      role: 'executor',
      activeClusterRegistry: { zeta: 1, alpha: { b: 2, a: 1 } },
    });
    const b = assembleCacheSafePrompt({
      role: 'executor',
      activeClusterRegistry: { alpha: { a: 1, b: 2 }, zeta: 1 },
    });
    expect(a.dynamicTail).toBe(b.dynamicTail);
    expect(a.cachePrefixHash).toBe(b.cachePrefixHash);
    expect(a.dynamicTail.indexOf('"alpha"')).toBeLessThan(
      a.dynamicTail.indexOf('"zeta"'),
    );
  });

  test('mock worker adapter emits scripted events and supports interrupt()', async () => {
    const prompt = assembleCacheSafePrompt(baseInput);
    const adapter = createMockWorkerAdapter({
      name: 'mock-test',
      turns: [
        {
          events: [{ type: 'status', payload: { step: 'planned' } }],
          result: { ok: true, status: 'completed', output: 'done' },
        },
        {
          events: [{ type: 'usage', payload: { prompt_tokens: 10 } }],
          result: { ok: true, status: 'completed' },
        },
      ],
    });
    await adapter.startSession({ runId: 'run-1' });
    expect(adapter.started).toBe(true);
    const first = await adapter.runTurn({
      runId: 'run-1',
      nodeId: 'planner',
      cacheSafePrompt: prompt,
    });
    expect(first.ok).toBe(true);
    expect(first.output).toBe('done');
    expect(first.events[0]?.type).toBe('status');
    const second = await adapter.runTurn({
      runId: 'run-1',
      nodeId: 'executor',
    });
    expect(second.events[0]?.type).toBe('usage');
    expect(adapter.recordedRequests.length).toBe(2);
    expect(adapter.name).toBe('mock-test');
    await adapter.close();
    expect(adapter.closed).toBe(true);

    const slow = createMockWorkerAdapter({ delayMs: 5000 });
    const pending = slow.runTurn({ runId: 'run-int', nodeId: 'executor' });
    await Promise.resolve();
    await slow.interrupt();
    const interrupted = await pending;
    expect(interrupted.ok).toBe(false);
    expect(interrupted.interrupted).toBe(true);
    expect(interrupted.status).toBe('interrupted');
    expect(
      interrupted.events.some((event) => event.type === 'status'),
    ).toBe(true);
    await slow.close();
  });
});
