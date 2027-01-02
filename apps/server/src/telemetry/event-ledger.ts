/**
 * Telemetry Event Ledger (Stage 4B Lane 2)
 *
 * Human/UI audit only — telemetry is NEVER injected into AI context. Normalized
 * events are written in a single-writer SQLite database (WAL) and mirrored as
 * compact JSONL lines under `<runsRoot>/<run_id>/events.jsonl`.
 */

import { Database } from 'bun:sqlite';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
} from 'node:fs';
import { dirname } from 'node:path';

export const TELEMETRY_EVENT_TYPES = [
  'thought',
  'read',
  'edit',
  'shell',
  'search',
  'usage',
  'gate',
  'waste',
  'status',
] as const;

export type TelemetryEventType = (typeof TELEMETRY_EVENT_TYPES)[number];

export interface TelemetryEventInput {
  run_id?: string;
  runId?: string;
  scope_id?: string | null;
  node_id?: string | null;
  event_type?: TelemetryEventType;
  eventType?: TelemetryEventType;
  commit_sha?: string | null;
  payload?: Record<string, unknown>;
  prompt_tokens?: number;
  cached_tokens?: number;
  uncached_tokens?: number;
  completion_tokens?: number;
  reasoning_tokens?: number;
  cache_hit_ratio?: number;
  estimated_cost_usd?: number;
  latency_ms?: number;
}

export interface RecordedTelemetryEvent {
  seq: number;
  run_id: string;
  scope_id: string | null;
  node_id: string | null;
  event_type: TelemetryEventType;
  commit_sha: string | null;
  payload: Record<string, unknown>;
  payload_json: string;
  prompt_tokens: number;
  cached_tokens: number;
  uncached_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  cache_hit_ratio: number;
  estimated_cost_usd: number;
  latency_ms: number;
  created_at: string;
}

export interface RunSummaryOptions {
  /** Ratio floor below which a warmed cache step counts as decayed. */
  cacheDropFloor?: number;
}

export interface TelemetryRunListEntry {
  runId: string;
  eventCount: number;
  totalCostUsd: number;
  passedGates: number;
  failedGates: number;
  firstAt: string;
  lastAt: string;
}

export interface TelemetryEventRow {
  id: number;
  run_id: string;
  scope_id: string | null;
  node_id: string | null;
  event_type: TelemetryEventType;
  payload: Record<string, unknown>;
  prompt_tokens: number;
  cached_tokens: number;
  completion_tokens: number;
  estimated_cost_usd: number;
  created_at: string;
}

export interface ListEventsOptions {
  sinceId?: number;
  limit?: number;
  scopeId?: string;
}

export interface RunSummary {
  runId: string;
  eventCount: number;
  totalCostUsd: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  totalUncachedTokens: number;
  totalCompletionTokens: number;
  avgCacheHitRatio: number;
  passedGates: number;
  failedGates: number;
  costPerPassedGate: number | null;
  wastedTokens: number;
  toolFootprint: {
    read: number;
    edit: number;
    shell: number;
    search: number;
  };
  cacheDecayDetected: boolean;
}

export const DEFAULT_CACHE_DROP_FLOOR = 0.85;

interface EventRow {
  seq: number;
  run_id: string;
  scope_id: string | null;
  node_id: string | null;
  event_type: string;
  commit_sha: string | null;
  payload_json: string;
  prompt_tokens: number;
  cached_tokens: number;
  uncached_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  cache_hit_ratio: number;
  estimated_cost_usd: number;
  latency_ms: number;
  created_at: string;
}

const ALLOWED_EVENT_TYPES = new Set<string>(TELEMETRY_EVENT_TYPES);

function roundNumber(value: number, places = 10): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function normalizeNonNegative(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return 0;
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;
    return parsed;
  }
  return 0;
}

function normalizeTokens(value: unknown): number {
  return Math.max(0, Math.trunc(normalizeNonNegative(value)));
}

function pickNumber(
  primary: unknown,
  secondary: unknown,
): number | undefined {
  if (typeof primary === 'number' && Number.isFinite(primary)) return primary;
  if (typeof secondary === 'number' && Number.isFinite(secondary)) {
    return secondary;
  }
  return undefined;
}

/** Validate and normalize a run id so it can never escape `runsRoot`. */
export function assertSafeRunId(runId: unknown): string {
  if (typeof runId !== 'string') {
    throw new Error('run_id must be a non-empty string');
  }
  const trimmed = runId.trim();
  if (
    trimmed === '' ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)
  ) {
    throw new Error(`Unsafe run_id rejected: ${runId}`);
  }
  return trimmed;
}

