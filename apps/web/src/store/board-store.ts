/**
 * SOrche Control Plane board store (v1.8 §8 anti-drift `board_seq` sync).
 *
 * The board stream is a monotonic event log (`WS /ws/board`):
 *  - duplicate / already-applied events (`seq <= lastSeq`) are ignored;
 *  - contiguous events (`seq === lastSeq + 1`) apply a delta in place;
 *  - gaps (`seq > lastSeq + 1`) and reconnect `board:hello` frames trigger
 *    `GET /api/board/scopes?since_seq=<lastSeq>` to reconcile missed events or
 *    replace state with the server snapshot when the gap exceeds its cap.
 */

import { create } from 'zustand';
import {
  getBackendOriginSync,
  resolveBackendOrigin,
  setBackendOrigin,
} from '../lib/desktop-bridge';

export type ScopeStatus = '=TODO' | '=WAIT' | '=ACT' | '=DONE' | '=BLK';

export interface ScopeRecord {
  scope_id: string;
  cluster: string;
  status: ScopeStatus;
  phase: string;
  sub_reason: string;
  paths_rw: string[];
  paths_ro: string[];
  depends_on: string[];
  blocked_by: string[];
  exclusive_lock: boolean;
  contract_change: boolean;
  active_epoch: number;
  rebase_attempts: number;
  updated_at: string;
}

export interface BoardEvent {
  seq: number;
  scope_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface BoardEventsPage {
  events: BoardEvent[];
  latestSeq: number;
  snapshot?: { scopes: ScopeRecord[] };
}

export interface HealthResponse {
  ok: boolean;
  version: string;
  parallelEnabled: boolean;
  activeLanes: number;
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

export interface RunSummaryResponse extends RunSummary {
  totalSpendUsd?: number;
  summary?: RunSummary;
}

export type ScopeAction =
  | 'unblock'
  | 'discard_quarantine'
  | 'reroute_planner'
  | 'pause';

export type ConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'resyncing'
  | 'disconnected';

export type ViewMode = 'scopes' | 'pipeline';

export type RunLifecycleStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'completed'
  | 'aborted'
  | 'error';

export interface RunStatusSnapshot {
  status: RunLifecycleStatus;
  activeRunId: string | null;
  startedAt: string | null;
  lastResult?: unknown;
  lastError?: string | null;
}

export interface WorkspacePreflightIssue {
  severity: string;
  code: string;
  message: string;
  path?: string;
}

export interface WorkspacePreflight {
  ok: boolean;
  issues: WorkspacePreflightIssue[];
}

export interface WorkspaceSummary {
  opened: boolean;
  projectRoot: string | null;
  layoutMode: string | null;
  providerIds: string[];
  preflight: WorkspacePreflight | null;
  recentProjects: string[];
}

export interface RunListEntry {
  runId: string;
  eventCount: number;
  totalCostUsd: number;
  passedGates: number;
  failedGates: number;
  firstAt: string;
  lastAt: string;
}

export interface ActivityEvent {
  id: number;
  seq?: number;
  run_id: string;
  scope_id: string | null;
  node_id: string | null;
  event_type: string;
  payload: Record<string, unknown>;
  prompt_tokens: number;
  cached_tokens: number;
  completion_tokens: number;
  estimated_cost_usd: number;
  created_at: string;
}

export type DockTab = 'activity' | 'telemetry';
export type StatusFilter = 'ALL' | ScopeStatus;

export interface CreateScopePayload {
  scope_id: string;
  cluster?: string;
  paths_rw: string[];
  paths_ro?: string[];
  depends_on?: string[];
  exclusive_lock?: boolean;
  contract_change?: boolean;
}

export interface StartRunOptions {
  runId?: string;
  modelOverride?: string;
}

export interface BoardStoreState {
  scopesById: Record<string, ScopeRecord>;
  lastSeq: number;
  initialized: boolean;
  needsResync: boolean;
  connectionStatus: ConnectionStatus;
  selectedScopeId: string | null;
  viewMode: ViewMode;
  health: HealthResponse | null;
  runSummary: RunSummaryResponse | null;
  activeRunId: string | null;
  actionPending: boolean;
  pendingActions: number;
  lastError: string | null;
  workspace: WorkspaceSummary | null;
  workspaceBusy: boolean;
  workspaceError: string | null;
  runStatus: RunStatusSnapshot;
  runs: RunListEntry[];
  activityEvents: ActivityEvent[];
  sidebarOpen: boolean;
  createScopeOpen: boolean;
  searchQuery: string;
  statusFilter: StatusFilter;
  hoveredScopeId: string | null;
  dockTab: DockTab;

