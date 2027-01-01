/**
 * Model Pricing Cache (Stage 4B Lane 2)
 *
 * Caches per-model token prices in `model_pricing` (SQLite, WAL) with a 24h
 * freshness window. Network refresh targets the OpenRouter models endpoint by
 * default; tests may inject `fetcher` for fully offline execution.
 */

import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface ModelPricingRecord {
  modelId: string;
  promptPerMillionUsd: number;
  cachedReadPerMillionUsd: number;
  completionPerMillionUsd: number;
  reasoningPerMillionUsd?: number;
  fetchedAt: string;
}

export type PricingFetcher = (url: string) => Promise<unknown>;

export interface RefreshPricingOptions {
  endpointUrl?: string;
  fetcher?: PricingFetcher;
  /** Cache freshness TTL in milliseconds (default 24h). */
  ttlMs?: number;
  /** Bypass TTL and force a network refresh. */
  force?: boolean;
}

export interface RefreshPricingResult {
  models: ModelPricingRecord[];
  refreshed: boolean;
  source: 'cache' | 'network';
  fetchedCount: number;
}

export interface UsageTokens {
  prompt_tokens?: number;
  promptTokens?: number;
  cached_tokens?: number;
  cachedTokens?: number;
  completion_tokens?: number;
  completionTokens?: number;
  reasoning_tokens?: number;
  reasoningTokens?: number;
}

export interface UsageCostBreakdown {
  prompt_tokens: number;
  cached_tokens: number;
  uncached_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  cache_hit_ratio: number;
  estimated_cost_usd: number;
}

export const DEFAULT_OPENROUTER_MODELS_URL =
  'https://openrouter.ai/api/v1/models';
export const DEFAULT_PRICING_TTL_MS = 24 * 60 * 60 * 1000;

interface PricingRow {
  model_id: string;
  prompt_per_million_usd: number;
  cached_read_per_million_usd: number;
  completion_per_million_usd: number | null;
  reasoning_per_million_usd: number | null;
  fetched_at: string;
}

function normalizeUsd(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return undefined;
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return undefined;
    return parsed;
  }
  return undefined;
}

function perTokenToPerMillion(value: unknown): number | undefined {
  const perToken = normalizeUsd(value);
  if (perToken === undefined) return undefined;
  return roundCost(perToken * 1_000_000);
}

function roundCost(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1e12) / 1e12;
}

function parsePricingPayload(payload: unknown): ModelPricingRecord[] {
  const rows =
    payload &&
    typeof payload === 'object' &&
    Array.isArray((payload as { data?: unknown }).data)
      ? ((payload as { data: unknown[] }).data)
      : Array.isArray(payload)
        ? payload
        : [];
  const fetchedAt = new Date().toISOString();
  const models: ModelPricingRecord[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const idValue = entry.id ?? entry.modelId ?? entry.model_id;
    if (typeof idValue !== 'string' || idValue.trim() === '') continue;
    const modelId = idValue.trim();
    if (seen.has(modelId)) continue;
    const pricingRaw = entry.pricing;
    if (!pricingRaw || typeof pricingRaw !== 'object') continue;
    const pricing = pricingRaw as Record<string, unknown>;
    const prompt = perTokenToPerMillion(pricing.prompt);
    if (prompt === undefined) continue;
    // A model without a valid completion price would silently bill $0 for all
    // output, so skip it rather than under-report. An explicit "0"/0 is valid.
    const completion = perTokenToPerMillion(pricing.completion);
    if (completion === undefined) continue;
    const cachedRead =
      perTokenToPerMillion(pricing.input_cache_read) ??
      perTokenToPerMillion(pricing.cache_read) ??
      prompt;
    const reasoning =
      perTokenToPerMillion(pricing.internal_reasoning) ??
      perTokenToPerMillion(pricing.reasoning);
    const record: ModelPricingRecord = {
      modelId,
      promptPerMillionUsd: prompt,
      cachedReadPerMillionUsd: cachedRead,
      completionPerMillionUsd: completion,
      ...(reasoning !== undefined
        ? { reasoningPerMillionUsd: reasoning }
        : {}),
      fetchedAt,
    };
    seen.add(modelId);
    models.push(record);
  }
  return models;
}

