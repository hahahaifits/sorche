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

  applyInitialSnapshot: (scopes: ScopeRecord[], latestSeq: number) => void;
  fetchInitialSnapshot: () => Promise<void>;
  handleBoardEvent: (event: BoardEvent) => Promise<void>;
  handleBoardHello: (latestSeq: number) => Promise<void>;
  resyncFromSeq: (sinceSeq: number) => Promise<void>;
  dispatchScopeAction: (scopeId: string, action: ScopeAction) => Promise<void>;
  fetchHealth: () => Promise<HealthResponse>;
  fetchRunSummary: (runId: string) => Promise<RunSummaryResponse>;
  approveBootstrap: (
    signoffBy: string,
  ) => Promise<{ ok: boolean; signoffBy: string }>;
  setSelectedScopeId: (scopeId: string | null) => void;
  setViewMode: (mode: ViewMode) => void;
  setConnectionStatus: (status: ConnectionStatus) => void;
  setActiveRunId: (runId: string | null) => void;
  clearLastError: () => void;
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

function isScopeStatus(value: unknown): value is ScopeStatus {
  return (
    typeof value === 'string' &&
    (SCOPE_STATUSES as readonly string[]).includes(value)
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

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(init?.headers
      ? (init.headers as Record<string, string>)
      : {}),
  };
  const response = await fetch(url, { ...init, headers });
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

  applyInitialSnapshot: (scopes, latestSeq) => {
    resyncGeneration += 1;
    const nextScopes = mapScopes(scopes);
    const current = get();
    const currentSelected = current.selectedScopeId;
    set({
      scopesById: nextScopes,
      lastSeq: Math.max(current.lastSeq, latestSeq),
      initialized: true,
      needsResync: false,
      selectedScopeId:
        currentSelected && nextScopes[currentSelected]
          ? currentSelected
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
        set({
          scopesById: nextScopes,
          lastSeq: nextLastSeq,
          initialized: true,
          needsResync: false,
          connectionStatus: 'connected',
          lastError: null,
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
      if (
        !hasEmbeddedScope &&
        !get().scopesById[event.scope_id]
      ) {
        set({ needsResync: true });
        await get().fetchInitialSnapshot();
        return;
      }
      set({
        scopesById: applyBoardEventToScopes(get().scopesById, event),
        lastSeq: event.seq,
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

  setSelectedScopeId: (selectedScopeId) => set({ selectedScopeId }),
  setViewMode: (viewMode) => set({ viewMode }),
  setConnectionStatus: (connectionStatus) => set({ connectionStatus }),
  setActiveRunId: (activeRunId) => set({ activeRunId }),
  clearLastError: () => set({ lastError: null }),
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
  });
}