  applyInitialSnapshot: (scopes: ScopeRecord[], latestSeq: number) => void;
  fetchInitialSnapshot: () => Promise<void>;
  handleBoardEvent: (event: BoardEvent) => Promise<void>;
  handleBoardHello: (latestSeq: number) => Promise<void>;
  handleWorkspaceChanged: () => Promise<void>;
  handleRunStatus: (frame: unknown) => Promise<void>;
  handleTelemetryEvent: (event: unknown) => void;
  resyncFromSeq: (sinceSeq: number) => Promise<void>;
  dispatchScopeAction: (scopeId: string, action: ScopeAction) => Promise<void>;
  fetchHealth: () => Promise<HealthResponse>;
  fetchRunSummary: (runId: string) => Promise<RunSummaryResponse>;
  approveBootstrap: (
    signoffBy: string,
  ) => Promise<{ ok: boolean; signoffBy: string }>;
  bootstrapStudio: () => Promise<void>;
  fetchWorkspace: () => Promise<WorkspaceSummary>;
  openWorkspace: (projectRoot: string) => Promise<WorkspaceSummary>;
  closeWorkspace: () => Promise<WorkspaceSummary>;
  fetchRunStatus: () => Promise<RunStatusSnapshot>;
  fetchRuns: () => Promise<RunListEntry[]>;
  startRun: (
    opts?: StartRunOptions,
  ) => Promise<{ ok: boolean; runId: string; status: string }>;
  pauseRun: () => Promise<{ ok: boolean; status: string; runId?: string }>;
  resumeRun: () => Promise<{ ok: boolean; status: string; runId?: string }>;
  abortRun: () => Promise<{ ok: boolean; status: string; runId?: string }>;
  createScope: (
    payload: CreateScopePayload,
  ) => Promise<{ ok: boolean; scope: ScopeRecord; seq: number }>;
  deleteScope: (
    scopeId: string,
  ) => Promise<{ ok: boolean; scopeId: string; seq: number }>;
  loadRunEvents: (runId: string) => Promise<void>;
  setSelectedScopeId: (scopeId: string | null) => void;
  setViewMode: (mode: ViewMode) => void;
  setConnectionStatus: (status: ConnectionStatus) => void;
  setActiveRunId: (runId: string | null) => void;
  clearLastError: () => void;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setCreateScopeOpen: (open: boolean) => void;
  setSearchQuery: (query: string) => void;
  setStatusFilter: (filter: StatusFilter) => void;
  setHoveredScopeId: (scopeId: string | null) => void;
  setDockTab: (tab: DockTab) => void;
}

interface InitialSnapshotResponse {
  scopes?: ScopeRecord[];
  snapshot?: { scopes: ScopeRecord[] };
  latestSeq?: number;
}

const SCOPE_STATUSES: readonly ScopeStatus[] = [
  '=TODO',
  '=WAIT',
  '=ACT',
  '=DONE',
  '=BLK',
];

const RUN_STATUSES: readonly RunLifecycleStatus[] = [
  'idle',
  'running',
  'paused',
  'completed',
  'aborted',
  'error',
];

function isScopeStatus(value: unknown): value is ScopeStatus {
  return (
    typeof value === 'string' &&
    (SCOPE_STATUSES as readonly string[]).includes(value)
  );
}

function isRunStatus(value: unknown): value is RunLifecycleStatus {
  return (
    typeof value === 'string' &&
    (RUN_STATUSES as readonly string[]).includes(value)
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringArrayFrom(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function finiteNumberFrom(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function defaultRunStatus(): RunStatusSnapshot {
  return {
    status: 'idle',
    activeRunId: null,
    startedAt: null,
    lastError: null,
  };
}

function normalizeWorkspace(raw: unknown): WorkspaceSummary {
  const record = asRecord(raw) ?? {};
  const preflightRecord = asRecord(record.preflight);
  let preflight: WorkspacePreflight | null = null;
  if (preflightRecord) {
    const rawIssues = Array.isArray(preflightRecord.issues)
      ? preflightRecord.issues
      : [];
    const issues: WorkspacePreflightIssue[] = [];
    for (const item of rawIssues) {
      const issue = asRecord(item);
      if (!issue || typeof issue.message !== 'string') continue;
      issues.push({
        severity:
          typeof issue.severity === 'string' ? issue.severity : 'error',
        code: typeof issue.code === 'string' ? issue.code : 'issue',
        message: issue.message,
        ...(typeof issue.path === 'string' ? { path: issue.path } : {}),
      });
    }
    preflight = { ok: preflightRecord.ok === true, issues };
  }
  return {
    opened: record.opened === true,
    projectRoot:
      typeof record.projectRoot === 'string' ? record.projectRoot : null,
    layoutMode:
      typeof record.layoutMode === 'string' ? record.layoutMode : null,
    providerIds: stringArrayFrom(record.providerIds) ?? [],
    preflight,
    recentProjects: stringArrayFrom(record.recentProjects) ?? [],
  };
}

function normalizeRunStatus(raw: unknown): RunStatusSnapshot {
  const record = asRecord(raw) ?? {};
  const status = isRunStatus(record.status) ? record.status : 'idle';
  return {
    status,
    activeRunId:
      typeof record.activeRunId === 'string' ? record.activeRunId : null,
    startedAt:
      typeof record.startedAt === 'string' ? record.startedAt : null,
    ...(record.lastResult !== undefined
      ? { lastResult: record.lastResult }
      : {}),
    lastError:
      typeof record.lastError === 'string' ? record.lastError : null,
  };
}

function normalizeRunList(raw: unknown): RunListEntry[] {
  const record = asRecord(raw);
  const rawRuns = record && Array.isArray(record.runs) ? record.runs : [];
  const runs: RunListEntry[] = [];
  for (const item of rawRuns) {
    const entry = asRecord(item);
    if (!entry || typeof entry.runId !== 'string') continue;
    runs.push({
      runId: entry.runId,
      eventCount: finiteNumberFrom(entry.eventCount) ?? 0,
      totalCostUsd: finiteNumberFrom(entry.totalCostUsd) ?? 0,
      passedGates: finiteNumberFrom(entry.passedGates) ?? 0,
      failedGates: finiteNumberFrom(entry.failedGates) ?? 0,
      firstAt: typeof entry.firstAt === 'string' ? entry.firstAt : '',
      lastAt: typeof entry.lastAt === 'string' ? entry.lastAt : '',
    });
  }
  return runs;
}

function normalizeActivityEvent(raw: unknown): ActivityEvent | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = finiteNumberFrom(record.id) ?? finiteNumberFrom(record.seq);
  if (id === undefined) return null;
  const seq = finiteNumberFrom(record.seq) ?? id;
  return {
    id: Math.trunc(id),
    seq: Math.trunc(seq),
    run_id: typeof record.run_id === 'string' ? record.run_id : '',
    scope_id: typeof record.scope_id === 'string' ? record.scope_id : null,
    node_id: typeof record.node_id === 'string' ? record.node_id : null,
    event_type:
      typeof record.event_type === 'string' ? record.event_type : 'status',
    payload: asRecord(record.payload) ?? {},
    prompt_tokens: finiteNumberFrom(record.prompt_tokens) ?? 0,
    cached_tokens: finiteNumberFrom(record.cached_tokens) ?? 0,
    completion_tokens: finiteNumberFrom(record.completion_tokens) ?? 0,
    estimated_cost_usd: finiteNumberFrom(record.estimated_cost_usd) ?? 0,
    created_at: typeof record.created_at === 'string' ? record.created_at : '',
  };
}

function defaultScope(scopeId: string, updatedAt: string): ScopeRecord {
  return {
    scope_id: scopeId,
    cluster: '',
    status: '=TODO',
    phase: '',
    sub_reason: '',
    paths_rw: [],
    paths_ro: [],
    depends_on: [],
    blocked_by: [],
    exclusive_lock: false,
    contract_change: false,
    active_epoch: 0,
    rebase_attempts: 0,
    updated_at: updatedAt,
  };
}

/** Apply one board event to the scope projection (pure). */
export function applyBoardEventToScopes(
  scopesById: Record<string, ScopeRecord>,
  event: BoardEvent,
): Record<string, ScopeRecord> {
  if (
    !event ||
    typeof event !== 'object' ||
    typeof event.scope_id !== 'string' ||
    event.scope_id === ''
  ) {
    return scopesById;
  }
  if (event.event_type === 'scope_deleted') {
    if (!(event.scope_id in scopesById)) return scopesById;
    const next = { ...scopesById };
    delete next[event.scope_id];
    return next;
  }
  const existing = scopesById[event.scope_id];
  const payload = asRecord(event.payload) ?? {};
  const embedded = asRecord(payload.scope);
  const raw = embedded ?? payload;
  const next: ScopeRecord = existing
    ? { ...existing }
    : defaultScope(
        event.scope_id,
        typeof event.created_at === 'string' ? event.created_at : '',
      );

  if (isScopeStatus(raw.status)) next.status = raw.status;
  if (typeof raw.cluster === 'string') next.cluster = raw.cluster;
  if (typeof raw.phase === 'string') next.phase = raw.phase;
  if (typeof raw.sub_reason === 'string') next.sub_reason = raw.sub_reason;
  const pathsRw = stringArrayFrom(raw.paths_rw);
  if (pathsRw) next.paths_rw = pathsRw;
  const pathsRo = stringArrayFrom(raw.paths_ro);
  if (pathsRo) next.paths_ro = pathsRo;
  const dependsOn = stringArrayFrom(raw.depends_on);
  if (dependsOn) next.depends_on = dependsOn;
  const blockedBy = stringArrayFrom(raw.blocked_by);
  if (blockedBy) next.blocked_by = blockedBy;
  if (typeof raw.exclusive_lock === 'boolean') {
    next.exclusive_lock = raw.exclusive_lock;
  } else if (typeof raw.exclusive_lock === 'number') {
    next.exclusive_lock = raw.exclusive_lock === 1;
  }
  if (typeof raw.contract_change === 'boolean') {
    next.contract_change = raw.contract_change;
  } else if (typeof raw.contract_change === 'number') {
    next.contract_change = raw.contract_change === 1;
  }
  const activeEpoch = finiteNumberFrom(raw.active_epoch);
  if (activeEpoch !== undefined) {
    next.active_epoch = activeEpoch;
  } else {
    const leaseEpoch = finiteNumberFrom(raw.lease_epoch);
    if (leaseEpoch !== undefined) next.active_epoch = leaseEpoch;
  }
  const rebaseAttempts = finiteNumberFrom(raw.rebase_attempts);
  if (rebaseAttempts !== undefined) next.rebase_attempts = rebaseAttempts;
  if (typeof raw.updated_at === 'string') {
    next.updated_at = raw.updated_at;
  } else if (!existing && typeof event.created_at === 'string') {
    next.updated_at = event.created_at;
  }
  // Always key and identify by event.scope_id; never let a payload redirect
  // the projection to a different key.
  next.scope_id = event.scope_id;

  return { ...scopesById, [event.scope_id]: next };
}

function mapScopes(scopes: ScopeRecord[]): Record<string, ScopeRecord> {
  const byId: Record<string, ScopeRecord> = {};
  for (const scope of scopes) {
    if (!scope || typeof scope.scope_id !== 'string') continue;
    byId[scope.scope_id] = { ...scope };
  }
  return byId;
}

interface HttpError extends Error {
  status?: number;
  reason?: string;
}

function httpError(status: number, payload: unknown): HttpError {
  const record = asRecord(payload);
  const base =
    record && typeof record.error === 'string' && record.error !== ''
      ? record.error
      : `HTTP ${status}`;
  const reason =
    record && typeof record.reason === 'string' ? record.reason : undefined;
  const message = `HTTP ${status}: ${base}${reason ? ` (${reason})` : ''}`;
  const error = new Error(message) as HttpError;
  error.status = status;
  error.reason = reason;
  return error;
}

function apiUrl(url: string): string {
  const origin = getBackendOriginSync();
  if (origin === '' || !url.startsWith('/')) return url;
  return `${origin}${url}`;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(init?.headers
      ? (init.headers as Record<string, string>)
      : {}),
  };
  const response = await fetch(apiUrl(url), { ...init, headers });
  const rawText = await response.text();
  let payload: unknown = null;
  if (rawText.trim() !== '') {
    try {
      payload = JSON.parse(rawText) as unknown;
    } catch {
      payload = { error: rawText.slice(0, 200) };
    }
  }
  if (!response.ok) {
    throw httpError(response.status, payload);
  }
  return payload as T;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message;
  if (typeof error === 'string' && error !== '') return error;
  return 'Request failed';
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(toErrorMessage(error));
}

// Module-scoped single-flight resync coordination.
let activeResync: Promise<void> | null = null;
let bufferedEvents: BoardEvent[] = [];
let drainInFlight: Promise<void> | null = null;
let resyncGeneration = 0;

export const useBoardStore = create<BoardStoreState>((set, get) => ({
  scopesById: {},
  lastSeq: 0,
  initialized: false,
  needsResync: false,
  connectionStatus: 'connecting',
  selectedScopeId: null,
  viewMode: 'scopes',
  health: null,
  runSummary: null,
  activeRunId: null,
  actionPending: false,
  pendingActions: 0,
  lastError: null,
  workspace: null,
  workspaceBusy: false,
  workspaceError: null,
  runStatus: defaultRunStatus(),
  runs: [],
  activityEvents: [],
  sidebarOpen: true,
  createScopeOpen: false,
  searchQuery: '',
  statusFilter: 'ALL',
  hoveredScopeId: null,
  dockTab: 'activity',

  applyInitialSnapshot: (scopes, latestSeq) => {
    resyncGeneration += 1;
    const nextScopes = mapScopes(scopes);
    const current = get();
    const currentSelected = current.selectedScopeId;
    const currentHovered = current.hoveredScopeId;
    set({
      scopesById: nextScopes,
      lastSeq: Math.max(current.lastSeq, latestSeq),
      initialized: true,
      needsResync: false,
      selectedScopeId:
        currentSelected && nextScopes[currentSelected]
          ? currentSelected
          : null,
      hoveredScopeId:
        currentHovered && nextScopes[currentHovered]
          ? currentHovered
          : null,
      lastError: null,
    });
  },

  fetchInitialSnapshot: async () => {
    if (activeResync) {
      const current = activeResync;
      await current.catch(() => {});
      if (get().initialized) return;
    }
    const token = ++resyncGeneration;
    let tracked!: Promise<void>;
    const run = (async () => {
      set({ needsResync: true, connectionStatus: 'resyncing' });
      try {
        const page = await requestJson<InitialSnapshotResponse>(
          '/api/board/scopes',
        );
        if (token !== resyncGeneration) return;
        const scopes = Array.isArray(page.scopes)
          ? page.scopes
          : page.snapshot && Array.isArray(page.snapshot.scopes)
            ? page.snapshot.scopes
            : [];
        const latestSeq =
          typeof page.latestSeq === 'number' &&
          Number.isFinite(page.latestSeq)
            ? page.latestSeq
            : get().lastSeq;
        if (get().lastSeq > latestSeq) {
          set({
            needsResync: false,
            connectionStatus: 'connected',
          });
          return;
        }
        get().applyInitialSnapshot(scopes, latestSeq);
        set({ connectionStatus: 'connected' });
      } catch (error) {
        if (token === resyncGeneration) {
          set({
            needsResync: true,
            connectionStatus: 'disconnected',
            lastError: toErrorMessage(error),
          });
        }
        throw asError(error);
      }
    })();
    tracked = run.finally(() => {
      if (activeResync === tracked) activeResync = null;
      void drainBufferedBoardEvents().catch(() => {});
    });
    activeResync = tracked;
    try {
      await tracked;
    } catch (error) {
      throw asError(error);
    }
  },

  resyncFromSeq: async (sinceSeq) => {
    if (sinceSeq === 0 && !get().initialized) {
      await get().fetchInitialSnapshot();
      return;
    }
    if (activeResync) {
      const active = activeResync;
      await active.catch(() => {});
      if (get().lastSeq < sinceSeq) {
        await get().resyncFromSeq(get().lastSeq);
      }
      return;
    }
    const token = ++resyncGeneration;
    let tracked!: Promise<void>;
    const run = (async () => {
      set({ needsResync: true, connectionStatus: 'resyncing' });
      try {
        const page = await requestJson<BoardEventsPage>(
          `/api/board/scopes?since_seq=${encodeURIComponent(String(sinceSeq))}`,
        );
        if (token !== resyncGeneration) return;
        const latestSeq =
          typeof page.latestSeq === 'number' && Number.isFinite(page.latestSeq)
            ? page.latestSeq
            : get().lastSeq;
        const currentLastSeq = get().lastSeq;
        const nextLastSeq = Math.max(currentLastSeq, latestSeq);
        if (page.snapshot && Array.isArray(page.snapshot.scopes)) {
          const nextScopes = mapScopes(page.snapshot.scopes);
          const currentSelected = get().selectedScopeId;
          const currentHovered = get().hoveredScopeId;
          set({
            scopesById: nextScopes,
            lastSeq: nextLastSeq,
            initialized: true,
            needsResync: false,
            connectionStatus: 'connected',
            lastError: null,
            selectedScopeId:
              currentSelected && nextScopes[currentSelected]
                ? currentSelected
                : null,
            hoveredScopeId:
              currentHovered && nextScopes[currentHovered]
                ? currentHovered
                : null,
          });
          return;
        }
        const events = Array.isArray(page.events)
          ? [...page.events].sort((left, right) => left.seq - right.seq)
          : [];
        let nextScopes = { ...get().scopesById };
        for (const event of events) {
          if (!event || typeof event.seq !== 'number') continue;
          if (event.seq <= sinceSeq) continue;
          nextScopes = applyBoardEventToScopes(nextScopes, event);
        }
        const currentSelected = get().selectedScopeId;
        const currentHovered = get().hoveredScopeId;
        set({
          scopesById: nextScopes,
          lastSeq: nextLastSeq,
          initialized: true,
          needsResync: false,
          connectionStatus: 'connected',
          lastError: null,
          ...(currentSelected && !nextScopes[currentSelected]
            ? { selectedScopeId: null }
            : {}),
          ...(currentHovered && !nextScopes[currentHovered]
            ? { hoveredScopeId: null }
            : {}),
        });
      } catch (error) {
        if (token === resyncGeneration) {
          set({
            needsResync: true,
            connectionStatus: 'disconnected',
            lastError: toErrorMessage(error),
          });
        }
        throw asError(error);
      }
    })();
    tracked = run.finally(() => {
      if (activeResync === tracked) activeResync = null;
      void drainBufferedBoardEvents().catch(() => {});
    });
    activeResync = tracked;
    try {
      await tracked;
    } catch (error) {
      throw asError(error);
    }
  },

  handleBoardEvent: async (event) => {
    if (!event || typeof event.seq !== 'number') return;
    if (activeResync) {
      bufferedEvents.push(event);
      const active = activeResync;
      await active.catch(() => {});
      await drainBufferedBoardEvents();
      return;
    }
    const currentLastSeq = get().lastSeq;
    if (event.seq <= currentLastSeq) return;
    if (event.seq === currentLastSeq + 1) {
      const payload = asRecord(event.payload) ?? {};
      const hasEmbeddedScope = asRecord(payload.scope) !== undefined;
      const isDeleted = event.event_type === 'scope_deleted';
      if (
        !isDeleted &&
        !hasEmbeddedScope &&
        !get().scopesById[event.scope_id]
      ) {
        set({ needsResync: true });
        await get().fetchInitialSnapshot();
        return;
      }
      const nextScopes = applyBoardEventToScopes(get().scopesById, event);
      const state = get();
      set({
        scopesById: nextScopes,
        lastSeq: event.seq,
        ...(isDeleted && state.selectedScopeId === event.scope_id
          ? { selectedScopeId: null }
          : {}),
        ...(isDeleted && state.hoveredScopeId === event.scope_id
          ? { hoveredScopeId: null }
          : {}),
      });
      return;
    }
    set({ needsResync: true });
    await get().resyncFromSeq(currentLastSeq);
  },

  handleBoardHello: async (latestSeq) => {
    if (latestSeq > get().lastSeq) {
      await get().resyncFromSeq(get().lastSeq);
      return;
    }
    set({ connectionStatus: 'connected' });
  },

  handleWorkspaceChanged: async () => {
    resyncGeneration += 1;
    activeResync = null;
    drainInFlight = null;
    bufferedEvents = [];
    set({
      scopesById: {},
      lastSeq: 0,
      initialized: false,
      needsResync: true,
      selectedScopeId: null,
      hoveredScopeId: null,
      activityEvents: [],
      runSummary: null,
      activeRunId: null,
      runs: [],
      runStatus: defaultRunStatus(),
      lastError: null,
    });
    try {
      const workspace = await get().fetchWorkspace();
      if (workspace.opened) {
        await Promise.all([
          get().fetchInitialSnapshot().catch(() => undefined),
          get().fetchRunStatus().catch(() => undefined),
          get().fetchRuns().catch(() => undefined),
        ]);
      }
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
    }
  },

  handleRunStatus: async (frame) => {
    const previous = get().runStatus;
    const next = normalizeRunStatus(frame);
    set((state) => ({
      runStatus: next,
      ...(next.activeRunId && !state.activeRunId
        ? { activeRunId: next.activeRunId }
        : {}),
      lastError: null,
    }));
    const isTerminal = (status: RunLifecycleStatus): boolean =>
      status === 'completed' || status === 'aborted' || status === 'error';
    if (isTerminal(next.status) && !isTerminal(previous.status)) {
      const runId =
        next.activeRunId ?? previous.activeRunId ?? get().activeRunId;
      const tasks: Array<Promise<unknown>> = [
        get().fetchRuns().catch(() => undefined),
      ];
      if (runId && runId.trim() !== '') {
        tasks.push(get().loadRunEvents(runId).catch(() => undefined));
        if (get().runSummary?.runId === runId) {
          tasks.push(get().fetchRunSummary(runId).catch(() => undefined));
        }
      }
      await Promise.all(tasks);
    }
  },

  handleTelemetryEvent: (rawEvent) => {
    const event = normalizeActivityEvent(rawEvent);
    if (!event) return;
    set((state) => {
      const duplicate = state.activityEvents.some(
        (existing) =>
          existing.id === event.id ||
          (event.seq !== undefined &&
            (existing.id === event.seq || existing.seq === event.seq)) ||
          existing.seq === event.id,
      );
      if (duplicate) return {};
      const next = [...state.activityEvents, event]
        .sort((left, right) => left.id - right.id)
        .slice(-500);
      const selected =
        state.activeRunId && state.activeRunId.trim() !== ''
          ? state.activeRunId
          : event.run_id !== ''
            ? event.run_id
            : null;
      return {
        activityEvents: next,
        ...(selected && selected !== state.activeRunId
          ? { activeRunId: selected }
          : {}),
      };
    });
  },

  dispatchScopeAction: async (scopeId, action) => {
    const pendingActions = get().pendingActions + 1;
    set({ pendingActions, actionPending: pendingActions > 0, lastError: null });
    try {
      const response = await requestJson<{
        ok: boolean;
        action: ScopeAction;
        scope?: ScopeRecord;
        seq?: number;
        removedPaths?: string[];
      }>(
        `/api/board/scopes/${encodeURIComponent(scopeId)}/action`,
        {
          method: 'POST',
          body: JSON.stringify({ action }),
        },
      );
      const updatedScope =
        response.scope && typeof response.scope === 'object'
          ? response.scope
          : undefined;
      set((state) => {
        const nextPending = Math.max(0, state.pendingActions - 1);
        const matchesScope =
          updatedScope !== undefined &&
          typeof updatedScope.scope_id === 'string' &&
          updatedScope.scope_id === scopeId;
        if (!matchesScope) {
          return {
            pendingActions: nextPending,
            actionPending: nextPending > 0,
            lastError:
              updatedScope !== undefined
                ? `Action response scope mismatch: expected ${scopeId}`
                : null,
          };
        }
        return {
          scopesById: {
            ...state.scopesById,
            [scopeId]: updatedScope,
          },
          pendingActions: nextPending,
          actionPending: nextPending > 0,
          lastError: null,
        };
      });
    } catch (error) {
      set((state) => {
        const nextPending = Math.max(0, state.pendingActions - 1);
        return {
          pendingActions: nextPending,
          actionPending: nextPending > 0,
          lastError: toErrorMessage(error),
        };
      });
      throw asError(error);
    }
  },

  fetchHealth: async () => {
    try {
      const health = await requestJson<HealthResponse>('/api/health');
      set({ health, lastError: null });
      return health;
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
      throw asError(error);
    }
  },

  fetchRunSummary: async (runId) => {
    try {
      const summary = await requestJson<RunSummaryResponse>(
        `/api/runs/${encodeURIComponent(runId)}/summary`,
      );
      set({ runSummary: summary, activeRunId: runId, lastError: null });
      return summary;
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
      throw asError(error);
    }
  },

  approveBootstrap: async (signoffBy) => {
    try {
      const result = await requestJson<{ ok: boolean; signoffBy: string }>(
        '/api/bootstrap/approve',
        {
          method: 'POST',
          body: JSON.stringify({ signoffBy }),
        },
      );
      set({ lastError: null });
      return result;
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
      throw asError(error);
    }
  },

  bootstrapStudio: async () => {
    try {
      await resolveBackendOrigin();
      const healthTask = get().fetchHealth().catch(() => undefined);
      const workspace = await get().fetchWorkspace();
      await healthTask;
      if (workspace.opened) {
        await Promise.all([
          get().fetchInitialSnapshot().catch(() => undefined),
          get().fetchRunStatus().catch(() => undefined),
          get().fetchRuns().catch(() => undefined),
        ]);
      }
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
    }
  },

  fetchWorkspace: async () => {
    try {
      const workspace = normalizeWorkspace(
        await requestJson<unknown>('/api/workspace'),
      );
      set({ workspace, workspaceError: null, lastError: null });
      return workspace;
    } catch (error) {
      const message = toErrorMessage(error);
      set({ workspaceError: message, lastError: message });
      throw asError(error);
    }
  },

  openWorkspace: async (projectRoot) => {
    set({ workspaceBusy: true, workspaceError: null, lastError: null });
    try {
      const workspace = normalizeWorkspace(
        await requestJson<unknown>('/api/workspace/open', {
          method: 'POST',
          body: JSON.stringify({ projectRoot }),
        }),
      );
      resyncGeneration += 1;
      activeResync = null;
      drainInFlight = null;
      bufferedEvents = [];
      set({
        workspace,
        workspaceBusy: false,
        workspaceError: null,
        scopesById: {},
        lastSeq: 0,
        initialized: false,
        needsResync: false,
        selectedScopeId: null,
        hoveredScopeId: null,
        activityEvents: [],
        runSummary: null,
        activeRunId: null,
        runs: [],
        runStatus: defaultRunStatus(),
        lastError: null,
      });
      return workspace;
    } catch (error) {
      const message = toErrorMessage(error);
      set({
        workspaceBusy: false,
        workspaceError: message,
        lastError: message,
      });
      throw asError(error);
    }
  },

  closeWorkspace: async () => {
    set({ workspaceBusy: true, workspaceError: null, lastError: null });
    try {
      const workspace = normalizeWorkspace(
        await requestJson<unknown>('/api/workspace/close', {
          method: 'POST',
        }),
      );
      resyncGeneration += 1;
      activeResync = null;
      drainInFlight = null;
      bufferedEvents = [];
      set({
        workspace,
        workspaceBusy: false,
        workspaceError: null,
        scopesById: {},
        lastSeq: 0,
        initialized: false,
        needsResync: false,
        selectedScopeId: null,
        hoveredScopeId: null,
        activityEvents: [],
        runSummary: null,
        activeRunId: null,
        runs: [],
        runStatus: defaultRunStatus(),
        lastError: null,
      });
      return workspace;
    } catch (error) {
      const message = toErrorMessage(error);
      set({
        workspaceBusy: false,
        workspaceError: message,
        lastError: message,
      });
      throw asError(error);
    }
  },

  fetchRunStatus: async () => {
    try {
      const runStatus = normalizeRunStatus(
        await requestJson<unknown>('/api/runs/status'),
      );
      set((state) => ({
        runStatus,
        ...(runStatus.activeRunId && !state.activeRunId
          ? { activeRunId: runStatus.activeRunId }
          : {}),
        lastError: null,
      }));
      return runStatus;
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
      throw asError(error);
    }
  },

  fetchRuns: async () => {
    try {
      const runs = normalizeRunList(await requestJson<unknown>('/api/runs'));
      set({ runs, lastError: null });
      return runs;
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
      throw asError(error);
    }
  },

  startRun: async (opts) => {
    try {
      const body =
        opts && (opts.runId !== undefined || opts.modelOverride !== undefined)
          ? JSON.stringify({
              ...(opts.runId !== undefined ? { runId: opts.runId } : {}),
              ...(opts.modelOverride !== undefined
                ? { modelOverride: opts.modelOverride }
                : {}),
            })
          : undefined;
      const raw = await requestJson<
        { ok?: boolean; runId?: string; status?: string } | null
      >('/api/runs/start', {
        method: 'POST',
        ...(body !== undefined ? { body } : {}),
      });
      const runId =
        typeof raw?.runId === 'string'
          ? raw.runId
          : (opts?.runId ?? '');
      const status = typeof raw?.status === 'string' ? raw.status : 'running';
      set({
        runStatus: {
          status: 'running',
          activeRunId: runId === '' ? null : runId,
          startedAt: new Date().toISOString(),
          lastError: null,
        },
        ...(runId !== '' ? { activeRunId: runId } : {}),
        lastError: null,
      });
      return { ok: raw?.ok !== false, runId, status };
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
      throw asError(error);
    }
  },

  pauseRun: async () => {
    try {
      const raw = await requestJson<{
        ok?: boolean;
        status?: string;
        runId?: string;
      } | null>('/api/runs/pause', { method: 'POST' });
      set((state) => ({
        runStatus: { ...state.runStatus, status: 'paused', lastError: null },
        lastError: null,
      }));
      return {
        ok: raw?.ok !== false,
        status: typeof raw?.status === 'string' ? raw.status : 'paused',
        ...(typeof raw?.runId === 'string' ? { runId: raw.runId } : {}),
      };
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
      throw asError(error);
    }
  },

  resumeRun: async () => {
    try {
      const raw = await requestJson<{
        ok?: boolean;
        status?: string;
        runId?: string;
      } | null>('/api/runs/resume', { method: 'POST' });
      set((state) => ({
        runStatus: { ...state.runStatus, status: 'running', lastError: null },
        lastError: null,
      }));
      return {
        ok: raw?.ok !== false,
        status: typeof raw?.status === 'string' ? raw.status : 'running',
        ...(typeof raw?.runId === 'string' ? { runId: raw.runId } : {}),
      };
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
      throw asError(error);
    }
  },

  abortRun: async () => {
    try {
      const raw = await requestJson<{
        ok?: boolean;
        status?: string;
        runId?: string;
      } | null>('/api/runs/abort', { method: 'POST' });
      set((state) => ({
        runStatus: {
          ...state.runStatus,
          status: 'aborted',
          activeRunId: null,
          lastError: null,
        },
        lastError: null,
      }));
      return {
        ok: raw?.ok !== false,
        status: typeof raw?.status === 'string' ? raw.status : 'aborted',
        ...(typeof raw?.runId === 'string' ? { runId: raw.runId } : {}),
      };
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
      throw asError(error);
    }
  },

  createScope: async (payload) => {
    const pendingActions = get().pendingActions + 1;
    set({ pendingActions, actionPending: pendingActions > 0, lastError: null });
    try {
      const response = await requestJson<{
        ok: boolean;
        scope: ScopeRecord;
        seq: number;
      }>('/api/board/scopes', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const scope =
        response && response.scope && typeof response.scope.scope_id === 'string'
          ? response.scope
          : undefined;
      set((state) => {
        const nextPending = Math.max(0, state.pendingActions - 1);
        if (!scope) {
          return {
            pendingActions: nextPending,
            actionPending: nextPending > 0,
            lastError: 'Scope create response missing scope',
          };
        }
        return {
          scopesById: { ...state.scopesById, [scope.scope_id]: scope },
          pendingActions: nextPending,
          actionPending: nextPending > 0,
          lastError: null,
        };
      });
      return response;
    } catch (error) {
      set((state) => {
        const nextPending = Math.max(0, state.pendingActions - 1);
        return {
          pendingActions: nextPending,
          actionPending: nextPending > 0,
          lastError: toErrorMessage(error),
        };
      });
      throw asError(error);
    }
  },

  deleteScope: async (scopeId) => {
    const pendingActions = get().pendingActions + 1;
    set({ pendingActions, actionPending: pendingActions > 0, lastError: null });
    try {
      const response = await requestJson<{
        ok: boolean;
        scopeId: string;
        seq: number;
      }>(`/api/board/scopes/${encodeURIComponent(scopeId)}`, {
        method: 'DELETE',
      });
      set((state) => {
        const nextScopes = { ...state.scopesById };
        delete nextScopes[scopeId];
        const nextPending = Math.max(0, state.pendingActions - 1);
        return {
          scopesById: nextScopes,
          selectedScopeId:
            state.selectedScopeId === scopeId ? null : state.selectedScopeId,
          hoveredScopeId:
            state.hoveredScopeId === scopeId ? null : state.hoveredScopeId,
          pendingActions: nextPending,
          actionPending: nextPending > 0,
          lastError: null,
        };
      });
      return response;
    } catch (error) {
      set((state) => {
        const nextPending = Math.max(0, state.pendingActions - 1);
        return {
          pendingActions: nextPending,
          actionPending: nextPending > 0,
          lastError: toErrorMessage(error),
        };
      });
      throw asError(error);
    }
  },

  loadRunEvents: async (runId) => {
    const trimmed = runId.trim();
    if (trimmed === '') return;
    try {
      const payload = await requestJson<{ runId?: string; events?: unknown }>(
        `/api/runs/${encodeURIComponent(trimmed)}/events`,
      );
      const incoming = Array.isArray(payload?.events)
        ? payload.events
            .map((entry) => normalizeActivityEvent(entry))
            .filter((entry): entry is ActivityEvent => entry !== null)
        : [];
      set((state) => {
        const byId = new Map<number, ActivityEvent>();
        for (const event of incoming) byId.set(event.id, event);
        for (const event of state.activityEvents) {
          if (event.run_id === trimmed && !byId.has(event.id)) {
            byId.set(event.id, event);
          }
        }
        const activityEvents = [...byId.values()]
          .sort((left, right) => left.id - right.id)
          .slice(-500);
        return {
          activityEvents,
          activeRunId: trimmed,
          lastError: null,
        };
      });
    } catch (error) {
      set({ lastError: toErrorMessage(error) });
      throw asError(error);
    }
  },

  setSelectedScopeId: (selectedScopeId) => set({ selectedScopeId }),
  setViewMode: (viewMode) => set({ viewMode }),
  setConnectionStatus: (connectionStatus) => set({ connectionStatus }),
  setActiveRunId: (activeRunId) => set({ activeRunId }),
  clearLastError: () => set({ lastError: null }),
  setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),
  setCreateScopeOpen: (createScopeOpen) => set({ createScopeOpen }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setStatusFilter: (statusFilter) => set({ statusFilter }),
  setHoveredScopeId: (hoveredScopeId) => set({ hoveredScopeId }),
  setDockTab: (dockTab) => set({ dockTab }),
}));

async function drainBufferedBoardEvents(): Promise<void> {
  if (drainInFlight) return drainInFlight;
  const run = (async () => {
    while (bufferedEvents.length > 0) {
      if (activeResync) {
        await activeResync.catch(() => {});
        continue;
      }
      bufferedEvents.sort((left, right) => left.seq - right.seq);
      const next = bufferedEvents.shift();
      if (!next) break;
      await useBoardStore.getState().handleBoardEvent(next);
    }
  })();
  let wrapped!: Promise<void>;
  wrapped = run.finally(() => {
    if (drainInFlight === wrapped) drainInFlight = null;
  });
  drainInFlight = wrapped;
  return wrapped;
}

/** Reset store + in-flight resync coordination (tests/dev helpers). */
export function resetBoardStore(): void {
  resyncGeneration += 1;
  activeResync = null;
  drainInFlight = null;
  bufferedEvents = [];
  setBackendOrigin('');
  useBoardStore.setState({
    scopesById: {},
    lastSeq: 0,
    initialized: false,
    needsResync: false,
    connectionStatus: 'connecting',
    selectedScopeId: null,
    viewMode: 'scopes',
    health: null,
    runSummary: null,
    activeRunId: null,
    actionPending: false,
    pendingActions: 0,
    lastError: null,
    workspace: null,
    workspaceBusy: false,
    workspaceError: null,
    runStatus: defaultRunStatus(),
    runs: [],
    activityEvents: [],
    sidebarOpen: true,
    createScopeOpen: false,
    searchQuery: '',
    statusFilter: 'ALL',
    hoveredScopeId: null,
    dockTab: 'activity',
  });
}