function isRetryOrRollbackPayload(payload: Record<string, unknown>): boolean {
  if (
    payload.retry === true ||
    payload.is_retry === true ||
    payload.rollback === true ||
    payload.wasted === true
  ) {
    return true;
  }
  if (typeof payload.attempt === 'number' && payload.attempt > 1) return true;
  if (typeof payload.attempt === 'string') {
    const attempt = Number(payload.attempt);
    if (Number.isFinite(attempt) && attempt > 1) return true;
  }
  const kind = payload.kind ?? payload.reason;
  if (typeof kind === 'string') {
    const normalized = kind.toLowerCase();
    if (normalized.includes('retry') || normalized.includes('rollback')) {
      return true;
    }
  }
  return false;
}

function gatePassed(payload: Record<string, unknown>): boolean | undefined {
  // Only an explicit boolean or a numeric exit code is a real gate result;
  // malformed/empty payloads are ignored rather than counted as failures.
  if (typeof payload.passed === 'boolean') return payload.passed;
  const exitCode = pickNumber(payload.exitCode, payload.exit_code);
  if (exitCode !== undefined) return exitCode === 0;
  return undefined;
}

/** Stable key identifying one retried step for waste de-duplication. */
function wasteDedupeKey(payload: Record<string, unknown>): string | undefined {
  const raw = payload.dedupe_key ?? payload.step_id;
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return undefined;
}

function serializePayloadValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(serializePayloadValue);
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const serialized = serializePayloadValue(item);
      if (serialized !== undefined) result[key] = serialized;
    }
    return result;
  }
  return value;
}

export class TelemetryLedger {
  private db: Database | null = null;
  private runsRoot = '';
  private telemetryListener?: (event: RecordedTelemetryEvent) => void;

  constructor(dbPath?: string, runsRoot?: string) {
    if (dbPath !== undefined && runsRoot !== undefined) {
      this.open(dbPath, runsRoot);
    }
  }

  static open(dbPath: string, runsRoot: string): TelemetryLedger {
    return new TelemetryLedger(dbPath, runsRoot);
  }

