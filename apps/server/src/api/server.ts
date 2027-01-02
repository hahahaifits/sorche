/**
 * SOrche API Server (Stage 4C Lane 3, v1.8)
 *
 * Hono application on Bun's native HTTP + WebSocket server:
 *  - binds to 127.0.0.1 by default;
 *  - Zod-validates every POST body and strict id path params;
 *  - REST board snapshot + gap resync (`?since_seq=`);
 *  - `/ws/board` pushes monotonic `board:event` frames with `board:hello`;
 *  - error handler returns JSON only (no stack traces).
 */

import { Hono } from 'hono';
import { createBunWebSocket } from 'hono/bun';
import type { WSContext } from 'hono/ws';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { z } from 'zod';
import { approveBootstrap } from '../bootstrap/bootstrapper';
import {
  applyDiscardQuarantineAndRequeue,
  applyReroutePlanner,
  applyUnblockScope,
  type Runner,
  type RunnerControlResult,
} from '../engine/runner';
import type { BoardEvent, ScopeStore } from '../engine/scope-store';
import { runPreflight } from '../governance/governance-loader';
import { approveExtension } from '../knowledge/queue-dispatcher';
import { resolveContainedPath } from '../shared/safe-path';
import {
  assertSafeRunId,
  type RecordedTelemetryEvent,
  type TelemetryLedger,
} from '../telemetry/event-ledger';

export interface SOrcheRuntimeState {
  projectRoot: string;
  store: ScopeStore;
  ledger: TelemetryLedger;
  runner?: Runner;
  workspaceRoot: string;
  sorcheDir?: string;
  providerIds?: string[];
  layoutMode?: string;
  parallelEnabled?: boolean;
  createRunner?: (overrides: {
    runId?: string;
    modelOverride?: string;
  }) => Runner | Promise<Runner>;
}

export interface WorkspacePreflightSummary {
  ok: boolean;
  issues: Array<{
    severity: string;
    code: string;
    message: string;
    path?: string;
  }>;
}

export interface WorkspaceSummary {
  opened: boolean;
  projectRoot: string | null;
  layoutMode: string | null;
  providerIds: string[];
  preflight: WorkspacePreflightSummary | null;
  recentProjects: string[];
}

export type WorkspaceOpenResult =
  | { ok: true; projectRoot: string; summary: WorkspaceSummary }
  | { ok: false; status: number; error: string };

export type WorkspaceCloseResult =
  | { ok: true; summary: WorkspaceSummary }
  | { ok: false; status: number; error: string };

export interface WorkspaceBridge {
  summary(): WorkspaceSummary | Promise<WorkspaceSummary>;
  open(projectRoot: string): Promise<WorkspaceOpenResult>;
  close(): Promise<WorkspaceCloseResult>;
}

export interface SOrcheApiDeps {
  projectRoot?: string;
  store?: ScopeStore;
  ledger?: TelemetryLedger;
  runner?: Runner;
  workspaceRoot?: string;
  sorcheDir?: string;
  parallelEnabled?: boolean;
  hostname?: string;
  port?: number;
  maxBoardEvents?: number;
  /** Built web UI directory to serve on the same port (optional). */
  staticDir?: string;
  providerIds?: string[];
  /** Dynamic runtime resolver used by the booted desktop/workspace server. */
  getRuntime?: () => SOrcheRuntimeState | null;
  /** Workspace lifecycle bridge used by the desktop idle-boot server. */
  workspace?: WorkspaceBridge;
}

export interface SOrcheApiHandle {
  app: Hono;
  websocket: ReturnType<typeof createBunWebSocket>['websocket'];
  start(port?: number, hostname?: string): Bun.Server<unknown>;
  stop(): void;
}

const ScopeIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RequestIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RunIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isValidScopeId(value: string): boolean {
  return (
    ScopeIdPattern.test(value) &&
    !value.includes('..') &&
    !value.includes('/') &&
    !value.includes('\\')
  );
}

function isValidRunId(value: string): boolean {
  return (
    RunIdPattern.test(value) &&
    !value.includes('..') &&
    value.length <= 200
  );
}

function isValidRequestId(value: string): boolean {
  return (
    RequestIdPattern.test(value) &&
    !value.includes('..') &&
    !value.includes('/') &&
    !value.includes('\\')
  );
}

const ActionSchema = z
  .object({
    action: z.enum(['unblock', 'discard_quarantine', 'reroute_planner', 'pause']),
  })
  .strict();

