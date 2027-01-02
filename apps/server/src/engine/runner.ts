/**
 * Control Plane Runner (Stage 4C Lane 3, v1.8)
 *
 * Single coordinator that runs the scope board:
 *  - zero-token preflight + static DAG cycle validation;
 *  - startup recovery (integration worktree + stale leases);
 *  - sequential/parallel lane admission respecting `flow.parallel`;
 *  - budget enforcement per lane and per run (v1.8 §7);
 *  - worker turn -> gate -> merge queue -> DONE transitions;
 *  - human control actions (unblock, discard quarantine, pause/resume/abort).
 *
 * All collaborators are injected so tests run on `/tmp` + SQLite with mock
 * adapters and zero network access.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { SharedRateLimiter } from '../adapters/rate-limiter';
import {
  assembleCacheSafePrompt,
  type WorkerAdapter,
  type WorkerEvent,
  type WorkerTurnResult,
} from '../adapters/worker-adapter';
import { runPreflight, type PreflightIssue } from '../governance/governance-loader';
import { renderActiveContext } from '../governance/progress-sync';
import {
  TELEMETRY_EVENT_TYPES,
  TelemetryLedger,
  type TelemetryEventType,
} from '../telemetry/event-ledger';
import {
  calculateUsageCost,
  type ModelPricingRecord,
} from '../telemetry/pricing-cache';
import { resolveErrorRecovery } from './fallback-router';
import { runGate, type GateResult } from './gate';
import {
  enqueueMerge,
  processNextMerge,
  recoverIntegrationWorktree,
} from './merge-queue';
import {
  routeNextStep,
  type RouterEdge,
  type RouterFlow,
  type RouterNode,
} from './router';
import {
  allocateLaneResources,
  GateSemaphore,
  propagateContractChange,
  selectNextRunnableScopes,
  validateStaticDag,
  type LaneResources,
} from './scope-scheduler';
import type { ScopeRecord, ScopeStore } from './scope-store';
import { resolveContainedPath } from '../shared/safe-path';

export interface RunnerParallelConfig {
  enabled?: boolean;
  max_parallel_lanes?: number;
  max_concurrent_gates?: number;
  lane_start_stagger_ms?: number;
  state_dir?: string;
  integration_branch?: string;
  integration_worktree?: string;
  lease_heartbeat_ms?: number;
  lease_stale_timeout_ms?: number;
  auto_reclaim_clean_lease?: boolean;
  merge_strategy?: string;
  max_rebase_attempts?: number;
  detect_semantic_stale_base?: boolean;
  detect_wfg_deadlock?: boolean;
  global_serialized_paths?: string[];
  progress_projection_mode?: string;
  wait_on_locked_origin?: boolean;
  budget_per_lane_usd?: number;
  budget_total_run_usd?: number;
  [key: string]: unknown;
}

export interface RunnerFlowNode extends RouterNode {
  id: string;
  role?: string;
  gate_cmd?: string;
  allowed_paths?: string[];
  denied_paths?: string[];
  skills?: string[];
  adapter?: string;
  driver?: string;
  worker_adapter?: string;
}

export interface RunnerFlowConfig extends RouterFlow {
  version?: string;
  parallel?: RunnerParallelConfig;
  nodes?: RunnerFlowNode[];
  edges?: RouterEdge[];
  router?: RouterFlow['router'];
  extension_policy?: RouterFlow['extension_policy'];
  docs?: Record<string, unknown>;
  module_groups?: Array<Record<string, unknown>>;
  error_recovery?: Record<string, unknown>;
  bootstrap?: {
    layout_mode?: string;
    brief_dir?: string;
    sorche_dir?: string;
    require_user_signoff?: boolean;
    freeze_after_signoff?: string[];
    [key: string]: unknown;
  };
  governance?: Record<string, unknown>;
  gate_cmd?: string;
  gate_timeout_ms?: number;
  default_model?: string;
  [key: string]: unknown;
}

export type RunnerPricingEntry =
  | ModelPricingRecord
  | {
      promptPerMillionUsd?: number;
      cachedReadPerMillionUsd?: number;
      completionPerMillionUsd?: number;
      reasoningPerMillionUsd?: number;
      prompt_per_million_usd?: number;
      cached_read_per_million_usd?: number;
      completion_per_million_usd?: number;
      reasoning_per_million_usd?: number;
    };

export interface RunnerDeps {
  flow: RunnerFlowConfig;
  projectRoot: string;
  store: ScopeStore;
  ledger: TelemetryLedger;
  adapters: Record<string, WorkerAdapter>;
  resolveAdapter?: (
    node: RunnerFlowNode,
    scope?: ScopeRecord,
  ) => WorkerAdapter | string;
  runId?: string;
  rateLimiters?: Record<string, SharedRateLimiter>;
  pricingByModel?: Record<string, RunnerPricingEntry>;
  gateSemaphore?: GateSemaphore;
  runsRoot?: string;
  tmpBaseDir?: string;
  progressPath?: string;
  worktreeRoot?: string;
  workspaceRoot?: string;
  integrationBranch?: string;
  integrationWorktree?: string;
  gateCmd?: string;
  preflight?: boolean;
  runPreflight?: boolean;
  enablePreflight?: boolean;
  preflightEnabled?: boolean;
  skipPreflight?: boolean;
  createLaneWorktree?: boolean;
  maxIterations?: number;
  maxMergeDrain?: number;
  onStatus?: (status: Record<string, unknown>) => void;
  [key: string]: unknown;
}

export interface RunnerResult {
  ok: boolean;
  runId: string;
  status:
    | 'completed'
    | 'blocked'
    | 'paused'
    | 'aborted'
    | 'budget_breach'
    | 'preflight_failed'
    | 'dag_cycle'
    | 'error';
  reason?: string;
  cycle?: string[];
  preflightIssues?: PreflightIssue[];
  completedScopes: string[];
  blockedScopes: string[];
  adapterCalls: number;
  totalSpendUsd: number;
  laneSpendUsd: Record<string, number>;
  gatesExecuted: number;
  maxConcurrentGates: number;
}

export interface RunnerControlResult {
  ok: boolean;
  scope?: ScopeRecord;
  seq?: number;
  reason?: string;
  removedPaths?: string[];
}

interface LaneRuntime {
  scopeId: string;
  nodeId: string;
  leaseEpoch: number;
  adapter: WorkerAdapter;
  adapterKey: string;
  sessionId: string;
  worktreePath: string;
  baseSha: string;
  resources: LaneResources;
  startedAt: number;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function safeComponent(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]/g, '_');
  return sanitized === '' || sanitized === '.' || sanitized === '..'
    ? '_'
    : sanitized;
}

function isTelemetryEventType(value: string): value is TelemetryEventType {
  return (TELEMETRY_EVENT_TYPES as readonly string[]).includes(value);
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Safely remove a quarantine patch strictly contained inside `runsRoot`. */
export function discardQuarantinePatch(
  runsRoot: string,
  scopeId: string,
  runId?: string,
): string[] {
  let root: string;
  try {
    root = resolveContainedPath(runsRoot, '.', {
      allowRoot: true,
      mustExist: true,
    });
  } catch {
    return [];
  }
  const targetName = `quarantine-${safeComponent(scopeId)}.patch`;
  const candidates: string[] = [];
  const tryAdd = (relativeCandidate: string): void => {
    const lexical = resolve(root, relativeCandidate);
    let stat;
    try {
      stat = lstatSync(lexical);
    } catch {
      return;
    }
    // Never follow symlinks or delete non-regular files.
    if (stat.isSymbolicLink() || !stat.isFile()) return;
    let resolved: string;
    try {
      resolved = resolveContainedPath(root, relativeCandidate, {
        mustExist: true,
      });
    } catch {
      return;
    }
    let resolvedStat;
    try {
      resolvedStat = lstatSync(resolved);
    } catch {
      return;
    }
    if (resolvedStat.isSymbolicLink() || !resolvedStat.isFile()) return;
    candidates.push(resolved);
  };
  if (
    runId &&
    runId.trim() !== '' &&
    !runId.includes('/') &&
    !runId.includes('\\') &&
    !runId.includes('..')
  ) {
    tryAdd(`${runId}/${targetName}`);
  }
  try {
    for (const entry of readdirSync(root)) {
      const dirPath = resolve(root, entry);
      let dirStat;
      try {
        dirStat = lstatSync(dirPath);
      } catch {
        continue;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      tryAdd(`${entry}/${targetName}`);
    }
  } catch {
    // ignore unreadable runs root
  }
  const removed: string[] = [];
  for (const candidate of new Set(candidates)) {
    try {
      rmSync(candidate, { force: true });
      removed.push(candidate);
    } catch {
      // ignore removal failures
    }
  }
  return removed;
}

/** Transition a blocked scope back to `=TODO` and clear its sub_reason. */
export function applyUnblockScope(
  store: ScopeStore,
  scopeId: string,
): RunnerControlResult {
  const scope = store.getScope(scopeId);
  if (!scope) return { ok: false, reason: 'not_found' };
  if (scope.status !== '=BLK') {
    return { ok: false, reason: 'invalid_state' };
  }
  const result = store.transitionScope(scopeId, scope.active_epoch, {
    status: '=TODO',
    phase: '',
    sub_reason: '',
    metadata: { action: 'unblock' },
  });
  if (!result.ok) {
    return {
      ok: false,
      reason: result.reason === 'not_found' ? 'not_found' : 'stale_epoch',
    };
  }
  return { ok: true, scope: result.scope, seq: result.seq };
}

/** Remove a quarantine patch and re-queue the scope as `=TODO`. */
export function applyDiscardQuarantineAndRequeue(
  store: ScopeStore,
  scopeId: string,
  runsRoot: string,
  runId?: string,
): RunnerControlResult {
  const scope = store.getScope(scopeId);
  if (!scope) return { ok: false, reason: 'not_found' };
  if (scope.status !== '=BLK') {
    return { ok: false, reason: 'invalid_state' };
  }
  const removedPaths = discardQuarantinePatch(runsRoot, scopeId, runId);
  const result = store.transitionScope(scopeId, scope.active_epoch, {
    status: '=TODO',
    phase: '',
    sub_reason: '',
    rebase_attempts: 0,
    metadata: { action: 'discard_quarantine' },
  });
  if (!result.ok) {
    return {
      ok: false,
      reason: result.reason === 'not_found' ? 'not_found' : 'stale_epoch',
      removedPaths,
    };
  }
  return { ok: true, scope: result.scope, seq: result.seq, removedPaths };
}

/** Re-queue a scope for planner-side rerouting. */
export function applyReroutePlanner(
  store: ScopeStore,
  scopeId: string,
  entryNode?: string,
): RunnerControlResult {
  const scope = store.getScope(scopeId);
  if (!scope) return { ok: false, reason: 'not_found' };
  const result = store.transitionScope(scopeId, scope.active_epoch, {
    status: '=TODO',
    phase: 'planner_reroute',
    sub_reason: '',
    metadata: {
      action: 'reroute_planner',
      ...(entryNode ? { entry_node: entryNode } : {}),
    },
  });
  if (!result.ok) {
    return {
      ok: false,
      reason: result.reason === 'not_found' ? 'not_found' : 'stale_epoch',
    };
  }
  return { ok: true, scope: result.scope, seq: result.seq };
}

export class Runner {
  readonly runId: string;
  private readonly deps: RunnerDeps;
  private readonly flow: RunnerFlowConfig;
  private readonly projectRoot: string;
  private readonly store: ScopeStore;
  private readonly ledger: TelemetryLedger;
  private readonly adapters: Record<string, WorkerAdapter>;
  private readonly parallel: RunnerParallelConfig;
  private readonly runsRoot: string;
  private readonly progressPath: string;
  private readonly tmpBaseDir: string;
  private readonly worktreeRoot: string;
  private readonly workspaceRoot: string;
  private readonly integrationBranch: string;
  private readonly integrationWorktree: string;
  private readonly sorcheDir: string;
  private readonly gateSemaphore: GateSemaphore;
  private readonly perLaneBudgetUsd: number;
  private readonly totalBudgetUsd: number;
  private readonly effectiveMaxParallel: number;
  private readonly pricingByModel: Record<string, RunnerPricingEntry>;

  private paused = false;
  private aborted = false;
  private running = false;
  private totalBudgetBreached = false;
  private resumeResolver: (() => void) | null = null;
  private activeLanes = new Map<string, LaneRuntime>();
  private launchingScopes = new Set<string>();
  private blockedScopes = new Map<string, string>();
  private laneSpendUsd = new Map<string, number>();
  private adapterCalls = 0;
  private gatesExecuted = 0;
  private runningGates = 0;
  private maxConcurrentGates = 0;
  private laneWorktreeCounter = 0;
  private createdWorktrees: string[] = [];
  private mergeChain: Promise<void> = Promise.resolve();
  private retryCounts = new Map<string, number>();
  private preflightAgents: Partial<Record<string, string>> = {};
  private laneIndexCounter = 0;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
    this.flow = deps.flow ?? {};
    this.projectRoot = resolve(deps.projectRoot);
    this.store = deps.store;
    this.ledger = deps.ledger;
    this.adapters = deps.adapters ?? {};
    this.parallel = this.flow.parallel ?? {};
    this.runId =
      deps.runId ??
      `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.sorcheDir =
      typeof this.flow.bootstrap?.sorche_dir === 'string' &&
      this.flow.bootstrap.sorche_dir.trim() !== ''
        ? this.flow.bootstrap.sorche_dir
        : '.sorche';
    this.runsRoot = resolve(
      deps.runsRoot ?? resolve(this.projectRoot, this.sorcheDir, 'runs'),
    );
    const governanceConfig = this.flow.governance as
      | { progress?: { path?: unknown } }
      | undefined;
    const configuredProgressPath =
      typeof governanceConfig?.progress?.path === 'string' &&
      governanceConfig.progress.path.trim() !== ''
        ? governanceConfig.progress.path
        : 'workspace/governance/docs/PROGRESS.md';
    this.progressPath = resolve(
      this.projectRoot,
      deps.progressPath ?? configuredProgressPath,
    );
    this.tmpBaseDir = resolve(deps.tmpBaseDir ?? resolve(this.runsRoot, 'tmp'));
    this.worktreeRoot = resolve(
      deps.worktreeRoot ?? resolve(this.runsRoot, 'worktrees'),
    );
    this.workspaceRoot = resolve(
      deps.workspaceRoot ?? resolve(this.projectRoot, 'workspace'),
    );
    this.integrationBranch =
      deps.integrationBranch ??
      this.parallel.integration_branch ??
      'integration/run';
    this.integrationWorktree =
      deps.integrationWorktree ??
      this.parallel.integration_worktree ??
      `${this.sorcheDir}/worktrees/_integration`;
    this.perLaneBudgetUsd = Math.max(
      0,
      asNumber(this.parallel.budget_per_lane_usd) ?? 0,
    );
    this.totalBudgetUsd = Math.max(
      0,
      asNumber(this.parallel.budget_total_run_usd) ?? 0,
    );
    this.effectiveMaxParallel =
      this.parallel.enabled === true
        ? Math.max(1, Math.floor(asNumber(this.parallel.max_parallel_lanes) ?? 2))
        : 1;
    this.gateSemaphore =
      deps.gateSemaphore ??
      new GateSemaphore(
        Math.max(
          1,
          Math.floor(asNumber(this.parallel.max_concurrent_gates) ?? 1),
        ),
      );
    this.pricingByModel = deps.pricingByModel ?? {};
  }

  isParallelEnabled(): boolean {
    return this.parallel.enabled === true;
  }

  getActiveLaneCount(): number {
    return this.activeLanes.size;
  }

  private recordStatus(
    scopeId: string | null,
    payload: Record<string, unknown>,
  ): void {
    try {
      this.ledger.recordEvent({
        run_id: this.runId,
        scope_id: scopeId,
        event_type: 'status',
        payload,
      });
    } catch {
      // Status telemetry is best effort.
    }
    try {
      this.deps.onStatus?.(payload);
    } catch {
      // listener errors must never break the runner
    }
  }

  private safeTransition(
    scopeId: string,
    epoch: number,
    patch: Parameters<ScopeStore['transitionScope']>[2],
  ): boolean {
    try {
      const result = this.store.transitionScope(scopeId, epoch, patch);
      return result.ok;
    } catch {
      return false;
    }
  }

  private markLaneBlocked(
    scopeId: string,
    leaseEpoch: number,
    reason: string,
    phase: string,
  ): boolean {
    if (this.blockedScopes.has(scopeId)) return false;
    this.blockedScopes.set(scopeId, reason);
    if (leaseEpoch > 0) {
      this.safeTransition(scopeId, leaseEpoch, {
        status: '=BLK',
        sub_reason: reason,
        phase,
        metadata: { reason },
      });
    }
    return true;
  }

  private renderProgressActiveSlice(): string {
    try {
      if (!existsSync(this.progressPath)) return '';
      const markdown = readFileSync(this.progressPath, 'utf8');
      return renderActiveContext(markdown).trim();
    } catch {
      // Missing/malformed active section must not abort the lane; Slot 2 is
      // simply empty until governance produces a single =ACT section.
      return '';
    }
  }

  private resolvePricing(
    modelSpec: string | undefined,
    providerID?: string,
    modelID?: string,
  ): ModelPricingRecord | undefined {
    if (!modelSpec && !modelID) return undefined;
    const keys = [
      modelSpec,
      providerID && modelID ? `${providerID}/${modelID}` : undefined,
      modelID,
      providerID,
    ].filter((key): key is string => typeof key === 'string' && key !== '');
    for (const key of keys) {
      const raw = this.pricingByModel[key];
      if (!raw) continue;
      const entry = raw as RunnerPricingEntry & Record<string, unknown>;
      const prompt =
        asNumber(entry.promptPerMillionUsd) ??
        asNumber(entry.prompt_per_million_usd);
      const completion =
        asNumber(entry.completionPerMillionUsd) ??
        asNumber(entry.completion_per_million_usd) ??
        asNumber((entry as { completionPerMillionUsd?: unknown }).completionPerMillionUsd);
      if (prompt === undefined || completion === undefined) continue;
      const cached =
        asNumber(entry.cachedReadPerMillionUsd) ??
        asNumber(entry.cached_read_per_million_usd) ??
        prompt;
      const reasoning =
        asNumber(entry.reasoningPerMillionUsd) ??
        asNumber(entry.reasoning_per_million_usd);
      const record = raw as Partial<ModelPricingRecord>;
      return {
        modelId: record.modelId ?? key,
        promptPerMillionUsd: prompt,
        cachedReadPerMillionUsd: cached,
        completionPerMillionUsd: completion,
        ...(reasoning !== undefined
          ? { reasoningPerMillionUsd: reasoning }
          : {}),
        fetchedAt: record.fetchedAt ?? new Date().toISOString(),
      };
    }
    return undefined;
  }

  private normalizeUsage(
    event: WorkerEvent,
    modelSpec: string | undefined,
  ): {
    payload: Record<string, unknown>;
    promptTokens: number;
    cachedTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    costUsd: number;
  } {
    const rawPayload =
      event.payload && typeof event.payload === 'object'
        ? (event.payload as Record<string, unknown>)
        : {};
    const nestedUsage =
      rawPayload.usage && typeof rawPayload.usage === 'object'
        ? (rawPayload.usage as Record<string, unknown>)
        : (event as Record<string, unknown>).usage &&
            typeof (event as Record<string, unknown>).usage === 'object'
          ? ((event as Record<string, unknown>).usage as Record<string, unknown>)
          : undefined;
    const raw: Record<string, unknown> = nestedUsage
      ? { ...nestedUsage, ...rawPayload }
      : rawPayload;
    const eventCost =
      (event as Record<string, unknown>).estimated_cost_usd ??
      (event as Record<string, unknown>).cost_usd ??
      (event as Record<string, unknown>).cost;
    const promptTokens = Math.max(
      0,
      Math.trunc(
        asNumber(
          raw.prompt_tokens ??
            raw.promptTokens ??
            raw.input_tokens ??
            raw.input,
        ) ?? 0,
      ),
    );
    const cachedTokens = Math.min(
      promptTokens,
      Math.max(
        0,
        Math.trunc(
          asNumber(raw.cached_tokens ?? raw.cachedTokens ?? raw.cache_read) ??
            0,
        ),
      ),
    );
    const completionTokens = Math.max(
      0,
      Math.trunc(
        asNumber(
          raw.completion_tokens ??
            raw.completionTokens ??
            raw.output_tokens ??
            raw.output,
        ) ?? 0,
      ),
    );
    const reasoningTokens = Math.max(
      0,
      Math.trunc(
        asNumber(raw.reasoning_tokens ?? raw.reasoningTokens) ?? 0,
      ),
    );
    let costUsd =
      asNumber(
        raw.estimated_cost_usd ??
          raw.estimatedCostUsd ??
          raw.cost_usd ??
          raw.cost ??
          raw.total_cost ??
          eventCost,
      ) ?? 0;
    const pricing = this.resolvePricing(
      modelSpec,
      typeof raw.providerID === 'string' ? raw.providerID : undefined,
      typeof raw.modelID === 'string' ? raw.modelID : undefined,
    );
    if (
      pricing &&
      costUsd <= 0 &&
      (promptTokens > 0 || completionTokens > 0 || reasoningTokens > 0)
    ) {
      const computed = calculateUsageCost(
        {
          prompt_tokens: promptTokens,
          cached_tokens: cachedTokens,
          completion_tokens: completionTokens,
          reasoning_tokens: reasoningTokens,
        },
        pricing,
      );
      costUsd = computed.estimated_cost_usd;
    }
    const payload: Record<string, unknown> = {
      ...raw,
      prompt_tokens: promptTokens,
      cached_tokens: cachedTokens,
      uncached_tokens: Math.max(0, promptTokens - cachedTokens),
      completion_tokens: completionTokens,
      reasoning_tokens: reasoningTokens,
      cache_hit_ratio: promptTokens > 0 ? cachedTokens / promptTokens : 0,
      estimated_cost_usd: costUsd,
    };
    return {
      payload,
      promptTokens,
      cachedTokens,
      completionTokens,
      reasoningTokens,
      costUsd,
    };
  }

  private async processWorkerEvent(
    scopeId: string,
    nodeId: string,
    lane: LaneRuntime,
    event: WorkerEvent,
    modelSpec: string | undefined,
  ): Promise<boolean> {
    if (!event || typeof event !== 'object') return false;
    const rawType = typeof event.type === 'string' ? event.type : 'status';
    const payload =
      event.payload && typeof event.payload === 'object'
        ? (event.payload as Record<string, unknown>)
        : {};

    if (rawType === 'usage') {
      const usage = this.normalizeUsage(event, modelSpec);
      try {
        this.ledger.recordEvent({
          run_id: this.runId,
          scope_id: scopeId,
          node_id: nodeId,
          event_type: 'usage',
          payload: usage.payload,
          prompt_tokens: usage.promptTokens,
          cached_tokens: usage.cachedTokens,
          completion_tokens: usage.completionTokens,
          reasoning_tokens: usage.reasoningTokens,
          estimated_cost_usd: usage.costUsd,
        });
      } catch {
        // telemetry failure must not crash the lane
      }
      const laneSpend =
        (this.laneSpendUsd.get(scopeId) ?? 0) + usage.costUsd;
      this.laneSpendUsd.set(scopeId, laneSpend);
      const totalSpend = this.ledger.getTotalSpendUsd(this.runId);
      let blocked = false;

      if (this.perLaneBudgetUsd > 0 && laneSpend >= this.perLaneBudgetUsd) {
        if (
          this.markLaneBlocked(
            scopeId,
            lane.leaseEpoch,
            'lane_budget_breach',
            'budget',
          )
        ) {
          this.recordStatus(scopeId, {
            status: 'lane_budget_breach',
            laneSpendUsd: laneSpend,
            budgetPerLaneUsd: this.perLaneBudgetUsd,
          });
        }
        blocked = true;
        try {
          await (
            lane.adapter as WorkerAdapter & {
              interrupt(sessionId?: string): Promise<void>;
            }
          ).interrupt(lane.sessionId);
        } catch {
          // ignore interrupt failures
        }
      }
      if (
        this.totalBudgetUsd > 0 &&
        totalSpend >= this.totalBudgetUsd &&
        !this.totalBudgetBreached
      ) {
        await this.handleTotalBudgetBreach(totalSpend);
        blocked = true;
      }
      if (this.blockedScopes.has(scopeId)) blocked = true;
      return blocked;
    }

    const telemetryType: TelemetryEventType = isTelemetryEventType(rawType)
      ? rawType
      : 'status';
    const telemetryPayload: Record<string, unknown> = isTelemetryEventType(
      rawType,
    )
      ? payload
      : { ...payload, worker_event_type: rawType };
    try {
      this.ledger.recordEvent({
        run_id: this.runId,
        scope_id: scopeId,
        node_id: nodeId,
        event_type: telemetryType,
        payload: telemetryPayload,
      });
    } catch {
      // ignore telemetry failures
    }
    return false;
  }

  private async handleTotalBudgetBreach(precomputedTotal?: number): Promise<void> {
    if (this.totalBudgetBreached) return;
    this.totalBudgetBreached = true;
    const totalSpendUsd =
      precomputedTotal ?? this.ledger.getTotalSpendUsd(this.runId);
    const lanes = [...this.activeLanes.values()];
    const interrupts: Array<Promise<void | unknown>> = [];
    const interruptedAdapters = new Set<WorkerAdapter>();
    for (const scope of this.store.listScopes()) {
      if (scope.status !== '=ACT') continue;
      if (this.blockedScopes.has(scope.scope_id)) continue;
      this.blockedScopes.set(scope.scope_id, 'budget_breach');
      this.safeTransition(scope.scope_id, scope.active_epoch, {
        status: '=BLK',
        sub_reason: 'budget_breach',
        phase: 'budget',
        metadata: { reason: 'budget_breach' },
      });
    }
    for (const lane of lanes) {
      if (!this.blockedScopes.has(lane.scopeId)) {
        this.blockedScopes.set(lane.scopeId, 'budget_breach');
        if (lane.leaseEpoch > 0) {
          this.safeTransition(lane.scopeId, lane.leaseEpoch, {
            status: '=BLK',
            sub_reason: 'budget_breach',
            phase: 'budget',
            metadata: { reason: 'budget_breach' },
          });
        }
      }
      if (!interruptedAdapters.has(lane.adapter)) {
        interruptedAdapters.add(lane.adapter);
        try {
          interrupts.push(
            Promise.resolve(lane.adapter.interrupt()).catch(() => undefined),
          );
        } catch {
          // ignore
        }
      }
    }
    this.recordStatus(null, {
      status: 'budget_breach',
      totalSpendUsd,
      budgetTotalRunUsd: this.totalBudgetUsd,
      interruptedScopes: lanes.map((lane) => lane.scopeId),
    });
    await Promise.allSettled(interrupts);
  }

  private resolveNodeForScope(scope: ScopeRecord): RunnerFlowNode {
    const nodes = Array.isArray(this.flow.nodes) ? this.flow.nodes : [];
    if (nodes.length === 0) {
      return { id: scope.scope_id, role: 'executor' };
    }
    const direct = [
      (scope as unknown as Record<string, unknown>).node_id,
      (scope as unknown as Record<string, unknown>).nodeId,
      scope.cluster,
      scope.scope_id,
    ].filter((value): value is string => typeof value === 'string' && value !== '');
    for (const candidate of direct) {
      const found = nodes.find((node) => node.id === candidate);
      if (found) return found;
    }
    if (scope.phase) {
      const found = nodes.find((node) => node.id === scope.phase);
      if (found) return found;
    }
    const roleMatches = nodes.filter(
      (node) =>
        node.role &&
        (node as unknown as Record<string, unknown>).cluster === scope.cluster,
    );
    if (roleMatches[0]) return roleMatches[0]!;
    return nodes[0]!;
  }

  private resolveAdapterForNode(
    node: RunnerFlowNode,
    scope: ScopeRecord,
  ): { key: string; adapter: WorkerAdapter } {
    let resolved: WorkerAdapter | string | undefined;
    if (this.deps.resolveAdapter) {
      resolved = this.deps.resolveAdapter(node, scope);
    } else {
      const nodeRecord = node as unknown as Record<string, unknown>;
      resolved =
        (typeof nodeRecord.adapter === 'string'
          ? nodeRecord.adapter
          : undefined) ??
        (typeof nodeRecord.driver === 'string'
          ? nodeRecord.driver
          : undefined) ??
        (typeof nodeRecord.worker_adapter === 'string'
          ? nodeRecord.worker_adapter
          : undefined) ??
        (typeof nodeRecord.provider === 'string'
          ? nodeRecord.provider
          : undefined) ??
        (node.role && this.adapters[node.role] ? node.role : undefined);
    }
    if (
      resolved &&
      typeof resolved === 'object' &&
      typeof (resolved as WorkerAdapter).runTurn === 'function'
    ) {
      return { key: resolved.name ?? 'adapter', adapter: resolved };
    }
    let key = typeof resolved === 'string' ? resolved : undefined;
    if (!key) {
      const nodeRole = node.role;
      if (nodeRole && this.adapters[nodeRole]) key = nodeRole;
      else key = Object.keys(this.adapters)[0];
    }
    const adapter = key ? this.adapters[key] : undefined;
    if (adapter) return { key: key ?? adapter.name, adapter };
    const first = Object.values(this.adapters)[0];
    if (first) return { key: first.name, adapter: first };
    throw new Error(`No WorkerAdapter resolved for node ${node.id}`);
  }

  private async runGit(
    args: string[],
    cwd: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    try {
      const proc = Bun.spawn(['git', ...args], {
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] =>
                typeof entry[1] === 'string',
            ),
          ),
          GIT_TERMINAL_PROMPT: '0',
        },
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stdout, stderr };
    } catch (error) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async createLaneWorktree(
    scopeId: string,
  ): Promise<{ path: string; baseSha: string; created: boolean }> {
    const head = await this.runGit(
      ['rev-parse', '--verify', 'HEAD'],
      this.projectRoot,
    );
    if (head.exitCode !== 0) {
      return { path: this.projectRoot, baseSha: '', created: false };
    }
    const baseSha = head.stdout.trim();
    if (this.deps.createLaneWorktree === false) {
      return { path: this.projectRoot, baseSha, created: false };
    }
    const index = this.laneWorktreeCounter++;
    const safeScope = safeComponent(scopeId);
    const safeRun = safeComponent(this.runId);
    const worktreePath = resolve(
      this.worktreeRoot,
      safeRun,
      `${safeScope}-${index}`,
    );
    mkdirSync(dirname(worktreePath), { recursive: true });
    await this.runGit(['worktree', 'prune'], this.projectRoot);
    const branch = `sorche/${safeRun}/${safeScope}-${index}`;
    const add = await this.runGit(
      ['worktree', 'add', '--force', '-B', branch, worktreePath, baseSha],
      this.projectRoot,
    );
    if (add.exitCode !== 0) {
      return { path: this.projectRoot, baseSha, created: false };
    }
    this.createdWorktrees.push(worktreePath);
    return { path: worktreePath, baseSha, created: true };
  }

  private async cleanupLaneWorktrees(): Promise<void> {
    for (const worktreePath of this.createdWorktrees) {
      await this.runGit(
        ['worktree', 'remove', '--force', worktreePath],
        this.projectRoot,
      );
    }
    if (this.createdWorktrees.length > 0) {
      await this.runGit(['worktree', 'prune'], this.projectRoot);
    }
    this.createdWorktrees = [];
  }

  private async commitLaneChanges(
    worktreePath: string,
    scopeId: string,
    result: WorkerTurnResult,
  ): Promise<string> {
    const resultRecord = result as Record<string, unknown>;
    const provided =
      typeof resultRecord.commitSha === 'string' && resultRecord.commitSha.trim() !== ''
        ? resultRecord.commitSha.trim()
        : typeof resultRecord.commit_sha === 'string' &&
            resultRecord.commit_sha.trim() !== ''
          ? resultRecord.commit_sha.trim()
          : undefined;
    if (provided) return provided;
    await this.runGit(['add', '-A'], worktreePath);
    const staged = await this.runGit(['diff', '--cached', '--quiet'], worktreePath);
    if (staged.exitCode !== 0) {
      await this.runGit(
        [
          '-c',
          'user.name=SOrche',
          '-c',
          'user.email=sorche@localhost',
          'commit',
          '--no-verify',
          '-m',
          `sorche: complete ${scopeId}`,
        ],
        worktreePath,
      );
    }
    const head = await this.runGit(['rev-parse', 'HEAD'], worktreePath);
    return head.exitCode === 0 ? head.stdout.trim() : 'HEAD';
  }

  private async runGateSerialized(options: {
    worktreePath: string;
    gateCmd: string;
    role?: string;
    node?: RunnerFlowNode;
    resources?: LaneResources;
  }): Promise<GateResult> {
    return this.gateSemaphore.run(async () => {
      this.runningGates += 1;
      this.maxConcurrentGates = Math.max(
        this.maxConcurrentGates,
        this.runningGates,
      );
      try {
        return await runGate({
          worktreePath: options.worktreePath,
          gateCmd: options.gateCmd,
          projectRoot: this.projectRoot,
          role: options.role,
          deniedPaths: options.node?.denied_paths,
          lanePort: options.resources?.lanePort,
          tmpdir: options.resources?.tmpdir,
          env: options.resources?.env,
          docsConfig: this.flow.docs as never,
          timeoutMs:
            asNumber(this.flow.gate_timeout_ms) ??
            asNumber(options.node?.gate_timeout_ms) ??
            30_000,
        });
      } finally {
        this.runningGates -= 1;
      }
    });
  }

  private drainMergeQueueUnlocked = async (): Promise<void> => {
    const maxDrain = Math.max(
      1,
      Math.floor(asNumber(this.deps.maxMergeDrain) ?? 50),
    );
    for (let i = 0; i < maxDrain; i++) {
      const outcome = await processNextMerge({
        store: this.store,
        repoRoot: this.projectRoot,
        integrationBranch: this.integrationBranch,
        integrationWorktree: this.integrationWorktree,
        maxRebaseAttempts: Math.max(
          1,
          Math.floor(asNumber(this.parallel.max_rebase_attempts) ?? 2),
        ),
        runIntegrationGate: async (worktreePath) =>
          this.runGateSerialized({
            worktreePath,
            gateCmd: this.deps.gateCmd ?? 'true',
            role: 'integration',
          }),
      });
      if (outcome.outcome === 'idle') break;
      if (outcome.outcome === 'merged') {
        const scope = this.store.getScope(outcome.entryNode.scope_id);
        if (scope?.contract_change === true) {
          propagateContractChange(
            this.store,
            scope.scope_id,
            scope.paths_rw,
            this.projectRoot,
          );
        }
        this.recordStatus(outcome.entryNode.scope_id, {
          status: 'merged',
          newIntegrationSha: outcome.newIntegrationSha,
        });
        continue;
      }
      if (outcome.outcome === 'retry_recovery') {
        this.recordStatus(outcome.entryNode.scope_id, {
          status: 'merge_retry_recovery',
          conflictedFiles: outcome.conflictedFiles,
        });
        // Defer re-attempts to a later drain pass so recovery can run instead
        // of burning all maxRebaseAttempts in milliseconds.
        break;
      }
      if (outcome.outcome === 'conflict') {
        this.recordStatus(outcome.entryNode.scope_id, {
          status: 'merge_conflict',
          conflictedFiles: outcome.conflictedFiles,
        });
        continue;
      }
      if (outcome.outcome === 'aborted') {
        this.recordStatus(outcome.entryNode.scope_id, {
          status: 'merge_aborted',
          reason: outcome.reason ?? 'aborted',
        });
        continue;
      }
    }
  };

  private async drainMergeQueue(): Promise<void> {
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const previous = this.mergeChain;
    this.mergeChain = previous.then(() => gate);
    await previous;
    try {
      await this.drainMergeQueueUnlocked();
    } finally {
      release();
    }
  }

  private async handleLaneFailure(
    scopeId: string,
    lane: LaneRuntime,
    node: RunnerFlowNode,
    options: {
      errorType: string;
      excerpt: string;
      originPath: string;
      phase: string;
    },
  ): Promise<void> {
    const report = {
      report_id: `${this.runId}-${scopeId}-${Date.now()}`,
      run_id: this.runId,
      from_node: node.id,
      active_scope: scopeId,
      blocked_or_origin_path: options.originPath,
      access_needed: 'write_fix',
      error_type: options.errorType,
      signature_hash: '',
      excerpt: options.excerpt.slice(0, 4000),
      reason: 'unmapped_origin',
    } as unknown as Parameters<typeof resolveErrorRecovery>[0];
    const context = {
      projectRoot: this.projectRoot,
      config: this.flow.error_recovery,
      errorRecovery: this.flow.error_recovery,
      flow: this.flow,
      docsConfig: this.flow.docs,
      workspaceRoot: this.workspaceRoot,
      groups: this.flow.module_groups,
      gateCmd:
        node.gate_cmd ?? this.flow.gate_cmd ?? this.deps.gateCmd ?? 'true',
    } as unknown as Parameters<typeof resolveErrorRecovery>[1];
    let decision: Awaited<ReturnType<typeof resolveErrorRecovery>>;
    try {
      decision = await resolveErrorRecovery(report, context);
    } catch {
      decision = {
        kind: 'human_queue',
        status: '=BLK',
        reason: 'error_recovery_failed',
        report,
      } as Awaited<ReturnType<typeof resolveErrorRecovery>>;
    }
    if (decision.kind === 'human_queue') {
      this.safeTransition(scopeId, lane.leaseEpoch, {
        status: '=BLK',
        sub_reason: decision.reason,
        phase: options.phase,
        metadata: { error_type: options.errorType, report_id: report.report_id },
      });
      return;
    }
    const retryKey = `${scopeId}:${node.id}`;
    const retries = this.retryCounts.get(retryKey) ?? 0;
    const maxRetries =
      typeof node.max_retries === 'number' && Number.isFinite(node.max_retries)
        ? Math.max(0, Math.floor(node.max_retries))
        : 0;
    if (retries < maxRetries && !this.aborted && !this.totalBudgetBreached) {
      this.retryCounts.set(retryKey, retries + 1);
      this.safeTransition(scopeId, lane.leaseEpoch, {
        status: '=TODO',
        phase: '',
        sub_reason: '',
        metadata: {
          error_recovery: decision.entryNode,
          attempt: retries + 1,
        },
      });
      return;
    }
    this.safeTransition(scopeId, lane.leaseEpoch, {
      status: '=BLK',
      sub_reason: 'max_retries_exceeded',
      phase: options.phase,
      metadata: { error_type: options.errorType },
    });
  }

  private async runLane(scopeId: string): Promise<void> {
    let leaseEpoch: number | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let lane: LaneRuntime | undefined;
    try {
      const scope = this.store.getScope(scopeId);
      if (!scope || scope.status !== '=TODO') return;
      const node = this.resolveNodeForScope(scope);
      const adapterEntry = this.resolveAdapterForNode(node, scope);
      const laneIndex = this.laneIndexCounter++;
      const resources = allocateLaneResources(
        laneIndex,
        scopeId,
        this.runId,
        this.tmpBaseDir,
      );
      const worktree = await this.createLaneWorktree(scopeId);

      const fresh = this.store.getScope(scopeId);
      if (!fresh || fresh.status !== '=TODO') return;

      const lease = this.store.acquireLease(scopeId, {
        worker_id: `${this.runId}:${scopeId}`,
        node_id: node.id,
        run_id: this.runId,
        worktree_path: worktree.path,
        ttl_ms: Math.max(
          1000,
          Math.floor(asNumber(this.parallel.lease_stale_timeout_ms) ?? 30_000),
        ),
      });
      leaseEpoch = lease.leaseEpoch;
      const activated = this.store.transitionScope(scopeId, leaseEpoch, {
        status: '=ACT',
        phase: 'running',
        sub_reason: '',
        metadata: {
          node_id: node.id,
          worker_id: `${this.runId}:${scopeId}`,
          lane_port: resources.lanePort,
          tmpdir: resources.tmpdir,
        },
      });
      if (!activated.ok) {
        this.store.releaseLease(scopeId, leaseEpoch);
        return;
      }

      lane = {
        scopeId,
        nodeId: node.id,
        leaseEpoch,
        adapter: adapterEntry.adapter,
        adapterKey: adapterEntry.key,
        sessionId: `${this.runId}:${scopeId}`,
        worktreePath: worktree.path,
        baseSha: worktree.baseSha,
        resources,
        startedAt: Date.now(),
      };
      this.activeLanes.set(scopeId, lane);
      this.launchingScopes.delete(scopeId);

      const heartbeatMs = Math.max(
        50,
        Math.floor(asNumber(this.parallel.lease_heartbeat_ms) ?? 5000),
      );
      heartbeatTimer = setInterval(() => {
        if (leaseEpoch === undefined) return;
        try {
          const result = this.store.heartbeatLease(
            scopeId,
            leaseEpoch,
            Math.max(
              1000,
              Math.floor(
                asNumber(this.parallel.lease_stale_timeout_ms) ?? 30_000,
              ),
            ),
          );
          if (!result.ok && heartbeatTimer !== undefined) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = undefined;
          }
        } catch {
          // ignore transient heartbeat failures
        }
      }, heartbeatMs);
      (heartbeatTimer as { unref?: () => void }).unref?.();

      if (this.totalBudgetBreached) {
        this.markLaneBlocked(scopeId, leaseEpoch, 'budget_breach', 'budget');
        return;
      }
      if (this.aborted) {
        this.markLaneBlocked(scopeId, leaseEpoch, 'run_aborted', 'aborted');
        return;
      }

      const laneSpend = this.laneSpendUsd.get(scopeId) ?? 0;
      if (this.perLaneBudgetUsd > 0 && laneSpend >= this.perLaneBudgetUsd) {
        if (this.markLaneBlocked(scopeId, leaseEpoch, 'lane_budget_breach', 'budget')) {
          this.recordStatus(scopeId, {
            status: 'lane_budget_breach',
            laneSpendUsd: laneSpend,
            budgetPerLaneUsd: this.perLaneBudgetUsd,
          });
          try {
            await (
              lane.adapter as WorkerAdapter & {
                interrupt(sessionId?: string): Promise<void>;
              }
            ).interrupt(lane.sessionId);
          } catch {
            // ignore
          }
        }
        return;
      }
      const totalBeforeTurn = this.ledger.getTotalSpendUsd(this.runId);
      if (
        this.totalBudgetUsd > 0 &&
        totalBeforeTurn >= this.totalBudgetUsd
      ) {
        await this.handleTotalBudgetBreach(totalBeforeTurn);
        return;
      }

      let nodeSpec: RunnerFlowNode = node;
      let modelSpec: string | undefined =
        node.pinned_model ?? this.flow.default_model ?? undefined;
      const flowNodes = Array.isArray(this.flow.nodes) ? this.flow.nodes : [];
      if (flowNodes.some((candidate) => candidate.id === node.id)) {
        const decision = routeNextStep({ entryNode: node.id }, this.flow);
        if (decision.action === 'halt_blocked') {
          this.markLaneBlocked(
            scopeId,
            leaseEpoch,
            decision.reason,
            'router',
          );
          return;
        }
        if (decision.action === 'run_node') {
          modelSpec = decision.model ?? modelSpec;
          const routedNode = flowNodes.find(
            (candidate) => candidate.id === decision.nodeId,
          );
          if (routedNode) nodeSpec = routedNode;
        }
      }

      const role = nodeSpec.role ?? node.role ?? 'executor';
      const prompt = assembleCacheSafePrompt({
        role,
        agentsInstructions: this.preflightAgents[role] ?? '',
        progressActiveSlice: this.renderProgressActiveSlice(),
        resumePointer: `scope_id: ${scope.scope_id}\ncluster: ${scope.cluster || '—'}`,
        activeClusterRegistry:
          scope.cluster !== ''
            ? `cluster=${scope.cluster}`
            : undefined,
        moduleDocSlice: undefined,
        errorFixes: [],
        skills: nodeSpec.skills,
        fallbackRecoverySlice: undefined,
        handoff: undefined,
      });

      try {
        const startedSession: unknown = await lane.adapter.startSession({
          runId: this.runId,
          nodeId: nodeSpec.id,
          role,
          model: modelSpec,
          worktreePath: lane.worktreePath,
          ...(lane.resources.env
            ? {
                env: lane.resources.env,
                lanePort: lane.resources.lanePort,
                tmpdir: lane.resources.tmpdir,
              }
            : {}),
        });
        const adapterSessionAccessor = lane.adapter as unknown as {
          getSessionId?: () => string | null;
        };
        let reportedSession: string | undefined;
        if (typeof startedSession === 'string' && startedSession.trim() !== '') {
          reportedSession = startedSession.trim();
        } else if (typeof adapterSessionAccessor.getSessionId === 'function') {
          try {
            const maybeSession = adapterSessionAccessor.getSessionId();
            if (typeof maybeSession === 'string' && maybeSession.trim() !== '') {
              reportedSession = maybeSession.trim();
            }
          } catch {
            // ignore accessor failures
          }
        }
        if (reportedSession) lane.sessionId = reportedSession;
      } catch {
        // Some adapters lazily create their session during runTurn.
      }

      const processedEvents = new WeakSet<object>();
      const onEvent = async (event: WorkerEvent): Promise<void> => {
        if (event && typeof event === 'object') processedEvents.add(event);
        await this.processWorkerEvent(
          scopeId,
          nodeSpec.id,
          lane!,
          event,
          modelSpec,
        );
      };

      this.recordStatus(scopeId, {
        status: 'lane_started',
        node_id: nodeSpec.id,
        adapter: adapterEntry.key,
        lane_port: lane.resources.lanePort,
        tmpdir: lane.resources.tmpdir,
      });

      this.adapterCalls += 1;
      let result: WorkerTurnResult;
      try {
        result = await lane.adapter.runTurn({
          runId: this.runId,
          nodeId: nodeSpec.id,
          role,
          model: modelSpec,
          prompt: prompt.fullPrompt,
          cacheSafePrompt: prompt,
          worktreePath: lane.worktreePath,
          turnIndex: 0,
          scopeId,
          laneId: scopeId,
          activeScope: scope.paths_rw,
          sessionId: lane.sessionId,
          env: lane.resources.env,
          lanePort: lane.resources.lanePort,
          tmpdir: lane.resources.tmpdir,
          resources: lane.resources,
          onEvent,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.handleLaneFailure(scopeId, lane, nodeSpec, {
          errorType: 'worker_exception',
          excerpt: message,
          originPath: scope.paths_rw[0] ?? '',
          phase: 'worker',
        });
        return;
      }

      if (
        this.blockedScopes.has(scopeId) ||
        this.totalBudgetBreached ||
        this.aborted
      ) {
        if (this.aborted && !this.blockedScopes.has(scopeId)) {
          this.markLaneBlocked(scopeId, leaseEpoch, 'run_aborted', 'aborted');
        }
        return;
      }

      let usageBreached = false;
      const resultEvents = Array.isArray(result.events) ? result.events : [];
      for (const event of resultEvents) {
        if (event && typeof event === 'object' && processedEvents.has(event)) {
          continue;
        }
        const blocked = await this.processWorkerEvent(
          scopeId,
          nodeSpec.id,
          lane,
          event,
          modelSpec,
        );
        if (
          blocked ||
          this.blockedScopes.has(scopeId) ||
          this.totalBudgetBreached
        ) {
          usageBreached = true;
          break;
        }
      }
      if (!usageBreached) {
        const resultRecord = result as Record<string, unknown>;
        const hasUsageEvent = resultEvents.some(
          (event) => event && typeof event === 'object' && event.type === 'usage',
        );
        const hasExtraCost =
          resultRecord.estimated_cost_usd !== undefined ||
          resultRecord.cost_usd !== undefined ||
          resultRecord.cost !== undefined;
        const hasUsageObject =
          resultRecord.usage &&
          typeof resultRecord.usage === 'object' &&
          !Array.isArray(resultRecord.usage);
        if (!hasUsageEvent && (hasExtraCost || hasUsageObject)) {
          const syntheticPayload: Record<string, unknown> = {
            ...(hasUsageObject
              ? (resultRecord.usage as Record<string, unknown>)
              : {}),
            ...(resultRecord.estimated_cost_usd !== undefined
              ? { estimated_cost_usd: resultRecord.estimated_cost_usd }
              : {}),
            ...(resultRecord.cost_usd !== undefined
              ? { cost_usd: resultRecord.cost_usd }
              : {}),
            ...(resultRecord.cost !== undefined
              ? { cost: resultRecord.cost }
              : {}),
          };
          const blocked = await this.processWorkerEvent(
            scopeId,
            nodeSpec.id,
            lane,
            { type: 'usage', payload: syntheticPayload },
            modelSpec,
          );
          if (
            blocked ||
            this.blockedScopes.has(scopeId) ||
            this.totalBudgetBreached
          ) {
            usageBreached = true;
          }
        }
      }
      if (
        usageBreached ||
        this.blockedScopes.has(scopeId) ||
        this.totalBudgetBreached
      ) {
        return;
      }

      if (result.interrupted === true || result.status === 'interrupted') {
        if (this.aborted) {
          this.markLaneBlocked(scopeId, leaseEpoch, 'run_aborted', 'aborted');
        } else {
          this.markLaneBlocked(scopeId, leaseEpoch, 'interrupted', 'worker');
        }
        return;
      }
      if (result.ok === false) {
        await this.handleLaneFailure(scopeId, lane, nodeSpec, {
          errorType: result.status ?? 'worker_failure',
          excerpt: result.error ?? 'worker turn failed',
          originPath: scope.paths_rw[0] ?? '',
          phase: 'worker',
        });
        return;
      }

      const gateCmd =
        nodeSpec.gate_cmd ??
        this.flow.gate_cmd ??
        this.deps.gateCmd ??
        'true';
      const gateResult = await this.runGateSerialized({
        worktreePath: lane.worktreePath,
        gateCmd,
        role: nodeSpec.role ?? role,
        node: nodeSpec,
        resources: lane.resources,
      });
      this.gatesExecuted += 1;
      try {
        this.ledger.recordEvent({
          run_id: this.runId,
          scope_id: scopeId,
          node_id: nodeSpec.id,
          event_type: 'gate',
          payload: {
            passed: gateResult.passed,
            exitCode: gateResult.exitCode,
            command: gateResult.command,
            durationMs: gateResult.durationMs,
            reason: gateResult.reason ?? null,
            violatedPaths: gateResult.violatedPaths,
            docRefIssues: gateResult.docRefIssues.length,
            apiBreakingChanges: gateResult.apiBreakingChanges.length,
          },
        });
      } catch {
        // ignore
      }

      if (this.blockedScopes.has(scopeId) || this.totalBudgetBreached) {
        return;
      }
      if (this.aborted) {
        this.markLaneBlocked(scopeId, leaseEpoch, 'run_aborted', 'aborted');
        return;
      }

      if (!gateResult.passed) {
        const excerpt = [gateResult.stderr, gateResult.stdout]
          .filter((part) => part.trim() !== '')
          .join('\n')
          .slice(0, 4000);
        await this.handleLaneFailure(scopeId, lane, nodeSpec, {
          errorType: gateResult.reason ?? 'gate_failed',
          excerpt: excerpt || gateResult.reason || 'gate failed',
          originPath:
            gateResult.violatedPaths[0] ?? scope.paths_rw[0] ?? '',
          phase: 'gate',
        });
        return;
      }

      const commitSha = await this.commitLaneChanges(
        lane.worktreePath,
        scopeId,
        result,
      );
      const enqueue = enqueueMerge(this.store, {
        scopeId,
        leaseEpoch,
        commitSha,
        baseSha: lane.baseSha,
      });
      if (!enqueue.ok) {
        if (enqueue.reason === 'stale_epoch') {
          this.markLaneBlocked(
            scopeId,
            leaseEpoch,
            'stale_epoch',
            'merge',
          );
        }
        return;
      }
      await this.drainMergeQueue();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.recordStatus(scopeId, {
        status: 'lane_error',
        error: message.slice(0, 500),
      });
      if (leaseEpoch !== undefined && !this.blockedScopes.has(scopeId)) {
        this.safeTransition(scopeId, leaseEpoch, {
          status: '=BLK',
          sub_reason: 'lane_error',
          phase: 'error',
          metadata: { error: message.slice(0, 500) },
        });
        this.blockedScopes.set(scopeId, 'lane_error');
      }
    } finally {
      if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
      if (leaseEpoch !== undefined) {
        try {
          this.store.releaseLease(scopeId, leaseEpoch);
        } catch {
          // already released by merge queue or fenced
        }
      }
      this.activeLanes.delete(scopeId);
      this.launchingScopes.delete(scopeId);
      if (lane) {
        this.recordStatus(scopeId, {
          status: 'lane_exited',
          node_id: lane.nodeId,
          durationMs: Date.now() - lane.startedAt,
        });
      }
    }
  }

  private launchLane(scopeId: string): void {
    if (this.launchingScopes.has(scopeId) || this.activeLanes.has(scopeId)) {
      return;
    }
    this.launchingScopes.add(scopeId);
    const promise = this.runLane(scopeId).catch((error) => {
      this.recordStatus(scopeId, {
        status: 'lane_unhandled_error',
        error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
      });
      this.launchingScopes.delete(scopeId);
    });
    this.activePromises.add(promise);
    void promise.finally(() => {
      this.activePromises.delete(promise);
    });
  }

  private activePromises = new Set<Promise<void>>();

  private async waitForActiveLane(): Promise<void> {
    if (this.activePromises.size === 0) {
      await defaultSleep(1);
      return;
    }
    await Promise.race([...this.activePromises]);
  }

  private waitForResume(): Promise<void> {
    if (!this.paused || this.aborted) return Promise.resolve();
    return new Promise((resolveResume) => {
      this.resumeResolver = resolveResume;
    });
  }

  private resultFromState(
    status: RunnerResult['status'],
    extra: Partial<RunnerResult> = {},
  ): RunnerResult {
    const scopes = this.store.listScopes();
    const completedScopes = scopes
      .filter((scope) => scope.status === '=DONE')
      .map((scope) => scope.scope_id);
    const blockedScopes = scopes
      .filter((scope) => scope.status === '=BLK')
      .map((scope) => scope.scope_id);
    return {
      ok: status === 'completed' || status === 'blocked',
      runId: this.runId,
      status,
      completedScopes,
      blockedScopes,
      adapterCalls: this.adapterCalls,
      totalSpendUsd: this.ledger.getTotalSpendUsd(this.runId),
      laneSpendUsd: Object.fromEntries(this.laneSpendUsd),
      gatesExecuted: this.gatesExecuted,
      maxConcurrentGates: this.maxConcurrentGates,
      ...extra,
    };
  }

  async run(): Promise<RunnerResult> {
    if (this.running) {
      throw new Error('Runner is already running');
    }
    this.running = true;
    try {
      const preflightEnabled =
        this.deps.skipPreflight !== true &&
        (this.deps.preflight === true ||
          this.deps.runPreflight === true ||
          this.deps.enablePreflight === true ||
          this.deps.preflightEnabled === true);
      if (preflightEnabled) {
        const preflight = await runPreflight(this.projectRoot);
        if (!preflight.ok) {
          return this.resultFromState('preflight_failed', {
            reason: 'preflight_failed',
            preflightIssues: preflight.issues,
          });
        }
        this.preflightAgents = preflight.agentsByRole as Partial<
          Record<string, string>
        >;
      }

      const dag = validateStaticDag(this.store.listScopes());
      if (!dag.ok) {
        return this.resultFromState('dag_cycle', {
          reason: 'dag_cycle',
          cycle: dag.cycle,
        });
      }

      await recoverIntegrationWorktree(
        this.projectRoot,
        this.integrationWorktree,
        this.store,
      );
      await this.store.reclaimStaleLeases({
        runsRoot: this.runsRoot,
        ...(typeof this.parallel.auto_reclaim_clean_lease === 'boolean'
          ? { autoReclaimCleanLease: this.parallel.auto_reclaim_clean_lease }
          : {}),
      });

      this.recordStatus(null, {
        status: 'run_started',
        parallelEnabled: this.parallel.enabled === true,
        maxParallelLanes: this.effectiveMaxParallel,
      });

      const schedulerConfig = {
        max_parallel_lanes: this.effectiveMaxParallel,
        global_serialized_paths: Array.isArray(
          this.parallel.global_serialized_paths,
        )
          ? (this.parallel.global_serialized_paths as string[])
          : [],
        detect_semantic_stale_base:
          this.parallel.detect_semantic_stale_base !== false,
      };
      const maxIterations = Math.max(
        1,
        Math.floor(asNumber(this.deps.maxIterations) ?? 100_000),
      );
      let iterations = 0;

      while (!this.aborted) {
        if (iterations++ > maxIterations) {
          this.recordStatus(null, {
            status: 'runner_max_iterations_reached',
          });
          break;
        }
        if (this.paused) {
          if (this.activeLanes.size > 0 || this.launchingScopes.size > 0) {
            await this.waitForActiveLane();
            continue;
          }
          await this.waitForResume();
          if (this.aborted) break;
          continue;
        }
        if (this.totalBudgetBreached) break;

        if (this.totalBudgetUsd > 0) {
          const total = this.ledger.getTotalSpendUsd(this.runId);
          if (total >= this.totalBudgetUsd) {
            await this.handleTotalBudgetBreach(total);
            break;
          }
        }

        const scopes = this.store.listScopes();
        const selection = selectNextRunnableScopes(
          scopes,
          schedulerConfig,
          this.projectRoot,
        );
        const capacity = Math.max(
          0,
          this.effectiveMaxParallel -
            this.activeLanes.size -
            this.launchingScopes.size,
        );
        const admitted = selection.admitted
          .filter(
            (scopeId) =>
              !this.activeLanes.has(scopeId) &&
              !this.launchingScopes.has(scopeId),
          )
          .slice(0, capacity);

        if (admitted.length > 0) {
          for (const scopeId of admitted) {
            this.launchLane(scopeId);
          }
          // Let synchronously-started lanes claim their slots before rescanning.
          await defaultSleep(0);
          if (this.activePromises.size > 0) {
            const currentlyActive = this.activeLanes.size + this.launchingScopes.size;
            if (currentlyActive >= this.effectiveMaxParallel) {
              await this.waitForActiveLane();
            }
          }
          continue;
        }

        if (this.activePromises.size > 0 || this.activeLanes.size > 0) {
          await this.waitForActiveLane();
          continue;
        }
        break;
      }

      if (this.aborted) {
        const interrupts: Promise<void | unknown>[] = [];
        const seen = new Set<WorkerAdapter>();
        for (const lane of this.activeLanes.values()) {
          if (seen.has(lane.adapter)) continue;
          seen.add(lane.adapter);
          try {
            interrupts.push(
              Promise.resolve(lane.adapter.interrupt()).catch(() => undefined),
            );
          } catch {
            // ignore
          }
        }
        await Promise.allSettled(interrupts);
      }
      if (this.activePromises.size > 0) {
        await Promise.allSettled([...this.activePromises]);
      }
      if (!this.aborted) {
        try {
          await this.drainMergeQueue();
        } catch {
          // merge drain failure is reported through scope states
        }
      }

      if (this.aborted) {
        return this.resultFromState('aborted', { reason: 'run_aborted' });
      }
      if (this.totalBudgetBreached) {
        return this.resultFromState('budget_breach', {
          reason: 'budget_breach',
        });
      }
      this.recordStatus(null, { status: 'run_completed' });
      return this.resultFromState('completed');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.recordStatus(null, {
        status: 'run_error',
        error: message.slice(0, 500),
      });
      return this.resultFromState('error', {
        reason: message.slice(0, 500),
      });
    } finally {
      this.running = false;
      await this.cleanupLaneWorktrees();
    }
  }

  async execute(): Promise<RunnerResult> {
    return this.run();
  }

  pauseRun(): void {
    this.paused = true;
    this.recordStatus(null, { status: 'paused' });
  }

  resumeRun(): void {
    if (!this.paused) return;
    this.paused = false;
    const resolver = this.resumeResolver;
    this.resumeResolver = null;
    resolver?.();
    this.recordStatus(null, { status: 'resumed' });
  }

  async abortRun(): Promise<void> {
    this.aborted = true;
    this.paused = false;
    const resolver = this.resumeResolver;
    this.resumeResolver = null;
    resolver?.();
    const interrupts: Promise<void | unknown>[] = [];
    const seen = new Set<WorkerAdapter>();
    for (const lane of this.activeLanes.values()) {
      if (seen.has(lane.adapter)) continue;
      seen.add(lane.adapter);
      try {
        interrupts.push(
          Promise.resolve(lane.adapter.interrupt()).catch(() => undefined),
        );
      } catch {
        // ignore
      }
    }
    this.recordStatus(null, { status: 'aborting' });
    await Promise.allSettled(interrupts);
    if (this.activePromises.size > 0) {
      await Promise.allSettled([...this.activePromises]);
    }
  }

  async unblockScope(scopeId: string): Promise<RunnerControlResult> {
    return applyUnblockScope(this.store, scopeId);
  }

  async discardQuarantineAndRequeue(
    scopeId: string,
  ): Promise<RunnerControlResult> {
    return applyDiscardQuarantineAndRequeue(
      this.store,
      scopeId,
      this.runsRoot,
      this.runId,
    );
  }

  async reroutePlanner(scopeId: string): Promise<RunnerControlResult> {
    const entryNode =
      typeof this.flow.error_recovery?.entry_node === 'string'
        ? this.flow.error_recovery.entry_node
        : undefined;
    return applyReroutePlanner(this.store, scopeId, entryNode);
  }
}

export class ControlPlaneRunner extends Runner {}

export function createRunner(deps: RunnerDeps): Runner {
  return new Runner(deps);
}
