import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  resetBoardStore,
  useBoardStore,
  type BoardEvent,
  type ScopeRecord,
  type ScopeStatus,
} from './board-store';
import {
  createBoardWsClient,
  type BoardSocketLike,
} from '../lib/ws-client';

const originalFetch = globalThis.fetch;

function resetStore(): void {
  resetBoardStore();
}

function makeScope(
  scopeId: string,
  status: ScopeStatus = '=TODO',
  overrides: Partial<ScopeRecord> = {},
): ScopeRecord {
  return {
    scope_id: scopeId,
    cluster: 'auth',
    status,
    phase: '',
    sub_reason: '',
    paths_rw: [`src/${scopeId}`],
    paths_ro: [],
    depends_on: [],
    blocked_by: [],
    exclusive_lock: false,
    contract_change: false,
    active_epoch: 0,
    rebase_attempts: 0,
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeEvent(
  seq: number,
  scopeId: string,
  payload: Record<string, unknown>,
  eventType = 'scope_transition',
): BoardEvent {
  return {
    seq,
    scope_id: scopeId,
    event_type: eventType,
    payload,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): Array<{ url: string; init?: RequestInit }> {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    calls.push({ url, ...(init ? { init } : {}) });
    return await handler(url, init);
  }) as typeof fetch;
  return calls;
}

describe('board-store board_seq state machine', () => {
  beforeEach(() => {
    resetStore();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('ignores duplicate and stale board events (seq <= lastSeq)', async () => {
    const calls = installFetch(() => jsonResponse({ events: [], latestSeq: 2 }));
    useBoardStore
      .getState()
      .applyInitialSnapshot([makeScope('scope-a', '=TODO')], 2);

    await useBoardStore
      .getState()
      .handleBoardEvent(makeEvent(2, 'scope-a', { status: '=DONE' }));
    await useBoardStore
      .getState()
      .handleBoardEvent(makeEvent(1, 'scope-a', { status: '=BLK' }));

    const state = useBoardStore.getState();
    expect(state.lastSeq).toBe(2);
    expect(state.scopesById['scope-a']?.status).toBe('=TODO');
    expect(calls.length).toBe(0);
    expect(state.needsResync).toBe(false);
  });

  test('applies contiguous events (seq === lastSeq + 1) in place', async () => {
    const calls = installFetch(() => jsonResponse({ events: [], latestSeq: 3 }));
    useBoardStore
      .getState()
      .applyInitialSnapshot(
        [makeScope('scope-a', '=TODO'), makeScope('scope-b', '=WAIT')],
        2,
      );
    const beforeA = useBoardStore.getState().scopesById['scope-a'];

    await useBoardStore.getState().handleBoardEvent(
      makeEvent(3, 'scope-a', {
        status: '=ACT',
        phase: 'executing',
        sub_reason: '',
        active_epoch: 4,
        exclusive_lock: true,
      }),
    );

    const state = useBoardStore.getState();
    expect(state.lastSeq).toBe(3);
    expect(state.scopesById['scope-a']?.status).toBe('=ACT');
    expect(state.scopesById['scope-a']?.phase).toBe('executing');
    expect(state.scopesById['scope-a']?.active_epoch).toBe(4);
    expect(state.scopesById['scope-a']?.exclusive_lock).toBe(true);
    expect(state.scopesById['scope-b']?.status).toBe('=WAIT');
    expect(state.scopesById['scope-a']).not.toBe(beforeA);
    expect(calls.length).toBe(0);
    expect(state.needsResync).toBe(false);
  });

  test('gap (seq > lastSeq + 1) resyncs from since_seq and reconciles exact statuses', async () => {
    const calls = installFetch((url) => {
      expect(url).toBe('/api/board/scopes?since_seq=1');
      return jsonResponse({
        latestSeq: 7,
        events: [
          makeEvent(2, 'scope-a', { status: '=ACT', phase: 'lane-1' }),
          makeEvent(3, 'scope-b', {
            status: '=BLK',
            sub_reason: 'merge_conflict',
            phase: 'quarantine',
          }),
          makeEvent(4, 'scope-b', {
            status: '=BLK',
            sub_reason: 'merge_conflict',
            phase: 'quarantine',
          }),
          makeEvent(5, 'scope-a', { status: '=ACT', phase: 'lane-1' }),
          makeEvent(6, 'scope-b', {
            status: '=BLK',
            sub_reason: 'merge_conflict',
            phase: 'quarantine',
          }),
          makeEvent(7, 'scope-a', { status: '=ACT', phase: 'lane-1' }),
        ],
      });
    });
    useBoardStore
      .getState()
      .applyInitialSnapshot(
        [makeScope('scope-a', '=TODO'), makeScope('scope-b', '=TODO')],
        1,
      );

    await useBoardStore.getState().handleBoardEvent(
      makeEvent(7, 'scope-a', { status: '=ACT', phase: 'lane-1' }),
    );

    const state = useBoardStore.getState();
    expect(calls.length).toBe(1);
    expect(state.lastSeq).toBe(7);
    expect(state.needsResync).toBe(false);
    expect(state.scopesById['scope-a']?.status).toBe('=ACT');
    expect(state.scopesById['scope-a']?.phase).toBe('lane-1');
    expect(state.scopesById['scope-b']?.status).toBe('=BLK');
    expect(state.scopesById['scope-b']?.sub_reason).toBe('merge_conflict');
    expect(state.scopesById['scope-b']?.phase).toBe('quarantine');
  });

  test('resync replaces state when the server returns snapshot fallback', async () => {
    const calls = installFetch((url) => {
      expect(url).toBe('/api/board/scopes?since_seq=1');
      return jsonResponse({
        events: [],
        latestSeq: 12,
        snapshot: {
          scopes: [
            makeScope('scope-a', '=DONE', { phase: 'merged' }),
            makeScope('scope-c', '=BLK', {
              sub_reason: 'deadlock_detected',
              blocked_by: ['scope-a'],
            }),
          ],
        },
      });
    });
    useBoardStore
      .getState()
      .applyInitialSnapshot(
        [makeScope('scope-a', '=ACT'), makeScope('scope-b', '=TODO')],
        1,
      );

    await useBoardStore.getState().handleBoardEvent(
      makeEvent(9, 'scope-c', { status: '=BLK' }),
    );

    const state = useBoardStore.getState();
    expect(calls.length).toBe(1);
    expect(state.lastSeq).toBe(12);
    expect(state.needsResync).toBe(false);
    expect(state.connectionStatus).toBe('connected');
    expect(Object.keys(state.scopesById).sort()).toEqual([
      'scope-a',
      'scope-c',
    ]);
    expect(state.scopesById['scope-a']?.status).toBe('=DONE');
    expect(state.scopesById['scope-b']).toBeUndefined();
    expect(state.scopesById['scope-c']?.status).toBe('=BLK');
    expect(state.scopesById['scope-c']?.sub_reason).toBe('deadlock_detected');
    expect(state.scopesById['scope-c']?.blocked_by).toEqual(['scope-a']);
  });

  test('board:hello with a higher latestSeq immediately triggers resync', async () => {
    const calls = installFetch((url) => {
      expect(url).toBe('/api/board/scopes?since_seq=4');
      return jsonResponse({
        latestSeq: 9,
        events: [
          makeEvent(5, 'scope-a', { status: '=DONE' }),
          makeEvent(9, 'scope-a', { status: '=DONE' }),
        ],
      });
    });
    useBoardStore
      .getState()
      .applyInitialSnapshot([makeScope('scope-a', '=ACT')], 4);

    await useBoardStore.getState().handleBoardHello(9);

    const state = useBoardStore.getState();
    expect(calls.length).toBe(1);
    expect(state.lastSeq).toBe(9);
    expect(state.scopesById['scope-a']?.status).toBe('=DONE');
  });
});

describe('board-store dispatchers', () => {
  beforeEach(() => {
    resetStore();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('dispatchScopeAction POSTs to the action route and applies the returned scope', async () => {
    const calls = installFetch((url, init) => {
      expect(url).toBe('/api/board/scopes/scope-a/action');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ action: 'unblock' });
      return jsonResponse({
        ok: true,
        action: 'unblock',
        scope: makeScope('scope-a', '=TODO', {
          phase: '',
          sub_reason: '',
          active_epoch: 5,
        }),
        seq: 8,
      });
    });
    useBoardStore
      .getState()
      .applyInitialSnapshot(
        [makeScope('scope-a', '=BLK', { sub_reason: 'deadlock_detected' })],
        7,
      );

    await useBoardStore
      .getState()
      .dispatchScopeAction('scope-a', 'unblock');

    const state = useBoardStore.getState();
    expect(calls.length).toBe(1);
    expect(state.actionPending).toBe(false);
    expect(state.lastError).toBeNull();
    expect(state.scopesById['scope-a']?.status).toBe('=TODO');
    expect(state.scopesById['scope-a']?.active_epoch).toBe(5);
    // Live board event stream remains authoritative for lastSeq.
    expect(state.lastSeq).toBe(7);
  });

  test('dispatchScopeAction surfaces 409 and 503 errors without corrupting state', async () => {
    const failures: Array<{ status: number; body: Record<string, unknown> }> = [
      {
        status: 409,
        body: { error: 'Scope is not blocked', reason: 'invalid_state' },
      },
      { status: 503, body: { error: 'Runner not attached' } },
    ];
    for (const failure of failures) {
      resetStore();
      const initial = makeScope('scope-a', '=BLK', {
        sub_reason: 'merge_conflict',
        active_epoch: 3,
      });
      useBoardStore
        .getState()
        .applyInitialSnapshot([initial], 11);
      const calls = installFetch((url, init) => {
        expect(url).toBe('/api/board/scopes/scope-a/action');
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual({
          action: 'discard_quarantine',
        });
        return jsonResponse(failure.body, failure.status);
      });

      await expect(
        useBoardStore
          .getState()
          .dispatchScopeAction('scope-a', 'discard_quarantine'),
      ).rejects.toThrow(new RegExp(String(failure.status)));

      const state = useBoardStore.getState();
      expect(calls.length).toBe(1);
      expect(state.actionPending).toBe(false);
      expect(state.lastError).toContain(String(failure.status));
      expect(state.lastError).toContain(String(failure.body.error));
      expect(state.lastSeq).toBe(11);
      expect(state.scopesById['scope-a']).toEqual(initial);
    }
  });

  test('fetchHealth, fetchRunSummary, and approveBootstrap call the expected routes', async () => {
    const calls = installFetch((url, init) => {
      if (url === '/api/health') {
        return jsonResponse({
          ok: true,
          version: '1.8',
          parallelEnabled: true,
          activeLanes: 2,
        });
      }
      if (url === '/api/runs/run-42/summary') {
        return jsonResponse({
          runId: 'run-42',
          eventCount: 1,
          totalCostUsd: 0.12,
          totalPromptTokens: 100,
          totalCachedTokens: 50,
          totalUncachedTokens: 50,
          totalCompletionTokens: 10,
          avgCacheHitRatio: 0.5,
          passedGates: 1,
          failedGates: 0,
          costPerPassedGate: 0.12,
          wastedTokens: 0,
          toolFootprint: { read: 1, edit: 2, shell: 0, search: 0 },
          cacheDecayDetected: false,
          totalSpendUsd: 0.12,
        });
      }
      if (url === '/api/bootstrap/approve') {
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual({
          signoffBy: 'human-1',
        });
        return jsonResponse({ ok: true, signoffBy: 'human-1' });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const health = await useBoardStore.getState().fetchHealth();
    expect(health.parallelEnabled).toBe(true);
    expect(useBoardStore.getState().health?.activeLanes).toBe(2);

    await useBoardStore.getState().fetchRunSummary('run-42');
    expect(useBoardStore.getState().activeRunId).toBe('run-42');
    expect(useBoardStore.getState().runSummary?.totalCostUsd).toBe(0.12);

    const approved = await useBoardStore
      .getState()
      .approveBootstrap('human-1');
    expect(approved).toEqual({ ok: true, signoffBy: 'human-1' });
    expect(calls.map((call) => call.url)).toEqual([
      '/api/health',
      '/api/runs/run-42/summary',
      '/api/bootstrap/approve',
    ]);
  });
});

describe('board-store cold boot, resync serialization, and action concurrency', () => {
  beforeEach(() => {
    resetStore();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('cold boot board:hello fetches full snapshot instead of since_seq=0 deltas', async () => {
    const calls = installFetch((url) => {
      expect(url).toBe('/api/board/scopes');
      return jsonResponse({
        scopes: [
          makeScope('scope-a', '=ACT', {
            cluster: 'billing',
            paths_rw: ['src/billing'],
            depends_on: ['scope-x'],
          }),
        ],
        latestSeq: 3,
      });
    });
    expect(useBoardStore.getState().initialized).toBe(false);
    expect(useBoardStore.getState().lastSeq).toBe(0);

    await useBoardStore.getState().handleBoardHello(3);

    const state = useBoardStore.getState();
    expect(calls.length).toBe(1);
    expect(calls[0]?.url).toBe('/api/board/scopes');
    expect(calls.some((call) => call.url.includes('since_seq'))).toBe(false);
    expect(state.initialized).toBe(true);
    expect(state.lastSeq).toBe(3);
    expect(state.connectionStatus).toBe('connected');
    expect(state.scopesById['scope-a']?.cluster).toBe('billing');
    expect(state.scopesById['scope-a']?.paths_rw).toEqual(['src/billing']);
    expect(state.scopesById['scope-a']?.depends_on).toEqual(['scope-x']);
  });

  test('concurrent gap events coalesce into one resync and drain buffered events in order', async () => {
    useBoardStore
      .getState()
      .applyInitialSnapshot(
        [makeScope('scope-a', '=TODO'), makeScope('scope-b', '=TODO')],
        1,
      );
    const resolvers: Array<(response: Response) => void> = [];
    const calls = installFetch((url) => {
      expect(url).toBe('/api/board/scopes?since_seq=1');
      return new Promise<Response>((resolve) => {
        resolvers.push(resolve);
      });
    });
    const event5 = makeEvent(5, 'scope-a', {
      status: '=ACT',
      phase: 'lane-1',
    });
    const event6 = makeEvent(6, 'scope-b', {
      status: '=DONE',
      phase: 'merged',
    });

    const first = useBoardStore.getState().handleBoardEvent(event5);
    const second = useBoardStore.getState().handleBoardEvent(event6);
    expect(calls.length).toBe(1);
    expect(resolvers.length).toBe(1);

    resolvers[0]!(
      jsonResponse({
        latestSeq: 5,
        events: [
          makeEvent(2, 'scope-a', { status: '=ACT', phase: 'lane-1' }),
          makeEvent(3, 'scope-a', { status: '=ACT', phase: 'lane-1' }),
          makeEvent(4, 'scope-a', { status: '=ACT', phase: 'lane-1' }),
          makeEvent(5, 'scope-a', { status: '=ACT', phase: 'lane-1' }),
        ],
      }),
    );
    await Promise.all([first, second]);

    const state = useBoardStore.getState();
    expect(calls.length).toBe(1);
    expect(state.lastSeq).toBe(6);
    expect(state.initialized).toBe(true);
    expect(state.scopesById['scope-a']?.status).toBe('=ACT');
    expect(state.scopesById['scope-a']?.phase).toBe('lane-1');
    expect(state.scopesById['scope-b']?.status).toBe('=DONE');
    expect(state.scopesById['scope-b']?.phase).toBe('merged');
  });

  test('unknown scope_id delta event triggers snapshot hydration instead of a hollow card', async () => {
    useBoardStore
      .getState()
      .applyInitialSnapshot([makeScope('scope-a', '=TODO')], 1);
    const calls = installFetch((url) => {
      expect(url).toBe('/api/board/scopes');
      return jsonResponse({
        scopes: [
          makeScope('scope-a', '=TODO'),
          makeScope('scope-new', '=WAIT', {
            cluster: 'billing',
            paths_rw: ['src/billing'],
          }),
        ],
        latestSeq: 2,
      });
    });

    await useBoardStore
      .getState()
      .handleBoardEvent(makeEvent(2, 'scope-new', { status: '=ACT' }));

    const state = useBoardStore.getState();
    expect(calls.length).toBe(1);
    expect(calls[0]?.url).toBe('/api/board/scopes');
    expect(state.scopesById['scope-new']?.status).toBe('=WAIT');
    expect(state.scopesById['scope-new']?.cluster).toBe('billing');
    expect(state.scopesById['scope-new']?.paths_rw).toEqual(['src/billing']);
    expect(state.lastSeq).toBe(2);
    expect(state.initialized).toBe(true);
  });

  test('applyInitialSnapshot clears selectedScopeId when the selected scope disappears', () => {
    useBoardStore
      .getState()
      .applyInitialSnapshot(
        [makeScope('scope-a', '=TODO'), makeScope('scope-b', '=TODO')],
        1,
      );
    useBoardStore.getState().setSelectedScopeId('scope-a');
    expect(useBoardStore.getState().selectedScopeId).toBe('scope-a');

    useBoardStore
      .getState()
      .applyInitialSnapshot([makeScope('scope-b', '=TODO')], 2);
    expect(useBoardStore.getState().selectedScopeId).toBeNull();
    expect(useBoardStore.getState().lastSeq).toBe(2);

    useBoardStore.getState().setSelectedScopeId('scope-b');
    useBoardStore
      .getState()
      .applyInitialSnapshot([makeScope('scope-b', '=DONE')], 3);
    expect(useBoardStore.getState().selectedScopeId).toBe('scope-b');
    expect(useBoardStore.getState().lastSeq).toBe(3);
  });

  test('concurrent dispatchScopeAction keeps actionPending true until both finish', async () => {
    useBoardStore
      .getState()
      .applyInitialSnapshot(
        [
          makeScope('scope-a', '=BLK', {
            sub_reason: 'deadlock_detected',
          }),
        ],
        7,
      );
    const resolvers: Array<(response: Response) => void> = [];
    installFetch((url) => {
      expect(url).toBe('/api/board/scopes/scope-a/action');
      return new Promise<Response>((resolve) => {
        resolvers.push(resolve);
      });
    });

    const first = useBoardStore
      .getState()
      .dispatchScopeAction('scope-a', 'unblock');
    const second = useBoardStore
      .getState()
      .dispatchScopeAction('scope-a', 'pause');
    expect(useBoardStore.getState().actionPending).toBe(true);
    expect(useBoardStore.getState().pendingActions).toBe(2);
    expect(resolvers.length).toBe(2);

    resolvers[0]!(
      jsonResponse({
        ok: true,
        action: 'unblock',
        scope: makeScope('scope-a', '=TODO'),
        seq: 8,
      }),
    );
    await first;
    expect(useBoardStore.getState().actionPending).toBe(true);
    expect(useBoardStore.getState().pendingActions).toBe(1);
    expect(useBoardStore.getState().scopesById['scope-a']?.status).toBe(
      '=TODO',
    );

    resolvers[1]!(
      jsonResponse({
        ok: true,
        action: 'pause',
        scope: makeScope('scope-a', '=WAIT'),
        seq: 9,
      }),
    );
    await second;
    const state = useBoardStore.getState();
    expect(state.actionPending).toBe(false);
    expect(state.pendingActions).toBe(0);
    expect(state.scopesById['scope-a']?.status).toBe('=WAIT');
  });
});

describe('ws-client reconnect backoff', () => {
  beforeEach(() => {
    resetStore();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('handshake-then-close without board:hello increases reconnect backoff', async () => {
    useBoardStore.setState({ initialized: true, lastSeq: 5 });
    const scheduled: Array<{ handler: () => void; delay: number }> = [];
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((handler: unknown, timeout?: number) => {
      scheduled.push({
        handler: () => {
          if (typeof handler === 'function') handler();
        },
        delay: timeout ?? 0,
      });
      return scheduled.length as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = (() => {}) as unknown as typeof clearTimeout;

    const sockets: BoardSocketLike[] = [];
    const factory = (): BoardSocketLike => {
      const ws: BoardSocketLike = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        close() {
          // test drives lifecycle events directly
        },
      };
      sockets.push(ws);
      return ws;
    };
    const client = createBoardWsClient({
      baseBackoffMs: 20,
      maxBackoffMs: 200,
      webSocketFactory: factory,
    });
    try {
      expect(sockets.length).toBe(1);
      // First socket opens and closes with no board:hello.
      sockets[0]!.onopen?.({});
      sockets[0]!.onclose?.({});
      expect(scheduled.length).toBe(1);
      expect(scheduled[0]!.delay).toBe(20);

      // Run the timer; next socket also opens/closes without hello.
      scheduled[0]!.handler();
      expect(sockets.length).toBe(2);
      sockets[1]!.onopen?.({});
      sockets[1]!.onclose?.({});
      expect(scheduled.length).toBe(2);
      expect(scheduled[1]!.delay).toBe(40);

      // A valid board:hello resets attempt so the next close uses base delay.
      scheduled[1]!.handler();
      expect(sockets.length).toBe(3);
      sockets[2]!.onopen?.({});
      sockets[2]!.onmessage?.({
        data: JSON.stringify({ type: 'board:hello', latestSeq: 5 }),
      });
      for (let index = 0; index < 5; index += 1) {
        await Promise.resolve();
      }
      sockets[2]!.onclose?.({});
      expect(scheduled.length).toBe(3);
      expect(scheduled[2]!.delay).toBe(20);
    } finally {
      client.close();
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });
});

describe('board-store Stage 7A studio actions', () => {
  beforeEach(() => {
    resetStore();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('scope_deleted board event removes scope, clears selection, and advances seq', async () => {
    installFetch(() => jsonResponse({ events: [], latestSeq: 2 }));
    useBoardStore
      .getState()
      .applyInitialSnapshot(
        [makeScope('scope-a', '=TODO'), makeScope('scope-b', '=DONE')],
        1,
      );
    useBoardStore.getState().setSelectedScopeId('scope-a');
    useBoardStore.getState().setHoveredScopeId('scope-a');

    await useBoardStore
      .getState()
      .handleBoardEvent(makeEvent(2, 'scope-a', {}, 'scope_deleted'));

    const state = useBoardStore.getState();
    expect(state.scopesById['scope-a']).toBeUndefined();
    expect(state.scopesById['scope-b']?.status).toBe('=DONE');
    expect(state.selectedScopeId).toBeNull();
    expect(state.hoveredScopeId).toBeNull();
    expect(state.lastSeq).toBe(2);
  });

  test('workspace:changed clears stale board state and reloads workspace, snapshot, run status, and runs', async () => {
    useBoardStore
      .getState()
      .applyInitialSnapshot([makeScope('scope-old', '=ACT')], 9);
    useBoardStore.getState().setSelectedScopeId('scope-old');
    useBoardStore.getState().handleTelemetryEvent({
      id: 1,
      run_id: 'run-old',
      event_type: 'status',
      payload: {},
    });

    const calls = installFetch((url) => {
      if (url === '/api/workspace') {
        return jsonResponse({
          opened: true,
          projectRoot: '/tmp/next-project',
          layoutMode: 'default_v1.8',
          providerIds: ['mock'],
          preflight: { ok: true, issues: [] },
          recentProjects: ['/tmp/next-project'],
        });
      }
      if (url === '/api/board/scopes') {
        return jsonResponse({
          scopes: [makeScope('scope-new', '=TODO')],
          latestSeq: 3,
        });
      }
      if (url === '/api/runs/status') {
        return jsonResponse({
          status: 'idle',
          activeRunId: null,
          startedAt: null,
          lastError: null,
        });
      }
      if (url === '/api/runs') {
        return jsonResponse({
          runs: [
            {
              runId: 'run-new',
              eventCount: 2,
              totalCostUsd: 0.1,
              passedGates: 1,
              failedGates: 0,
              firstAt: '2026-01-01T00:00:00.000Z',
              lastAt: '2026-01-01T00:00:01.000Z',
            },
          ],
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    await useBoardStore.getState().handleWorkspaceChanged();

    const state = useBoardStore.getState();
    expect(state.workspace?.opened).toBe(true);
    expect(state.workspace?.projectRoot).toBe('/tmp/next-project');
    expect(state.scopesById['scope-old']).toBeUndefined();
    expect(state.scopesById['scope-new']?.status).toBe('=TODO');
    expect(state.selectedScopeId).toBeNull();
    expect(state.activityEvents).toEqual([]);
    expect(state.lastSeq).toBe(3);
    expect(state.initialized).toBe(true);
    expect(state.runs.map((run) => run.runId)).toEqual(['run-new']);
    expect(calls.map((call) => call.url)).toEqual(
      expect.arrayContaining([
        '/api/workspace',
        '/api/board/scopes',
        '/api/runs/status',
        '/api/runs',
      ]),
    );
  });

  test('run:status updates live, terminal transition refreshes runs, and telemetry:event appends deduped', async () => {
    const calls = installFetch((url) => {
      if (url === '/api/runs') {
        return jsonResponse({
          runs: [
            {
              runId: 'run-1',
              eventCount: 2,
              totalCostUsd: 0.02,
              passedGates: 1,
              failedGates: 0,
              firstAt: '2026-01-01T00:00:00.000Z',
              lastAt: '2026-01-01T00:00:01.000Z',
            },
          ],
        });
      }
      if (url === '/api/runs/run-1/events') {
        return jsonResponse({
          runId: 'run-1',
          events: [
            {
              id: 7,
              seq: 7,
              run_id: 'run-1',
              scope_id: 'scope-a',
              node_id: 'executor',
              event_type: 'usage',
              payload: { prompt_tokens: 10 },
              prompt_tokens: 10,
              cached_tokens: 5,
              completion_tokens: 2,
              estimated_cost_usd: 0.01,
              created_at: '2026-01-01T00:00:00.000Z',
            },
          ],
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    await useBoardStore.getState().handleRunStatus({
      type: 'run:status',
      status: 'running',
      activeRunId: 'run-1',
      startedAt: '2026-01-01T00:00:00.000Z',
      lastError: null,
    });
    expect(useBoardStore.getState().runStatus.status).toBe('running');
    expect(useBoardStore.getState().runStatus.activeRunId).toBe('run-1');

    const liveEvent = {
      id: 7,
      seq: 7,
      run_id: 'run-1',
      scope_id: 'scope-a',
      node_id: 'executor',
      event_type: 'usage',
      payload: { prompt_tokens: 10 },
      prompt_tokens: 10,
      cached_tokens: 5,
      completion_tokens: 2,
      estimated_cost_usd: 0.01,
      created_at: '2026-01-01T00:00:00.000Z',
    };
    useBoardStore.getState().handleTelemetryEvent(liveEvent);
    useBoardStore.getState().handleTelemetryEvent(liveEvent);
    useBoardStore.getState().handleTelemetryEvent({
      ...liveEvent,
      id: 8,
      seq: 8,
      event_type: 'gate',
      payload: { passed: true },
      estimated_cost_usd: 0.01,
    });
    expect(useBoardStore.getState().activityEvents.map((e) => e.id)).toEqual([
      7, 8,
    ]);
    expect(useBoardStore.getState().activeRunId).toBe('run-1');

    await useBoardStore.getState().handleRunStatus({
      type: 'run:status',
      status: 'completed',
      activeRunId: null,
      startedAt: '2026-01-01T00:00:00.000Z',
      lastResult: { ok: true, status: 'completed' },
      lastError: null,
    });

    const state = useBoardStore.getState();
    expect(state.runStatus.status).toBe('completed');
    expect(state.runs.map((run) => run.runId)).toEqual(['run-1']);
    expect(state.activityEvents.map((event) => event.id)).toEqual([7, 8]);
    expect(calls.map((call) => call.url)).toEqual(
      expect.arrayContaining(['/api/runs', '/api/runs/run-1/events']),
    );
  });

  test('createScope and deleteScope update state and surface server errors', async () => {
    useBoardStore
      .getState()
      .applyInitialSnapshot([makeScope('scope-a', '=TODO')], 1);
    const calls = installFetch((url, init) => {
      if (url === '/api/board/scopes' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as {
          scope_id: string;
          paths_rw: string[];
        };
        expect(body.scope_id).toBe('scope-new');
        expect(body.paths_rw).toEqual(['src/new.ts']);
        return jsonResponse(
          {
            ok: true,
            scope: makeScope('scope-new', '=TODO', {
              paths_rw: ['src/new.ts'],
            }),
            seq: 2,
          },
          201,
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    await useBoardStore.getState().createScope({
      scope_id: 'scope-new',
      paths_rw: ['src/new.ts'],
    });
    expect(useBoardStore.getState().scopesById['scope-new']?.paths_rw).toEqual(
      ['src/new.ts'],
    );
    expect(useBoardStore.getState().pendingActions).toBe(0);
    expect(useBoardStore.getState().lastError).toBeNull();
    expect(calls[0]?.url).toBe('/api/board/scopes');

    installFetch(() =>
      jsonResponse(
        {
          error: 'Active scope cannot be overwritten',
          reason: 'active_scope',
        },
        409,
      ),
    );
    await expect(
      useBoardStore.getState().createScope({
        scope_id: 'scope-active',
        paths_rw: ['src/a.ts'],
      }),
    ).rejects.toThrow(/409/);
    expect(useBoardStore.getState().lastError).toContain('409');
    expect(useBoardStore.getState().lastError).toContain('active_scope');
    expect(useBoardStore.getState().scopesById['scope-active']).toBeUndefined();

    installFetch((url, init) => {
      expect(url).toBe('/api/board/scopes/scope-new');
      expect(init?.method).toBe('DELETE');
      return jsonResponse({ ok: true, scopeId: 'scope-new', seq: 3 });
    });
    useBoardStore.getState().setSelectedScopeId('scope-new');
    await useBoardStore.getState().deleteScope('scope-new');
    expect(useBoardStore.getState().scopesById['scope-new']).toBeUndefined();
    expect(useBoardStore.getState().selectedScopeId).toBeNull();
    expect(useBoardStore.getState().pendingActions).toBe(0);
    expect(useBoardStore.getState().lastError).toBeNull();

    installFetch(() =>
      jsonResponse(
        { error: 'Active scope cannot be deleted', reason: 'active_scope' },
        409,
      ),
    );
    await expect(
      useBoardStore.getState().deleteScope('scope-active'),
    ).rejects.toThrow(/409/);
    expect(useBoardStore.getState().lastError).toContain('active_scope');
    expect(useBoardStore.getState().pendingActions).toBe(0);
  });
});