async function defaultFetcher(url: string): Promise<unknown> {
  const response = await globalThis.fetch(url);
  if (!response.ok) {
    throw new Error(
      `Pricing refresh failed: HTTP ${response.status} ${response.statusText}`,
    );
  }
  return await response.json();
}

async function resolveFetcherPayload(
  fetcher: PricingFetcher,
  url: string,
): Promise<unknown> {
  const result = await fetcher(url);
  if (
    result &&
    typeof result === 'object' &&
    typeof (result as { json?: unknown }).json === 'function'
  ) {
    const response = result as {
      ok?: boolean;
      status?: number;
      statusText?: string;
      json: () => Promise<unknown>;
    };
    if (response.ok === false) {
      throw new Error(
        `Pricing refresh failed: HTTP ${response.status ?? 'error'} ${
          response.statusText ?? ''
        }`.trim(),
      );
    }
    return await response.json();
  }
  return result;
}

function openDatabase(dbPath: string): Database {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_pricing (
      model_id TEXT PRIMARY KEY,
      prompt_per_million_usd REAL NOT NULL,
      cached_read_per_million_usd REAL NOT NULL,
      completion_per_million_usd REAL NOT NULL,
      reasoning_per_million_usd REAL,
      fetched_at TEXT NOT NULL
    );
  `);
  return db;
}

function rowToRecord(row: PricingRow): ModelPricingRecord {
  return {
    modelId: row.model_id,
    promptPerMillionUsd: row.prompt_per_million_usd,
    cachedReadPerMillionUsd: row.cached_read_per_million_usd,
    completionPerMillionUsd: row.completion_per_million_usd ?? 0,
    ...(row.reasoning_per_million_usd !== null
      ? { reasoningPerMillionUsd: row.reasoning_per_million_usd }
      : {}),
    fetchedAt: row.fetched_at,
  };
}

function readCachedRows(db: Database): ModelPricingRecord[] {
  const rows = db
    .query<PricingRow, []>(
      `SELECT model_id, prompt_per_million_usd, cached_read_per_million_usd,
              completion_per_million_usd, reasoning_per_million_usd, fetched_at
       FROM model_pricing
       ORDER BY model_id ASC`,
    )
    .all();
  return rows.map(rowToRecord);
}

/** Refresh or read the cached model pricing table. */
export async function refreshPricingCache(
  dbPath: string,
  options: RefreshPricingOptions = {},
): Promise<RefreshPricingResult> {
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_PRICING_TTL_MS);
  const force = options.force === true;
  const endpointUrl = options.endpointUrl ?? DEFAULT_OPENROUTER_MODELS_URL;
  const db = openDatabase(dbPath);
  try {
    const cached = readCachedRows(db);
    if (!force && cached.length > 0) {
      const freshest = cached.reduce((latest, row) => {
        const time = Date.parse(row.fetchedAt);
        return Number.isFinite(time) && time > latest ? time : latest;
      }, Number.NEGATIVE_INFINITY);
      if (
        Number.isFinite(freshest) &&
        Date.now() - freshest < ttlMs
      ) {
        return {
          models: cached,
          refreshed: false,
          source: 'cache',
          fetchedCount: 0,
        };
      }
    }

    const fetcher = options.fetcher ?? defaultFetcher;
    const payload = await resolveFetcherPayload(fetcher, endpointUrl);
    const fetched = parsePricingPayload(payload);
    const upsert = db.query(
      `INSERT INTO model_pricing (
         model_id, prompt_per_million_usd, cached_read_per_million_usd,
         completion_per_million_usd, reasoning_per_million_usd, fetched_at
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(model_id) DO UPDATE SET
         prompt_per_million_usd = excluded.prompt_per_million_usd,
         cached_read_per_million_usd = excluded.cached_read_per_million_usd,
         completion_per_million_usd = excluded.completion_per_million_usd,
         reasoning_per_million_usd = excluded.reasoning_per_million_usd,
         fetched_at = excluded.fetched_at`,
    );
    const writeAll = db.transaction((records: ModelPricingRecord[]) => {
      for (const record of records) {
        upsert.run(
          record.modelId,
          record.promptPerMillionUsd,
          record.cachedReadPerMillionUsd,
          record.completionPerMillionUsd,
          record.reasoningPerMillionUsd ?? null,
          record.fetchedAt,
        );
      }
    });
    writeAll.immediate(fetched);
    return {
      models: readCachedRows(db),
      refreshed: true,
      source: 'network',
      fetchedCount: fetched.length,
    };
  } finally {
    db.close();
  }
}

/**
 * Calculate token cost deterministically from a pricing record. Non-finite or
 * negative inputs are clamped to zero so the result is never NaN/negative.
 */
export function calculateUsageCost(
  usage: UsageTokens,
  pricing: Pick<
    ModelPricingRecord,
    | 'promptPerMillionUsd'
    | 'cachedReadPerMillionUsd'
    | 'completionPerMillionUsd'
    | 'reasoningPerMillionUsd'
  >,
): UsageCostBreakdown {
  const tokenCount = (value: unknown): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
    return Math.max(0, Math.trunc(value));
  };
  const rate = (value: unknown): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
    return Math.max(0, value);
  };

  const promptTokens = tokenCount(usage.prompt_tokens ?? usage.promptTokens);
  // Cached tokens are a subset of the prompt; never let them exceed it so the
  // hit ratio stays within [0, 1] and cached reads are not double-billed.
  const cachedTokens = Math.min(
    tokenCount(usage.cached_tokens ?? usage.cachedTokens),
    promptTokens,
  );
  const completionTokens = tokenCount(
    usage.completion_tokens ?? usage.completionTokens,
  );
  const reasoningTokens = tokenCount(
    usage.reasoning_tokens ?? usage.reasoningTokens,
  );
  const uncachedTokens = Math.max(0, promptTokens - cachedTokens);
  const cacheHitRatio =
    promptTokens > 0 ? cachedTokens / promptTokens : 0;

  // Reasoning tokens are a subset of completion tokens in OpenAI/OpenRouter
  // payloads: split them out instead of charging both buckets in full.
  const hasReasoningRate = pricing.reasoningPerMillionUsd !== undefined;
  const billedCompletionTokens = hasReasoningRate
    ? Math.max(0, completionTokens - reasoningTokens)
    : completionTokens;
  const billedReasoningTokens = hasReasoningRate
    ? Math.min(reasoningTokens, completionTokens)
    : 0;

  const promptCost =
    (uncachedTokens / 1_000_000) * rate(pricing.promptPerMillionUsd);
  const cachedCost =
    (cachedTokens / 1_000_000) * rate(pricing.cachedReadPerMillionUsd);
  const completionCost =
    (billedCompletionTokens / 1_000_000) *
    rate(pricing.completionPerMillionUsd);
  const reasoningCost =
    (billedReasoningTokens / 1_000_000) *
    rate(pricing.reasoningPerMillionUsd);
  const estimatedCost = roundCost(
    promptCost + cachedCost + completionCost + reasoningCost,
  );

  return {
    prompt_tokens: promptTokens,
    cached_tokens: cachedTokens,
    uncached_tokens: uncachedTokens,
    completion_tokens: completionTokens,
    reasoning_tokens: reasoningTokens,
    cache_hit_ratio: cacheHitRatio,
    estimated_cost_usd: estimatedCost,
  };
}