  open(dbPath: string, runsRoot: string): this {
    if (this.db) {
      throw new Error('TelemetryLedger is already open');
    }
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    const db = new Database(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS telemetry_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        scope_id TEXT,
        node_id TEXT,
        event_type TEXT NOT NULL,
        commit_sha TEXT,
        payload_json TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        uncached_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cache_hit_ratio REAL NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        latency_ms REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_telemetry_events_run
        ON telemetry_events(run_id, seq);
    `);
    this.db = db;
    this.runsRoot = runsRoot;
    return this;
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  setOnTelemetryEvent(
    listener: ((event: RecordedTelemetryEvent) => void) | undefined,
  ): void {
    this.telemetryListener = listener;
  }

  private requireDb(): Database {
    if (!this.db) throw new Error('TelemetryLedger is not open');
    return this.db;
  }

  /** Write one normalized event to SQLite and append its JSONL mirror line. */
  recordEvent(event: TelemetryEventInput): RecordedTelemetryEvent {
    const db = this.requireDb();
    const runId = assertSafeRunId(event.run_id ?? event.runId);
    const eventType = event.event_type ?? event.eventType;
    if (typeof eventType !== 'string' || !ALLOWED_EVENT_TYPES.has(eventType)) {
      throw new Error(`Unsupported telemetry event_type: ${String(eventType)}`);
    }
    const rawPayload = event.payload;
    if (
      rawPayload !== undefined &&
      (rawPayload === null ||
        typeof rawPayload !== 'object' ||
        Array.isArray(rawPayload))
    ) {
      throw new Error('payload must be a plain object');
    }
    const payload = (rawPayload ?? {}) as Record<string, unknown>;
    const payloadJson = JSON.stringify(serializePayloadValue(payload) ?? {});
    const createdAt = new Date().toISOString();
    const scopeId = event.scope_id ?? null;
    const nodeId = event.node_id ?? null;
    const commitSha = event.commit_sha ?? null;
    const nestedUsageRaw = (event as { usage?: unknown }).usage;
    const nestedUsage =
      nestedUsageRaw &&
      typeof nestedUsageRaw === 'object' &&
      !Array.isArray(nestedUsageRaw)
        ? (nestedUsageRaw as Record<string, unknown>)
        : {};
    const metric = (key: keyof TelemetryEventInput): number | undefined =>
      pickNumber(
        pickNumber(
          (event as Record<string, unknown>)[key],
          payload[key],
        ),
        nestedUsage[key],
      );

    const promptTokens = normalizeTokens(metric('prompt_tokens'));
    // Cached tokens cannot exceed the prompt; clamp so the hit ratio is 0..1.
    const cachedTokens = Math.min(
      normalizeTokens(metric('cached_tokens')),
      promptTokens,
    );
    const uncachedRaw = metric('uncached_tokens');
    const uncachedTokens =
      uncachedRaw !== undefined
        ? normalizeTokens(uncachedRaw)
        : Math.max(0, promptTokens - cachedTokens);
    const completionTokens = normalizeTokens(metric('completion_tokens'));
    const reasoningTokens = normalizeTokens(metric('reasoning_tokens'));
    const cacheRatioRaw = metric('cache_hit_ratio');
    const cacheHitRatio =
      cacheRatioRaw !== undefined
        ? Math.min(1, normalizeNonNegative(cacheRatioRaw))
        : promptTokens > 0
          ? cachedTokens / promptTokens
          : 0;
    const estimatedCostUsd = normalizeNonNegative(
      metric('estimated_cost_usd') ?? 0,
    );
    const latencyMs = normalizeNonNegative(metric('latency_ms') ?? 0);

    const runDir = `${this.runsRoot.replace(/[\\/]+$/, '')}/${runId}`;
    const eventsPath = `${runDir}/events.jsonl`;

    const insert = db.query(
      `INSERT INTO telemetry_events (
         run_id, scope_id, node_id, event_type, commit_sha, payload_json,
         prompt_tokens, cached_tokens, uncached_tokens, completion_tokens,
         reasoning_tokens, cache_hit_ratio, estimated_cost_usd, latency_ms,
         created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertRun = db.query(
      `INSERT INTO runs (run_id, created_at, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET updated_at = excluded.updated_at`,
    );

    const write = db.transaction((): RecordedTelemetryEvent => {
      insertRun.run(runId, createdAt, createdAt);
      const result = insert.run(
        runId,
        scopeId,
        nodeId,
        eventType,
        commitSha,
        payloadJson,
        promptTokens,
        cachedTokens,
        uncachedTokens,
        completionTokens,
        reasoningTokens,
        cacheHitRatio,
        estimatedCostUsd,
        latencyMs,
        createdAt,
      );
      const seq = Number(result.lastInsertRowid);
      return {
        seq,
        run_id: runId,
        scope_id: scopeId,
        node_id: nodeId,
        event_type: eventType,
        commit_sha: commitSha,
        payload,
        payload_json: payloadJson,
        prompt_tokens: promptTokens,
        cached_tokens: cachedTokens,
        uncached_tokens: uncachedTokens,
        completion_tokens: completionTokens,
        reasoning_tokens: reasoningTokens,
        cache_hit_ratio: cacheHitRatio,
        estimated_cost_usd: estimatedCostUsd,
        latency_ms: latencyMs,
        created_at: createdAt,
      };
    });
    const recorded = write.immediate();

    // Notify live listeners after the SQLite commit succeeds. Listener
    // failures must never break the write or the JSONL mirror.
    if (this.telemetryListener) {
      try {
        this.telemetryListener(recorded);
      } catch {
        // ignore listener failures
      }
    }

    // Mirror the committed event only after the SQLite transaction succeeds:
    // disk I/O never holds the BEGIN IMMEDIATE write lock, and a rolled-back
    // write can never leave a phantom JSONL line behind.
    mkdirSync(dirname(eventsPath), { recursive: true });
    const line: Record<string, unknown> = {
      seq: recorded.seq,
      run_id: recorded.run_id,
      scope_id: recorded.scope_id,
      node_id: recorded.node_id,
      event_type: recorded.event_type,
      commit_sha: recorded.commit_sha,
      payload: serializePayloadValue(recorded.payload) ?? {},
      prompt_tokens: recorded.prompt_tokens,
      cached_tokens: recorded.cached_tokens,
      uncached_tokens: recorded.uncached_tokens,
      completion_tokens: recorded.completion_tokens,
      reasoning_tokens: recorded.reasoning_tokens,
      cache_hit_ratio: recorded.cache_hit_ratio,
      estimated_cost_usd: recorded.estimated_cost_usd,
      latency_ms: recorded.latency_ms,
      created_at: recorded.created_at,
    };
    appendFileSync(eventsPath, `${JSON.stringify(line)}\n`, 'utf8');
    return recorded;
  }

  /** Recent runs ordered newest-first (by latest committed event). */
  listRuns(limit = 30): TelemetryRunListEntry[] {
    const db = this.requireDb();
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(200, Math.trunc(limit)))
      : 30;
    const rows = db
      .query<
        {
          run_id: string;
          event_count: number;
          total_cost_usd: number | null;
          first_at: string | null;
          last_at: string | null;
          last_seq: number | null;
        },
        [number]
      >(
        `SELECT run_id,
                COUNT(*) AS event_count,
                SUM(estimated_cost_usd) AS total_cost_usd,
                MIN(created_at) AS first_at,
                MAX(created_at) AS last_at,
                MAX(seq) AS last_seq
         FROM telemetry_events
         GROUP BY run_id
         ORDER BY last_seq DESC
         LIMIT ?`,
      )
      .all(safeLimit);
    const gateRowsQuery = db.query<
      { payload_json: string },
      [string]
    >(
      `SELECT payload_json FROM telemetry_events
       WHERE run_id = ? AND event_type = 'gate'`,
    );
    return rows.map((row) => {
      let passedGates = 0;
      let failedGates = 0;
      for (const gateRow of gateRowsQuery.all(row.run_id)) {
        let payload: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(gateRow.payload_json);
          if (
            parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed)
          ) {
            payload = parsed as Record<string, unknown>;
          }
        } catch {
          payload = {};
        }
        const passed = gatePassed(payload);
        if (passed === true) passedGates++;
        else if (passed === false) failedGates++;
      }
      return {
        runId: row.run_id,
        eventCount: Number(row.event_count ?? 0),
        totalCostUsd: roundNumber(
          normalizeNonNegative(row.total_cost_usd ?? 0),
        ),
        passedGates,
        failedGates,
        firstAt: row.first_at ?? '',
        lastAt: row.last_at ?? '',
      };
    });
  }

  /** Ordered telemetry rows for one run, optionally filtered after `sinceId`. */
  listEvents(
    runIdInput: string,
    options: ListEventsOptions = {},
  ): TelemetryEventRow[] {
    const db = this.requireDb();
    const runId = assertSafeRunId(runIdInput);
    const safeLimit =
      options.limit !== undefined && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.trunc(options.limit)))
        : 200;
    const sinceId =
      options.sinceId !== undefined && Number.isFinite(options.sinceId)
        ? Math.max(0, Math.trunc(options.sinceId))
        : 0;
    const conditions = ['run_id = ?', 'seq > ?'];
    const params: Array<string | number> = [runId, sinceId];
    if (options.scopeId !== undefined) {
      conditions.push('scope_id = ?');
      params.push(options.scopeId);
    }
    params.push(safeLimit);
    const rows = db
      .query<
        {
          seq: number;
          run_id: string;
          scope_id: string | null;
          node_id: string | null;
          event_type: string;
          payload_json: string;
          prompt_tokens: number;
          cached_tokens: number;
          completion_tokens: number;
          estimated_cost_usd: number;
          created_at: string;
        },
        Array<string | number>
      >(
        `SELECT seq, run_id, scope_id, node_id, event_type, payload_json,
                prompt_tokens, cached_tokens, completion_tokens,
                estimated_cost_usd, created_at
         FROM telemetry_events
         WHERE ${conditions.join(' AND ')}
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(...params);
    return rows.map((row) => {
      let payload: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(row.payload_json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }
      return {
        id: Number(row.seq),
        run_id: row.run_id,
        scope_id: row.scope_id,
        node_id: row.node_id,
        event_type: row.event_type as TelemetryEventType,
        payload,
        prompt_tokens: normalizeTokens(row.prompt_tokens),
        cached_tokens: normalizeTokens(row.cached_tokens),
        completion_tokens: normalizeTokens(row.completion_tokens),
        estimated_cost_usd: normalizeNonNegative(row.estimated_cost_usd),
        created_at: row.created_at,
      };
    });
  }

  summarizeRun(
    runIdInput: string,
    options: RunSummaryOptions = {},
  ): RunSummary {
    const db = this.requireDb();
    const runId = assertSafeRunId(runIdInput);
    const rows = db
      .query<EventRow, [string]>(
        `SELECT seq, run_id, scope_id, node_id, event_type, commit_sha,
                payload_json, prompt_tokens, cached_tokens, uncached_tokens,
                completion_tokens, reasoning_tokens, cache_hit_ratio,
                estimated_cost_usd, latency_ms, created_at
         FROM telemetry_events
         WHERE run_id = ?
         ORDER BY seq ASC`,
      )
      .all(runId);

    let totalCostUsd = 0;
    let totalPromptTokens = 0;
    let totalCachedTokens = 0;
    let totalUncachedTokens = 0;
    let totalCompletionTokens = 0;
    let passedGates = 0;
    let failedGates = 0;
    let wastedTokens = 0;
    let cacheDecayDetected = false;
    // Cache warmth is tracked per prefix/node so a legitimately cold new lane
    // does not look like decay of an already-warmed one.
    const warmedCacheKeys = new Set<string>();
    // Retry waste is counted once per dedupe_key/step_id across usage+waste.
    const countedWasteKeys = new Set<string>();
    const dropFloor = options.cacheDropFloor ?? DEFAULT_CACHE_DROP_FLOOR;
    const toolFootprint = { read: 0, edit: 0, shell: 0, search: 0 };

    for (const row of rows) {
      totalCostUsd += normalizeNonNegative(row.estimated_cost_usd);
      const promptTokens = normalizeTokens(row.prompt_tokens);
      const cachedTokens = Math.min(
        normalizeTokens(row.cached_tokens),
        promptTokens,
      );
      const completionTokens = normalizeTokens(row.completion_tokens);
      totalPromptTokens += promptTokens;
      totalCachedTokens += cachedTokens;
      totalUncachedTokens += normalizeTokens(row.uncached_tokens);
      totalCompletionTokens += completionTokens;

      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(row.payload_json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }

      if (row.event_type === 'gate') {
        const passed = gatePassed(payload);
        if (passed === true) passedGates++;
        else if (passed === false) failedGates++;
      } else if (
        row.event_type === 'read' ||
        row.event_type === 'edit' ||
        row.event_type === 'shell' ||
        row.event_type === 'search'
      ) {
        toolFootprint[row.event_type]++;
      } else if (row.event_type === 'usage') {
        const ratio = Math.min(1, normalizeNonNegative(row.cache_hit_ratio));
        // Group warmth by lane first (scope/node) so interleaved usage events
        // from parallel lanes never look like decay of each other; still track
        // distinct cache prefixes within a lane when present.
        const laneKey = row.scope_id ?? row.node_id ?? '__default__';
        const prefixKey = payload.prefix_hash ?? payload.static_prefix_hash;
        const decayKey =
          prefixKey !== undefined
            ? `${laneKey}::${String(prefixKey)}`
            : laneKey;
        if (warmedCacheKeys.has(decayKey) && ratio < dropFloor) {
          cacheDecayDetected = true;
        }
        if (ratio >= dropFloor && ratio > 0) {
          warmedCacheKeys.add(decayKey);
        }
        if (isRetryOrRollbackPayload(payload)) {
          const wasteKey = wasteDedupeKey(payload);
          if (wasteKey === undefined || !countedWasteKeys.has(wasteKey)) {
            wastedTokens += promptTokens + completionTokens;
            if (wasteKey !== undefined) countedWasteKeys.add(wasteKey);
          }
        }
      } else if (row.event_type === 'waste') {
        const wasted =
          pickNumber(payload.wasted_tokens, payload.tokens) ??
          pickNumber(payload.prompt_tokens, payload.total_tokens);
        const wasteKey = wasteDedupeKey(payload);
        if (
          wasted !== undefined &&
          (wasteKey === undefined || !countedWasteKeys.has(wasteKey))
        ) {
          wastedTokens += normalizeTokens(wasted);
          if (wasteKey !== undefined) countedWasteKeys.add(wasteKey);
        }
      }
    }

    const avgCacheHitRatio =
      totalPromptTokens > 0
        ? roundNumber(Math.min(1, totalCachedTokens / totalPromptTokens))
        : 0;
    return {
      runId,
      eventCount: rows.length,
      totalCostUsd: roundNumber(totalCostUsd),
      totalPromptTokens,
      totalCachedTokens,
      totalUncachedTokens,
      totalCompletionTokens,
      avgCacheHitRatio: roundNumber(avgCacheHitRatio),
      passedGates,
      failedGates,
      costPerPassedGate:
        passedGates > 0 ? roundNumber(totalCostUsd / passedGates) : null,
      wastedTokens,
      toolFootprint,
      cacheDecayDetected,
    };
  }

  /** Fast sum query used by v1.8 global `budget_total_run_usd` checks. */
  getTotalSpendUsd(runIdInput: string): number {
    const db = this.requireDb();
    const runId = assertSafeRunId(runIdInput);
    const row = db
      .query<{ total: number | null }, [string]>(
        `SELECT SUM(estimated_cost_usd) AS total
         FROM telemetry_events
         WHERE run_id = ?`,
      )
      .get(runId);
    return roundNumber(normalizeNonNegative(row?.total ?? 0));
  }
}

/** Create a temporary ledger location (kept for convenience in tests/tools). */
export function createTempRunsRoot(prefix = 'sorche-runs-'): string {
  return mkdtempSync(`/tmp/${prefix}`);
}