const BootstrapApproveSchema = z
  .object({
    signoffBy: z.string().trim().min(1).max(200),
  })
  .strict();

function isValidScopePath(value: string): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed !== value) return false;
  if (trimmed.includes('\0')) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return false;
  if (trimmed.split(/[\\/]/).some((segment) => segment === '..')) return false;
  return true;
}

const ScopePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(isValidScopePath, { message: 'Invalid scope path' });

const CreateScopeSchema = z
  .object({
    scope_id: z
      .string()
      .min(1)
      .max(128)
      .refine(isValidScopeId, { message: 'Invalid scope_id' }),
    cluster: z.string().max(200).optional(),
    paths_rw: z.array(ScopePathSchema),
    paths_ro: z.array(ScopePathSchema).optional(),
    depends_on: z
      .array(
        z
          .string()
          .min(1)
          .max(128)
          .refine(isValidScopeId, { message: 'Invalid depends_on scope id' }),
      )
      .optional(),
    exclusive_lock: z.boolean().optional(),
    contract_change: z.boolean().optional(),
  })
  .strict();

const StartRunSchema = z
  .object({
    runId: z
      .string()
      .min(1)
      .max(200)
      .refine(isValidRunId, { message: 'Invalid runId' })
      .optional(),
    modelOverride: z.string().trim().min(1).max(300).optional(),
  })
  .strict();

const WorkspaceOpenSchema = z
  .object({
    projectRoot: z.string().trim().min(1).max(4096),
  })
  .strict();

async function readJsonBody(
  request: { json: () => Promise<unknown> },
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await request.json() };
  } catch {
    return { ok: false };
  }
}

async function readOptionalJsonBody(request: {
  text: () => Promise<string>;
}): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    const text = await request.text();
    if (text.trim() === '') return { ok: true, value: {} };
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function isAllowedCorsOrigin(origin: string): boolean {
  if (
    origin === 'tauri://localhost' ||
    origin === 'http://tauri.localhost' ||
    origin === 'https://tauri.localhost'
  ) {
    return true;
  }
  return /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(origin);
}

function actionErrorMessage(result: RunnerControlResult): {
  status: 404 | 409;
  body: { error: string; reason?: string };
} {
  if (result.reason === 'not_found') {
    return { status: 404, body: { error: 'Scope not found' } };
  }
  if (result.reason === 'invalid_state') {
    return {
      status: 409,
      body: { error: 'Scope is not blocked', reason: 'invalid_state' },
    };
  }
  return {
    status: 409,
    body: { error: 'Action failed', ...(result.reason ? { reason: result.reason } : {}) },
  };
}

/** Unique 4xx/5xx JSON handling; stack traces never leave the server. */
function jsonError(c: { json: (body: unknown, status: number) => Response }, status: number, message: string): Response {
  return c.json({ error: message }, status);
}

const STATIC_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function staticContentType(pathname: string): string {
  return (
    STATIC_CONTENT_TYPES[extname(pathname).toLowerCase()] ??
    'application/octet-stream'
  );
}

