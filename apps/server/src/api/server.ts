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
  type TelemetryLedger,
} from '../telemetry/event-ledger';

export interface SOrcheApiDeps {
  projectRoot: string;
  store: ScopeStore;
  ledger: TelemetryLedger;
  runner?: Runner;
  workspaceRoot?: string;
  sorcheDir?: string;
  parallelEnabled?: boolean;
  hostname?: string;
  port?: number;
  maxBoardEvents?: number;
  /** Built web UI directory to serve on the same port (optional). */
  staticDir?: string;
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

async function readJsonBody(
  request: { json: () => Promise<unknown> },
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await request.json() };
  } catch {
    return { ok: false };
  }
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
  const store = deps.store;
  const ledger = deps.ledger;
  const projectRoot = resolve(deps.projectRoot);
  const workspaceRoot = resolve(
    deps.workspaceRoot ??
      resolve(projectRoot, deps.sorcheDir ?? 'workspace'),
  );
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

  const latestSeq = (): number =>
    store.getBoardEventsSince(Number.MAX_SAFE_INTEGER).latestSeq;

  const sendToClient = (ws: WSContext, frame: unknown): boolean => {
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      clients.delete(ws);
      return false;
    }
  };

  const broadcastBoardEvent = (event: BoardEvent): void => {
    if (stopped) return;
    for (const ws of [...clients]) {
      if (!sendToClient(ws, { type: 'board:event', event })) {
        clients.delete(ws);
      }
    }
  };
  store.setOnBoardEvent(broadcastBoardEvent);

  app.onError((_error, c) => {
    return jsonError(c, 500, 'Internal Server Error');
  });

  app.notFound((c) => {
    return jsonError(c, 404, 'Not Found');
  });

  app.get('/api/health', (c) => {
    const activeLanes =
      deps.runner?.getActiveLaneCount() ??
      store.listScopes().filter((scope) => scope.status === '=ACT').length;
    const parallelEnabled =
      deps.parallelEnabled ??
      deps.runner?.isParallelEnabled() ??
      false;
    return c.json({
      ok: true,
      version: '0.18.0',
      parallelEnabled,
      activeLanes,
    });
  });

  app.get('/api/governance/preflight', async (c) => {
    const result = await runPreflight(projectRoot);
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
      await approveBootstrap(projectRoot, parsed.data.signoffBy, deps.sorcheDir);
      return c.json({ ok: true, signoffBy: parsed.data.signoffBy });
    } catch {
      return jsonError(c, 400, 'Bootstrap approval failed');
    }
  });

  app.get('/api/board/scopes', (c) => {
    const rawSince = c.req.query('since_seq');
    if (rawSince !== undefined) {
      if (!/^\d+$/.test(rawSince)) {
        return jsonError(c, 400, 'Invalid since_seq');
      }
      const sinceSeq = Number(rawSince);
      if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) {
        return jsonError(c, 400, 'Invalid since_seq');
      }
      const page = store.getBoardEventsSince(sinceSeq, {
        ...(deps.maxBoardEvents !== undefined
          ? { maxEvents: deps.maxBoardEvents }
          : {}),
      });
      return c.json(page);
    }
    const scopes = store.listScopes();
    return c.json({
      scopes,
      snapshot: { scopes },
      latestSeq: latestSeq(),
    });
  });

  app.post('/api/board/scopes/:scopeId/action', async (c) => {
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
    if (action === 'pause' && !deps.runner) {
      return jsonError(c, 503, 'Runner not attached');
    }
    if (!store.getScope(scopeId)) {
      return jsonError(c, 404, 'Scope not found');
    }
    let result: RunnerControlResult;
    if (action === 'pause') {
      deps.runner?.pauseRun();
      const scope = store.getScope(scopeId);
      if (!scope) return jsonError(c, 404, 'Scope not found');
      return c.json({
        ok: true,
        action,
        scope,
        seq: latestSeq(),
      });
    }
    if (action === 'unblock') {
      result = deps.runner
        ? await deps.runner.unblockScope(scopeId)
        : applyUnblockScope(store, scopeId);
    } else if (action === 'discard_quarantine') {
      if (deps.runner) {
        result = await deps.runner.discardQuarantineAndRequeue(scopeId);
      } else {
        let runsRoot: string;
        try {
          const sorcheBase = resolveContainedPath(
            projectRoot,
            deps.sorcheDir ?? 'workspace',
          );
          runsRoot = resolve(sorcheBase, 'runs');
        } catch {
          return jsonError(c, 400, 'Invalid runsRoot');
        }
        result = applyDiscardQuarantineAndRequeue(store, scopeId, runsRoot);
      }
    } else {
      result = deps.runner
        ? await deps.runner.reroutePlanner(scopeId)
        : applyReroutePlanner(store, scopeId);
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

  app.get('/api/runs/:runId/summary', (c) => {
    const runId = c.req.param('runId');
    if (!isValidRunId(runId)) {
      return jsonError(c, 400, 'Invalid runId');
    }
    try {
      assertSafeRunId(runId);
      const summary = ledger.summarizeRun(runId);
      const totalSpendUsd = ledger.getTotalSpendUsd(runId);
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
    const requestId = c.req.param('requestId');
    if (!isValidRequestId(requestId)) {
      return jsonError(c, 400, 'Invalid requestId');
    }
    try {
      await approveExtension(workspaceRoot, requestId);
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
    if (typeof store.setOnBoardEvent === 'function') {
      store.setOnBoardEvent(undefined);
    }
  };

  return { app, websocket, start, stop };
}