export function createSOrcheApp(deps: SOrcheApiDeps): SOrcheApiHandle {
  const app = new Hono();
  const { upgradeWebSocket, websocket } = createBunWebSocket();
  const staticRuntime = (): SOrcheRuntimeState | null => {
    if (!deps.projectRoot || !deps.store || !deps.ledger) return null;
    const root = resolve(deps.projectRoot);
    return {
      projectRoot: root,
      store: deps.store,
      ledger: deps.ledger,
      ...(deps.runner ? { runner: deps.runner } : {}),
      workspaceRoot: resolve(
        deps.workspaceRoot ?? resolve(root, deps.sorcheDir ?? 'workspace'),
      ),
      ...(deps.sorcheDir !== undefined ? { sorcheDir: deps.sorcheDir } : {}),
      ...(deps.providerIds !== undefined
        ? { providerIds: deps.providerIds }
        : {}),
      ...(deps.parallelEnabled !== undefined
        ? { parallelEnabled: deps.parallelEnabled }
        : {}),
    };
  };
  const getRuntime = (): SOrcheRuntimeState | null =>
    deps.getRuntime ? deps.getRuntime() : staticRuntime();
  const getWorkspaceSummary = async (): Promise<WorkspaceSummary> => {
    if (deps.workspace) return await deps.workspace.summary();
    const rt = getRuntime();
    return {
      opened: rt !== null,
      projectRoot: rt?.projectRoot ?? null,
      layoutMode: rt?.layoutMode ?? null,
      providerIds: rt?.providerIds ?? deps.providerIds ?? [],
      preflight: null,
      recentProjects: [],
    };
  };

  let staticRoot: string | undefined;
  if (deps.staticDir) {
    const candidate = resolve(deps.staticDir);
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        staticRoot = candidate;
      }
    } catch {
      staticRoot = undefined;
    }
  }

  const clients = new Set<WSContext>();
  let server: Bun.Server<unknown> | null = null;
  let stopped = false;

  const latestSeq = (): number => {
    const rt = getRuntime();
    if (!rt) return 0;
    return rt.store.getBoardEventsSince(Number.MAX_SAFE_INTEGER).latestSeq;
  };

  const sendToClient = (ws: WSContext, frame: unknown): boolean => {
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      clients.delete(ws);
      return false;
    }
  };

  const broadcastFrame = (frame: unknown): void => {
    if (stopped) return;
    for (const ws of [...clients]) {
      if (!sendToClient(ws, frame)) {
        clients.delete(ws);
      }
    }
  };

  const broadcastBoardEvent = (event: BoardEvent): void => {
    broadcastFrame({ type: 'board:event', event });
  };
  const broadcastTelemetryEvent = (event: RecordedTelemetryEvent): void => {
    broadcastFrame({
      type: 'telemetry:event',
      event: { ...event, id: event.seq },
    });
  };

  let boundStore: ScopeStore | null = null;
  let boundLedger: TelemetryLedger | null = null;
  const bindRuntimeListeners = (): void => {
    const rt = getRuntime();
    if (boundStore && boundStore !== rt?.store) {
      try {
        boundStore.setOnBoardEvent(undefined);
      } catch {
        // ignore unbind errors on closed stores
      }
      boundStore = null;
    }
    if (boundLedger && boundLedger !== rt?.ledger) {
      try {
        boundLedger.setOnTelemetryEvent(undefined);
      } catch {
        // ignore unbind errors on closed ledgers
      }
      boundLedger = null;
    }
    if (rt) {
      if (boundStore !== rt.store) {
        rt.store.setOnBoardEvent(broadcastBoardEvent);
        boundStore = rt.store;
      }
      if (boundLedger !== rt.ledger) {
        rt.ledger.setOnTelemetryEvent(broadcastTelemetryEvent);
        boundLedger = rt.ledger;
      }
    }
  };

  type RunLifecycleStatus =
    | 'idle'
    | 'running'
    | 'paused'
    | 'completed'
    | 'aborted'
    | 'error';
  interface RunStateSnapshot {
    status: RunLifecycleStatus;
    activeRunId: string | null;
    startedAt: string | null;
    lastResult?: unknown;
    lastError?: string | null;
  }
  let workspaceEpoch = 0;
  let runInFlight = false;
  let activeRunner: Runner | null = null;
  let runState: RunStateSnapshot = {
    status: 'idle',
    activeRunId: null,
    startedAt: null,
    lastError: null,
  };
  const snapshotRunState = (): RunStateSnapshot => ({ ...runState });
  const broadcastRunStatus = (): void => {
    broadcastFrame({ type: 'run:status', ...snapshotRunState() });
  };
  const resetRunState = (): void => {
    workspaceEpoch++;
    runInFlight = false;
    activeRunner = null;
    runState = {
      status: 'idle',
      activeRunId: null,
      startedAt: null,
      lastError: null,
    };
  };

  // Tight local-desktop/dev CORS policy: never wildcard or remote origins.
  app.use('*', async (c, next) => {
    const origin = c.req.header('origin');
    const allowed = typeof origin === 'string' && isAllowedCorsOrigin(origin);
    if (allowed) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Vary', 'Origin');
      c.header('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
      c.header('Access-Control-Allow-Headers', 'Content-Type');
      c.header('Access-Control-Max-Age', '600');
    }
    if (c.req.method === 'OPTIONS') {
      if (allowed) return c.body(null, 204);
      return c.body(null, 403);
    }
    await next();
    if (allowed) {
      try {
        c.res.headers.set('Access-Control-Allow-Origin', origin);
        c.res.headers.set('Vary', 'Origin');
        c.res.headers.set(
          'Access-Control-Allow-Methods',
          'GET,POST,DELETE,OPTIONS',
        );
        c.res.headers.set('Access-Control-Allow-Headers', 'Content-Type');
        c.res.headers.set('Access-Control-Max-Age', '600');
      } catch {
        // response headers may be immutable
      }
    }
  });

  bindRuntimeListeners();

  app.onError((_error, c) => {
    return jsonError(c, 500, 'Internal Server Error');
  });

  app.notFound((c) => {
    return jsonError(c, 404, 'Not Found');
  });

  app.get('/api/health', (c) => {
    const rt = getRuntime();
    const activeLanes =
      rt?.runner?.getActiveLaneCount() ??
      rt?.store
        .listScopes()
        .filter((scope) => scope.status === '=ACT').length ??
      0;
    const parallelEnabled =
      deps.parallelEnabled ??
      rt?.runner?.isParallelEnabled() ??
      rt?.parallelEnabled ??
      false;
    return c.json({
      ok: true,
      version: '0.19.0',
      parallelEnabled,
      activeLanes,
    });
  });

  app.get('/api/workspace', async (c) => {
    return c.json(await getWorkspaceSummary());
  });

  app.post('/api/workspace/open', async (c) => {
    if (!deps.workspace) {
      return jsonError(c, 400, 'Workspace switching is not available');
    }
    const raw = await readJsonBody(c.req);
    if (!raw.ok) return jsonError(c, 400, 'Invalid JSON body');
    const parsed = WorkspaceOpenSchema.safeParse(raw.value);
    if (!parsed.success) {
      return c.json(
        {
          error: 'Invalid request body',
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      );
    }
    const result = await deps.workspace.open(parsed.data.projectRoot);
    if (!result.ok) {
      bindRuntimeListeners();
      return jsonError(c, result.status, result.error);
    }
    resetRunState();
    bindRuntimeListeners();
    const rt = getRuntime();
    const latest = rt
      ? rt.store.getBoardEventsSince(Number.MAX_SAFE_INTEGER).latestSeq
      : 0;
    broadcastFrame({
      type: 'workspace:changed',
      projectRoot: result.projectRoot,
      latestSeq: latest,
    });
    return c.json({ ok: true, ...result.summary });
  });

  app.post('/api/workspace/close', async (c) => {
    if (!deps.workspace) {
      return jsonError(c, 400, 'Workspace switching is not available');
    }
    const result = await deps.workspace.close();
    if (!result.ok) {
      bindRuntimeListeners();
      return jsonError(c, result.status, result.error);
    }
    resetRunState();
    bindRuntimeListeners();
    broadcastFrame({
      type: 'workspace:changed',
      projectRoot: null,
      latestSeq: 0,
    });
    return c.json({ ok: true, ...result.summary });
  });

  app.get('/api/governance/preflight', async (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 409, 'No project open');
    const result = await runPreflight(rt.projectRoot);
    return c.json({
      ok: result.ok,
      issues: result.issues.map((issue) => ({
        severity: issue.severity,
        code: issue.code,
        message: issue.message,
        ...(issue.path !== undefined ? { path: issue.path } : {}),
      })),
    });
  });

  app.post('/api/bootstrap/approve', async (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 409, 'No project open');
    const raw = await readJsonBody(c.req);
    if (!raw.ok) return jsonError(c, 400, 'Invalid JSON body');
    const parsed = BootstrapApproveSchema.safeParse(raw.value);
    if (!parsed.success) {
      return c.json(
        {
          error: 'Invalid request body',
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      );
    }
    try {
      await approveBootstrap(
        rt.projectRoot,
        parsed.data.signoffBy,
        rt.sorcheDir ?? deps.sorcheDir,
      );
      return c.json({ ok: true, signoffBy: parsed.data.signoffBy });
    } catch {
      return jsonError(c, 400, 'Bootstrap approval failed');
    }
  });

  app.get('/api/board/scopes', (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 409, 'No project open');
    const rawSince = c.req.query('since_seq');
    if (rawSince !== undefined) {
      if (!/^\d+$/.test(rawSince)) {
        return jsonError(c, 400, 'Invalid since_seq');
      }
      const sinceSeq = Number(rawSince);
      if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) {
        return jsonError(c, 400, 'Invalid since_seq');
      }
      const page = rt.store.getBoardEventsSince(sinceSeq, {
        ...(deps.maxBoardEvents !== undefined
          ? { maxEvents: deps.maxBoardEvents }
          : {}),
      });
      return c.json(page);
    }
    const scopes = rt.store.listScopes();
    return c.json({
      scopes,
      snapshot: { scopes },
      latestSeq: latestSeq(),
    });
  });

  app.post('/api/board/scopes', async (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 409, 'No project open');
    const raw = await readJsonBody(c.req);
    if (!raw.ok) return jsonError(c, 400, 'Invalid JSON body');
    const parsed = CreateScopeSchema.safeParse(raw.value);
    if (!parsed.success) {
      return c.json(
        {
          error: 'Invalid request body',
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      );
    }
    const data = parsed.data;
    const existing = rt.store.getScope(data.scope_id);
    if (existing?.status === '=ACT') {
      return c.json(
        { error: 'Active scope cannot be overwritten', reason: 'active_scope' },
        409,
      );
    }
    const result = rt.store.upsertScope({
      scope_id: data.scope_id,
      cluster: data.cluster ?? '',
      status: '=TODO',
      paths_rw: data.paths_rw,
      ...(data.paths_ro !== undefined ? { paths_ro: data.paths_ro } : {}),
      ...(data.depends_on !== undefined
        ? { depends_on: data.depends_on }
        : {}),
      ...(data.exclusive_lock !== undefined
        ? { exclusive_lock: data.exclusive_lock }
        : {}),
      ...(data.contract_change !== undefined
        ? { contract_change: data.contract_change }
        : {}),
    });
    return c.json(
      { ok: true, scope: result.scope, seq: result.seq },
      201,
    );
  });

  app.delete('/api/board/scopes/:scopeId', (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 409, 'No project open');
    const scopeId = c.req.param('scopeId');
    if (!isValidScopeId(scopeId)) {
      return jsonError(c, 400, 'Invalid scopeId');
    }
    const result = rt.store.deleteScope(scopeId);
    if (!result.ok) {
      if (result.reason === 'not_found') {
        return jsonError(c, 404, 'Scope not found');
      }
      return c.json(
        { error: 'Active scope cannot be deleted', reason: 'active_scope' },
        409,
      );
    }
    return c.json({ ok: true, scopeId, seq: result.seq });
  });

  app.post('/api/board/scopes/:scopeId/action', async (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 409, 'No project open');
    const scopeId = c.req.param('scopeId');
    if (!isValidScopeId(scopeId)) {
      return jsonError(c, 400, 'Invalid scopeId');
    }
    const raw = await readJsonBody(c.req);
    if (!raw.ok) return jsonError(c, 400, 'Invalid JSON body');
    const parsed = ActionSchema.safeParse(raw.value);
    if (!parsed.success) {
      return c.json(
        {
          error: 'Invalid request body',
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      );
    }
    const action = parsed.data.action;
    if (action === 'pause' && !rt.runner) {
      return jsonError(c, 503, 'Runner not attached');
    }
    if (!rt.store.getScope(scopeId)) {
      return jsonError(c, 404, 'Scope not found');
    }
    let result: RunnerControlResult;
    if (action === 'pause') {
      rt.runner?.pauseRun();
      const scope = rt.store.getScope(scopeId);
      if (!scope) return jsonError(c, 404, 'Scope not found');
      return c.json({
        ok: true,
        action,
        scope,
        seq: latestSeq(),
      });
    }
    if (action === 'unblock') {
      result = rt.runner
        ? await rt.runner.unblockScope(scopeId)
        : applyUnblockScope(rt.store, scopeId);
    } else if (action === 'discard_quarantine') {
      if (rt.runner) {
        result = await rt.runner.discardQuarantineAndRequeue(scopeId);
      } else {
        let runsRoot: string;
        try {
          const sorcheBase = resolveContainedPath(
            rt.projectRoot,
            rt.sorcheDir ?? deps.sorcheDir ?? 'workspace',
          );
          runsRoot = resolve(sorcheBase, 'runs');
        } catch {
          return jsonError(c, 400, 'Invalid runsRoot');
        }
        result = applyDiscardQuarantineAndRequeue(rt.store, scopeId, runsRoot);
      }
    } else {
      result = rt.runner
        ? await rt.runner.reroutePlanner(scopeId)
        : applyReroutePlanner(rt.store, scopeId);
    }
    if (!result.ok || !result.scope) {
      const mapped = actionErrorMessage(result);
      return c.json(mapped.body, mapped.status);
    }
    return c.json({
      ok: true,
      action,
      scope: result.scope,
      seq: result.seq ?? latestSeq(),
      ...(result.removedPaths !== undefined
        ? { removedPaths: result.removedPaths }
        : {}),
    });
  });

  app.get('/api/runs', (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 409, 'No project open');
    let limit = 30;
    const rawLimit = c.req.query('limit');
    if (rawLimit !== undefined) {
      if (!/^\d+$/.test(rawLimit)) {
        return jsonError(c, 400, 'Invalid limit');
      }
      const parsed = Number(rawLimit);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) {
        return jsonError(c, 400, 'Invalid limit');
      }
      limit = parsed;
    }
    return c.json({ runs: rt.ledger.listRuns(limit) });
  });

  app.get('/api/runs/status', (c) => {
    return c.json(snapshotRunState());
  });

  app.post('/api/runs/start', async (c) => {
    const raw = await readOptionalJsonBody(c.req);
    if (!raw.ok) return jsonError(c, 400, 'Invalid JSON body');
    const parsed = StartRunSchema.safeParse(raw.value);
    if (!parsed.success) {
      return c.json(
        {
          error: 'Invalid request body',
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      );
    }
    const rt = getRuntime();
    if (!rt) return jsonError(c, 400, 'No project open');
    const providerIds = rt.providerIds ?? deps.providerIds;
    if (providerIds !== undefined && providerIds.length === 0) {
      return jsonError(c, 400, 'No providers configured');
    }
    const baseRunner = activeRunner ?? rt.runner;
    if (!baseRunner && !rt.createRunner) {
      return jsonError(c, 400, 'No providers configured');
    }
    if (
      runInFlight ||
      runState.status === 'running' ||
      runState.status === 'paused'
    ) {
      return jsonError(c, 409, 'Run already in progress');
    }
    runInFlight = true;
    let targetRunner: Runner | null = baseRunner ?? null;
    const needsNewRunner =
      parsed.data.runId !== undefined ||
      parsed.data.modelOverride !== undefined ||
      runState.status !== 'idle';
    if (rt.createRunner && (needsNewRunner || !targetRunner)) {
      try {
        targetRunner = await rt.createRunner({
          ...(parsed.data.runId !== undefined
            ? { runId: parsed.data.runId }
            : {}),
          ...(parsed.data.modelOverride !== undefined
            ? { modelOverride: parsed.data.modelOverride }
            : {}),
        });
      } catch (error) {
        runInFlight = false;
        const message =
          error instanceof Error && error.message
            ? error.message.slice(0, 500)
            : 'Failed to create runner';
        return jsonError(c, 400, message);
      }
    }
    if (!targetRunner) {
      runInFlight = false;
      return jsonError(c, 400, 'No providers configured');
    }
    if (parsed.data.runId !== undefined) {
      try {
        assertSafeRunId(parsed.data.runId);
      } catch {
        runInFlight = false;
        return jsonError(c, 400, 'Invalid runId');
      }
      if (
        !rt.createRunner &&
        targetRunner.runId !== parsed.data.runId
      ) {
        try {
          (targetRunner as unknown as { runId: string }).runId =
            parsed.data.runId;
        } catch {
          // keep the runner's original id if it is not writable
        }
      }
    }
    const runId =
      parsed.data.runId ??
      targetRunner.runId ??
      `run-${Date.now().toString(36)}`;
    const startEpoch = workspaceEpoch;
    activeRunner = targetRunner;
    runState = {
      status: 'running',
      activeRunId: runId,
      startedAt: new Date().toISOString(),
      lastError: null,
    };
    broadcastRunStatus();
    const runnerForRun = targetRunner;
    void (async () => {
      try {
        const result = await runnerForRun.run();
        if (startEpoch !== workspaceEpoch) return;
        runInFlight = false;
        activeRunner = null;
        let mapped: RunLifecycleStatus;
        if (result.status === 'aborted') mapped = 'aborted';
        else if (result.status === 'paused') mapped = 'paused';
        else if (result.status === 'completed' || result.status === 'blocked') {
          mapped = 'completed';
        } else {
          mapped = 'error';
        }
        runState = {
          status: mapped,
          activeRunId: mapped === 'paused' ? runId : null,
          startedAt: runState.startedAt,
          lastResult: result,
          lastError:
            mapped === 'error'
              ? result.reason ?? result.status
              : null,
        };
        broadcastRunStatus();
      } catch (error) {
        if (startEpoch !== workspaceEpoch) return;
        runInFlight = false;
        activeRunner = null;
        const message =
          error instanceof Error ? error.message : String(error);
        runState = {
          status: 'error',
          activeRunId: null,
          startedAt: runState.startedAt,
          lastError: message.slice(0, 500),
        };
        broadcastRunStatus();
      }
    })();
    return c.json({ ok: true, runId, status: 'running' }, 202);
  });

  app.post('/api/runs/pause', (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 400, 'No project open');
    const runner = activeRunner ?? rt.runner;
    if (!runner) return jsonError(c, 400, 'Runner not attached');
    runner.pauseRun();
    if (runState.status === 'running' || runState.status === 'paused') {
      runState = { ...runState, status: 'paused' };
    }
    broadcastRunStatus();
    return c.json({
      ok: true,
      status: runState.status,
      ...(runState.activeRunId ? { runId: runState.activeRunId } : {}),
    });
  });

  app.post('/api/runs/resume', (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 400, 'No project open');
    const runner = activeRunner ?? rt.runner;
    if (!runner) return jsonError(c, 400, 'Runner not attached');
    runner.resumeRun();
    if (runState.status === 'paused' || runState.status === 'running') {
      runState = { ...runState, status: 'running' };
    }
    broadcastRunStatus();
    return c.json({
      ok: true,
      status: runState.status,
      ...(runState.activeRunId ? { runId: runState.activeRunId } : {}),
    });
  });

  app.post('/api/runs/abort', async (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 400, 'No project open');
    const runner = activeRunner ?? rt.runner;
    if (!runner) return jsonError(c, 400, 'Runner not attached');
    const runId = runState.activeRunId ?? runner.runId ?? null;
    try {
      await runner.abortRun();
    } catch {
      // Abort is best-effort; state still reflects the operator request.
    }
    runState = {
      ...runState,
      status: 'aborted',
      activeRunId: null,
      lastError: null,
    };
    broadcastRunStatus();
    return c.json({
      ok: true,
      status: 'aborted',
      ...(runId ? { runId } : {}),
    });
  });

  app.get('/api/runs/:runId/events', (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 409, 'No project open');
    const runId = c.req.param('runId');
    if (!isValidRunId(runId)) {
      return jsonError(c, 400, 'Invalid runId');
    }
    try {
      assertSafeRunId(runId);
    } catch {
      return jsonError(c, 400, 'Invalid runId');
    }
    const rawSince = c.req.query('since_id');
    let sinceId: number | undefined;
    if (rawSince !== undefined) {
      if (!/^\d+$/.test(rawSince)) {
        return jsonError(c, 400, 'Invalid since_id');
      }
      const parsed = Number(rawSince);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return jsonError(c, 400, 'Invalid since_id');
      }
      sinceId = parsed;
    }
    const rawLimit = c.req.query('limit');
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      if (!/^\d+$/.test(rawLimit)) {
        return jsonError(c, 400, 'Invalid limit');
      }
      const parsed = Number(rawLimit);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 500) {
        return jsonError(c, 400, 'Invalid limit');
      }
      limit = parsed;
    }
    const scopeId = c.req.query('scope_id');
    if (scopeId !== undefined && !isValidScopeId(scopeId)) {
      return jsonError(c, 400, 'Invalid scope_id');
    }
    const events = rt.ledger.listEvents(runId, {
      ...(sinceId !== undefined ? { sinceId } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(scopeId !== undefined ? { scopeId } : {}),
    });
    return c.json({ runId, events });
  });

  app.get('/api/runs/:runId/summary', (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 409, 'No project open');
    const runId = c.req.param('runId');
    if (!isValidRunId(runId)) {
      return jsonError(c, 400, 'Invalid runId');
    }
    try {
      assertSafeRunId(runId);
      const summary = rt.ledger.summarizeRun(runId);
      const totalSpendUsd = rt.ledger.getTotalSpendUsd(runId);
      return c.json({
        ...summary,
        totalSpendUsd,
        summary,
      });
    } catch {
      return jsonError(c, 400, 'Invalid runId');
    }
  });

  app.post('/api/knowledge/extensions/:requestId/approve', async (c) => {
    const rt = getRuntime();
    if (!rt) return jsonError(c, 409, 'No project open');
    const requestId = c.req.param('requestId');
    if (!isValidRequestId(requestId)) {
      return jsonError(c, 400, 'Invalid requestId');
    }
    try {
      await approveExtension(rt.workspaceRoot, requestId);
      return c.json({ ok: true, requestId });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/not found/i.test(message)) {
        return jsonError(c, 404, 'Extension request not found');
      }
      return jsonError(c, 400, 'Extension approval failed');
    }
  });

  app.get(
    '/ws/board',
    upgradeWebSocket(() => ({
      onOpen(_event, ws) {
        clients.add(ws);
        sendToClient(ws, {
          type: 'board:hello',
          latestSeq: latestSeq(),
        });
      },
      onMessage() {
        // Board stream is server-push only.
      },
      onClose(_event, ws) {
        clients.delete(ws);
      },
      onError(_event, ws) {
        clients.delete(ws);
      },
    })),
  );

  const serveStaticResponse = (
    c: { req: { method: string } },
    filePath: string,
    requestPath: string,
    isIndex: boolean,
  ): Response | null => {
    try {
      const stat = statSync(filePath);
      if (!stat.isFile()) return null;
      const data = readFileSync(filePath);
      const isHead = c.req.method === 'HEAD';
      const cacheControl = isIndex
        ? 'no-cache'
        : requestPath.startsWith('/assets/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache';
      return new Response(isHead ? null : new Uint8Array(data), {
        status: 200,
        headers: {
          'content-type': staticContentType(
            isIndex ? 'index.html' : requestPath,
          ),
          'content-length': String(data.byteLength),
          'cache-control': cacheControl,
        },
      });
    } catch {
      return null;
    }
  };

  const serveStaticIndex = (
    c: { req: { method: string } },
  ): Response | null => {
    if (!staticRoot) return null;
    try {
      const indexPath = resolveContainedPath(staticRoot, 'index.html', {
        mustExist: true,
      });
      return serveStaticResponse(c, indexPath, '/index.html', true);
    } catch {
      return null;
    }
  };

  app.on(['GET', 'HEAD'], '*', (c) => {
    const rawPath = new URL(c.req.url).pathname;
    if (
      rawPath === '/api' ||
      rawPath.startsWith('/api/') ||
      rawPath === '/ws' ||
      rawPath.startsWith('/ws/')
    ) {
      return jsonError(c, 404, 'Not Found');
    }
    if (!staticRoot) return jsonError(c, 404, 'Not Found');

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      return jsonError(c, 400, 'Bad Request');
    }
    if (
      decodedPath.includes('\0') ||
      decodedPath.includes('\\') ||
      decodedPath.split('/').some((segment) => segment === '..')
    ) {
      return jsonError(c, 400, 'Bad Request');
    }

    const relativePath = decodedPath.replace(/^\/+/, '');
    if (relativePath === '') {
      return serveStaticIndex(c) ?? jsonError(c, 404, 'Not Found');
    }

    let candidatePath: string;
    try {
      candidatePath = resolveContainedPath(staticRoot, relativePath);
    } catch {
      return jsonError(c, 400, 'Bad Request');
    }

    if (existsSync(candidatePath)) {
      try {
        if (statSync(candidatePath).isFile()) {
          const response = serveStaticResponse(
            c,
            candidatePath,
            `/${relativePath}`,
            false,
          );
          if (response) return response;
        }
      } catch {
        // fall through to SPA fallback / 404
      }
    }

    const lastSegment = relativePath.split('/').pop() ?? '';
    if (!lastSegment.includes('.') || decodedPath.endsWith('/')) {
      const indexResponse = serveStaticIndex(c);
      if (indexResponse) return indexResponse;
    }
    return jsonError(c, 404, 'Not Found');
  });

  const start = (
    port: number = deps.port ?? 0,
    hostname: string = deps.hostname ?? '127.0.0.1',
  ): Bun.Server<unknown> => {
    if (server) return server;
    stopped = false;
    const created = Bun.serve({
      hostname,
      port,
      fetch: app.fetch,
      websocket,
    });
    server = created as unknown as Bun.Server<unknown>;
    return server;
  };

  const stop = (): void => {
    stopped = true;
    for (const ws of [...clients]) {
      try {
        ws.close(1001, 'server stopping');
      } catch {
        // ignore
      }
    }
    clients.clear();
    if (server) {
      try {
        server.stop(true);
      } catch {
        // ignore
      }
      server = null;
    }
    if (boundStore) {
      try {
        boundStore.setOnBoardEvent(undefined);
      } catch {
        // ignore
      }
      boundStore = null;
    }
    if (boundLedger) {
      try {
        boundLedger.setOnTelemetryEvent(undefined);
      } catch {
        // ignore
      }
      boundLedger = null;
    }
  };

  return { app, websocket, start, stop };
}
