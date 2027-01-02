import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createOpenCodeAdapter } from '../apps/server/src/adapters/opencode-adapter';
import { SharedRateLimiter } from '../apps/server/src/adapters/rate-limiter';
import {
  createMockWorkerAdapter,
  type WorkerEvent,
} from '../apps/server/src/adapters/worker-adapter';
import { createSOrcheApp } from '../apps/server/src/api/server';
import { GateSemaphore } from '../apps/server/src/engine/scope-scheduler';
import { ScopeStore } from '../apps/server/src/engine/scope-store';
import {
  applyUnblockScope,
  createRunner,
  discardQuarantinePatch,
  type RunnerFlowConfig,
} from '../apps/server/src/engine/runner';
import { enqueueMerge } from '../apps/server/src/engine/merge-queue';
import { TelemetryLedger } from '../apps/server/src/telemetry/event-ledger';

function gitSync(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      ),
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed: ${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

function initTempRepo(baseDir: string): string {
  const repo = join(baseDir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# temp repo\n', 'utf8');
  gitSync(repo, ['init', '-b', 'main']);
  gitSync(repo, ['config', 'user.name', 'SOrche Test']);
  gitSync(repo, ['config', 'user.email', 'sorche-test@example.com']);
  gitSync(repo, ['add', '.']);
  gitSync(repo, ['commit', '-m', 'initial commit']);
  return repo;
}

interface RunnerEnv {
  baseDir: string;
  projectRoot: string;
  runsRoot: string;
  store: ScopeStore;
  ledger: TelemetryLedger;
  cleanup: () => void;
}

function createRunnerEnv(): RunnerEnv {
  const baseDir = mkdtempSync('/tmp/sorche-runtime-');
  const projectRoot = initTempRepo(baseDir);
  const runsRoot = join(baseDir, 'runs');
  const store = new ScopeStore({
    dbPath: join(baseDir, 'board.db'),
    repoRoot: projectRoot,
    runsRoot,
    autoReclaimCleanLease: false,
  });
  const ledger = TelemetryLedger.open(
    join(baseDir, 'telemetry.db'),
    join(baseDir, 'telemetry-runs'),
  );
  return {
    baseDir,
    projectRoot,
    runsRoot,
    store,
    ledger,
    cleanup: () => {
      try {
        store.close();
      } catch {
        // ignore
      }
      try {
        ledger.close();
      } catch {
        // ignore
      }
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

function makeFlow(
  overrides: Partial<RunnerFlowConfig> = {},
  parallelOverrides: Record<string, unknown> = {},
): RunnerFlowConfig {
  return {
    version: '1.8',
    router: { mode: 'full_loop', default_escalation_threshold: 2 },
    edges: [],
    nodes: [
      { id: 'node-1', role: 'executor', pinned_model: 'mock/model', max_retries: 0 },
      { id: 'node-2', role: 'executor', pinned_model: 'mock/model', max_retries: 0 },
    ],
    parallel: {
      enabled: true,
      max_parallel_lanes: 2,
      max_concurrent_gates: 1,
      integration_branch: 'integration/run',
      integration_worktree: 'workspace/worktrees/_integration',
      lease_heartbeat_ms: 50,
      lease_stale_timeout_ms: 5000,
      auto_reclaim_clean_lease: false,
      max_rebase_attempts: 2,
      detect_semantic_stale_base: true,
      global_serialized_paths: [],
      budget_per_lane_usd: 10,
      budget_total_run_usd: 10,
      ...parallelOverrides,
    },
    ...overrides,
  } as RunnerFlowConfig;
}

function parseGateMarker(markerPath: string): {
  maxConcurrent: number;
  ports: string[];
  tmpdirs: string[];
} {
  const lines = readFileSync(markerPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  let active = 0;
  let maxConcurrent = 0;
  const ports: string[] = [];
  const tmpdirs: string[] = [];
  for (const line of lines) {
    if (line.startsWith('start ')) {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      const [, port = '', tmpdir = ''] = line.split(' ');
      ports.push(port);
      tmpdirs.push(tmpdir);
    } else if (line === 'end') {
      active -= 1;
    }
  }
  return { maxConcurrent, ports, tmpdirs };
}

function createWsClient(url: string): {
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  opened: Promise<void>;
  waitFor: (
    predicate: (message: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
} {
  const ws = new WebSocket(url);
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    predicate: (message: Record<string, unknown>) => boolean;
    resolve: (message: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  ws.onmessage = (event) => {
    const raw =
      typeof event.data === 'string'
        ? event.data
        : Buffer.from(event.data as ArrayBuffer).toString('utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    messages.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const waiter = waiters[i]!;
      if (waiter.predicate(parsed)) {
        clearTimeout(waiter.timer);
        waiters.splice(i, 1);
        waiter.resolve(parsed);
      }
    }
  };
  const opened = new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('WebSocket connection failed'));
  });
  const waitFor = (
    predicate: (message: Record<string, unknown>) => boolean,
    timeoutMs = 2000,
  ): Promise<Record<string, unknown>> => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs),
      };
      waiters.push(waiter);
    });
  };
  const close = (): Promise<void> =>
    new Promise((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      const timer = setTimeout(() => resolve(), 500);
      ws.addEventListener(
        'close',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      try {
        ws.close();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  return { ws, messages, opened, waitFor, close };
}

interface ApiEnv {
  baseDir: string;
  projectRoot: string;
  workspaceRoot: string;
  store: ScopeStore;
  ledger: TelemetryLedger;
  port: number;
  baseUrl: string;
  cleanup: () => void;
}

interface RunApiEnv extends ApiEnv {
  runner: ReturnType<typeof createRunner>;
  adapter: ReturnType<typeof createMockWorkerAdapter>;
  handle: ReturnType<typeof createSOrcheApp>;
}

function createApiEnv(): ApiEnv {
  const baseDir = mkdtempSync('/tmp/sorche-runtime-');
  const projectRoot = join(baseDir, 'repo');
  const workspaceRoot = join(projectRoot, 'workspace');
  mkdirSync(join(workspaceRoot, 'knowledge', 'registries'), {
    recursive: true,
  });
  mkdirSync(join(projectRoot, '.sorche'), { recursive: true });
  const store = new ScopeStore({
    dbPath: join(baseDir, 'board.db'),
    repoRoot: projectRoot,
    runsRoot: join(baseDir, 'runs'),
    autoReclaimCleanLease: false,
  });
  const ledger = TelemetryLedger.open(
    join(baseDir, 'telemetry.db'),
    join(baseDir, 'telemetry-runs'),
  );
  const handle = createSOrcheApp({
    projectRoot,
    store,
    ledger,
    workspaceRoot,
    parallelEnabled: true,
  });
  const server = handle.start(0);
  const port = (server as unknown as { port: number }).port;
  return {
    baseDir,
    projectRoot,
    workspaceRoot,
    store,
    ledger,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    cleanup: () => {
      handle.stop();
      try {
        store.close();
      } catch {
        // ignore
      }
      try {
        ledger.close();
      } catch {
        // ignore
      }
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

function createRunApiEnv(runId = 'run-live-api'): RunApiEnv {
  const baseDir = mkdtempSync('/tmp/sorche-runtime-run-');
  const projectRoot = initTempRepo(baseDir);
  const workspaceRoot = join(projectRoot, 'workspace');
  const runsRoot = join(baseDir, 'runs');
  const store = new ScopeStore({
    dbPath: join(baseDir, 'board.db'),
    repoRoot: projectRoot,
    runsRoot,
    autoReclaimCleanLease: false,
  });
  const ledger = TelemetryLedger.open(
    join(baseDir, 'telemetry.db'),
    join(baseDir, 'telemetry-runs'),
  );
  const adapter = createMockWorkerAdapter({
    name: 'mock',
    delayMs: 800,
  });
  const flow = makeFlow(
    {
      nodes: [
        {
          id: 'node-1',
          role: 'executor',
          pinned_model: 'mock/model',
          max_retries: 0,
          gate_cmd: 'true',
        },
      ],
    },
    { max_parallel_lanes: 1 },
  );
  const runner = createRunner({
    flow,
    projectRoot,
    store,
    ledger,
    adapters: { mock: adapter },
    resolveAdapter: () => 'mock',
    gateCmd: 'true',
    createLaneWorktree: false,
    runsRoot,
    runId,
  });
  store.upsertScope({
    scope_id: 'scope-run-1',
    cluster: 'node-1',
    status: '=TODO',
    paths_rw: ['src/a.ts'],
  });
  const handle = createSOrcheApp({
    projectRoot,
    store,
    ledger,
    runner,
    workspaceRoot,
    providerIds: ['mock'],
    parallelEnabled: true,
  });
  const server = handle.start(0);
  const port = (server as unknown as { port: number }).port;
  return {
    baseDir,
    projectRoot,
    workspaceRoot,
    store,
    ledger,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    runner,
    adapter,
    handle,
    cleanup: () => {
      handle.stop();
      try {
        store.close();
      } catch {
        // ignore
      }
      try {
        ledger.close();
      } catch {
        // ignore
      }
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${label}`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

describe('OpenCode HTTP/SSE adapter', () => {
  test('offline fetcher: model pass-through, SSE events, ping and abort', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const sseBody = [
      'data: {"type":"message.part.updated","properties":{"part":{"type":"reasoning","text":"plan first"}}}',
      'data: {"type":"message.part.updated","properties":{"part":{"type":"tool","tool":"read","state":{"status":"completed","input":{"filePath":"src/a.ts"},"output":"contents"}}}}',
      'data: {"type":"tool","tool":"bash","state":{"status":"completed","input":{"command":"bun test"},"metadata":{"exit":0},"output":"ok"}}',
      'data: {"type":"message.part.updated","properties":{"part":{"type":"tool","tool":"grep","state":{"input":{"pattern":"needle"}}}}}',
      'data: {"type":"message.part.updated","properties":{"part":{"type":"tool","tool":"edit","state":{"input":{"filePath":"src/a.ts"}}}}}',
      'data: {"type":"message.updated","properties":{"info":{"tokens":{"input":1000,"output":200,"reasoning":50,"cache":{"read":400}},"cost":0.002}}}',
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    const fetcher = async (
      url: string,
      init?: RequestInit,
    ): Promise<Response> => {
      calls.push({ url, init });
      const parsed = new URL(url);
      if (parsed.pathname === '/session' && init?.method === 'POST') {
        return Response.json({ id: 'sess-1' });
      }
      if (
        parsed.pathname === '/session/sess-1/message' &&
        init?.method === 'POST'
      ) {
        return new Response(sseBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (
        parsed.pathname === '/session/sess-1/abort' &&
        init?.method === 'POST'
      ) {
        return Response.json({ ok: true });
      }
      if (parsed.pathname === '/global/health') {
        return Response.json({ healthy: true });
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = createOpenCodeAdapter({
      baseUrl: 'http://opencode.test',
      fetcher,
      env: { OPENCODE_SERVER_TOKEN: 'super-secret-token' },
      maxRetries: 0,
    });

    expect(await adapter.ping()).toBe(true);
    await adapter.startSession({ title: 'runtime-test' });
    const sessionCall = calls.find((call) => call.url.endsWith('/session'));
    expect(
      (sessionCall?.init?.headers as Record<string, string> | undefined)
        ?.Authorization,
    ).toBe('Bearer super-secret-token');

    const turn1 = await adapter.runTurn({
      model: 'nvidia/nemotron-3-ultra',
      prompt: 'implement lane 3',
      agent: 'build',
      directory: '/tmp/demo-project',
    });
    expect(turn1.ok).toBe(true);
    expect(turn1.status).toBe('completed');
    const eventTypes = new Set(turn1.events.map((event) => event.type));
    for (const expected of [
      'thought',
      'read',
      'edit',
      'shell',
      'search',
      'usage',
      'status',
    ]) {
      expect(eventTypes.has(expected)).toBe(true);
    }
    const usage = turn1.events.find((event) => event.type === 'usage');
    expect(usage?.payload?.prompt_tokens).toBe(1000);
    expect(usage?.payload?.cached_tokens).toBe(400);
    expect(usage?.payload?.completion_tokens).toBe(200);
    expect(usage?.payload?.reasoning_tokens).toBe(50);
    expect(usage?.payload?.estimated_cost_usd).toBe(0.002);

    const messageCalls = calls.filter((call) =>
      call.url.endsWith('/session/sess-1/message'),
    );
    expect(messageCalls.length).toBe(1);
    const firstBody = JSON.parse(String(messageCalls[0]!.init?.body)) as {
      model: { providerID: string; modelID: string };
      agent?: string;
    };
    expect(firstBody.model).toEqual({
      providerID: 'nvidia',
      modelID: 'nemotron-3-ultra',
    });
    expect(firstBody.agent).toBe('build');
    const firstHeaders = messageCalls[0]!.init?.headers as Record<
      string,
      string
    >;
    expect(firstHeaders['x-opencode-directory']).toBe('/tmp/demo-project');
    expect(firstHeaders['x-opencode-agent']).toBe('build');

    const turn2 = await adapter.runTurn({
      model: 'openrouter_b/deepseek/v4.1-flash',
      prompt: 'second turn',
    });
    expect(turn2.ok).toBe(true);
    const allMessageCalls = calls.filter((call) =>
      call.url.endsWith('/session/sess-1/message'),
    );
    expect(allMessageCalls.length).toBe(2);
    const secondBody = JSON.parse(
      String(allMessageCalls[1]!.init?.body),
    ) as { model: { providerID: string; modelID: string } };
    expect(secondBody.model).toEqual({
      providerID: 'openrouter_b',
      modelID: 'deepseek/v4.1-flash',
    });

    await adapter.interrupt();
    const abortCall = calls.find((call) =>
      call.url.endsWith('/session/sess-1/abort'),
    );
    expect(abortCall?.init?.method).toBe('POST');
  });

  test('429 retry-after uses provider SharedRateLimiter backoff', async () => {
    let now = 0;
    const waits: number[] = [];
    const limiter = new SharedRateLimiter({
      laneStartStaggerMs: 0,
      baseBackoffMs: 100,
      maxBackoffMs: 1000,
      now: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
    });
    let messageAttempts = 0;
    const fetcher = async (
      url: string,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(url);
      if (parsed.pathname === '/session') {
        return Response.json({ id: 'sess-429' });
      }
      if (parsed.pathname === '/session/sess-429/message') {
        messageAttempts += 1;
        if (messageAttempts === 1) {
          return new Response('slow down', {
            status: 429,
            headers: { 'retry-after': '2' },
          });
        }
        const body = JSON.parse(String(init?.body)) as {
          model: { providerID: string; modelID: string };
        };
        expect(body.model.providerID).toBe('nvidia');
        return Response.json({
          info: {
            tokens: { input: 12, output: 4 },
            cost: 0.001,
          },
          parts: [{ type: 'text', text: 'done' }],
        });
      }
      return new Response('not found', { status: 404 });
    };
    const adapter = createOpenCodeAdapter({
      baseUrl: 'http://opencode.test',
      fetcher,
      env: {},
      maxRetries: 1,
      rateLimiters: { nvidia: limiter },
    });
    const result = await adapter.runTurn({
      model: 'nvidia/test-model',
      prompt: 'hello',
    });
    expect(result.ok).toBe(true);
    expect(messageAttempts).toBe(2);
    expect(waits.some((ms) => ms >= 2000)).toBe(true);
  });

  test('auth token is redacted from errors', async () => {
    const secret = 'token-must-never-leak-123';
    const adapter = createOpenCodeAdapter({
      baseUrl: 'http://opencode.test',
      env: { OPENCODE_SERVER_TOKEN: secret },
      maxRetries: 0,
      fetcher: async (url: string) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/session') {
          return Response.json({ id: 'sess-auth' });
        }
        return new Response(`denied Authorization: Bearer ${secret}`, {
          status: 401,
        });
      },
    });
    const result = await adapter.runTurn({
      model: 'nvidia/test-model',
      prompt: 'hello',
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').not.toContain(secret);
    expect(JSON.stringify(result.events)).not.toContain(secret);
  });

  test('chunked SSE delivers usage live before EOF and aborts cleanly mid-stream', async () => {
    const encoder = new TextEncoder();
    const abortCalls: string[] = [];
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    const fetcher = async (url: string): Promise<Response> => {
      const parsed = new URL(url);
      if (parsed.pathname === '/session/sess-stream/message') {
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (parsed.pathname.endsWith('/abort')) {
        abortCalls.push(parsed.pathname);
        return Response.json({ ok: true });
      }
      return new Response('not found', { status: 404 });
    };
    const adapter = createOpenCodeAdapter({
      baseUrl: 'http://opencode.test',
      fetcher,
      env: {},
      maxRetries: 0,
    });
    await adapter.startSession({ sessionId: 'sess-stream' });

    const seenTypes: string[] = [];
    let resolveUsage!: () => void;
    const usageSeen = new Promise<void>((resolve) => {
      resolveUsage = resolve;
    });
    const turnPromise = adapter.runTurn({
      sessionId: 'sess-stream',
      model: 'nvidia/test-model',
      prompt: 'stream me',
      onEvent: (event: WorkerEvent) => {
        seenTypes.push(event.type);
        if (event.type === 'usage') resolveUsage();
      },
    });

    const sseLine =
      'data: {"type":"message.updated","properties":{"info":{"tokens":{"input":10,"output":4},"cost":0.02}}}\n\n';
    const splitAt = sseLine.indexOf('"tokens"') + 8;
    streamController!.enqueue(encoder.encode(sseLine.slice(0, splitAt)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seenTypes.includes('usage')).toBe(false);

    streamController!.enqueue(encoder.encode(sseLine.slice(splitAt)));
    await withTimeout(usageSeen, 1000, 'usage event before stream EOF');
    expect(seenTypes.includes('usage')).toBe(true);
    let turnSettled = false;
    void turnPromise.then(
      () => {
        turnSettled = true;
      },
      () => {
        turnSettled = true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(turnSettled).toBe(false);

    const interruptPromise = adapter.interrupt('sess-stream');
    const interrupted = await withTimeout(
      turnPromise,
      1000,
      'interrupted streaming turn',
    );
    await interruptPromise;
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.interrupted).toBe(true);
    expect(abortCalls).toContain('/session/sess-stream/abort');
    try {
      streamController!.close();
    } catch {
      // stream was already cancelled
    }
  });

  test('interrupt(sessionId) isolates concurrent sessions on one adapter instance', async () => {
    const encoder = new TextEncoder();
    const abortCalls: string[] = [];
    const makeStream = () => {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      return { stream, get controller() { return controller; } };
    };
    const streamA = makeStream();
    const streamB = makeStream();
    let startedCount = 0;
    let resolveBothStarted!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      resolveBothStarted = resolve;
    });
    const markStarted = (): void => {
      startedCount += 1;
      if (startedCount === 2) resolveBothStarted();
    };
    const fetcher = async (url: string): Promise<Response> => {
      const parsed = new URL(url);
      if (parsed.pathname === '/session/sess-iso-a/message') {
        markStarted();
        return new Response(streamA.stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (parsed.pathname === '/session/sess-iso-b/message') {
        markStarted();
        return new Response(streamB.stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (parsed.pathname.endsWith('/abort')) {
        abortCalls.push(parsed.pathname);
        return Response.json({ ok: true });
      }
      return new Response('not found', { status: 404 });
    };
    const adapter = createOpenCodeAdapter({
      baseUrl: 'http://opencode.test',
      fetcher,
      env: {},
      maxRetries: 0,
    });
    await adapter.startSession({ sessionId: 'sess-iso-a' });
    await adapter.startSession({ sessionId: 'sess-iso-b' });

    const eventsB: string[] = [];
    const turnA = adapter.runTurn({
      sessionId: 'sess-iso-a',
      model: 'nvidia/test-model',
      prompt: 'turn A',
    });
    const turnB = adapter.runTurn({
      sessionId: 'sess-iso-b',
      model: 'nvidia/test-model',
      prompt: 'turn B',
      onEvent: (event: WorkerEvent) => {
        eventsB.push(event.type);
      },
    });
    await withTimeout(bothStarted, 1000, 'both concurrent turns started');

    await adapter.interrupt('sess-iso-a');
    const resultA = await withTimeout(turnA, 1000, 'turn A interrupted');
    expect(resultA.status).toBe('interrupted');
    expect(resultA.interrupted).toBe(true);
    expect(abortCalls).toEqual(['/session/sess-iso-a/abort']);

    streamB.controller!.enqueue(
      encoder.encode(
        'data: {"type":"message.updated","properties":{"info":{"tokens":{"input":5,"output":2},"cost":0.001}}}\n\n',
      ),
    );
    streamB.controller!.enqueue(encoder.encode('data: [DONE]\n\n'));
    streamB.controller!.close();
    const resultB = await withTimeout(turnB, 2000, 'turn B completion');
    expect(resultB.ok).toBe(true);
    expect(resultB.status).toBe('completed');
    expect(eventsB).toContain('usage');
    expect(abortCalls).toEqual(['/session/sess-iso-a/abort']);
    try {
      streamA.controller?.close();
    } catch {
      // stream A was already cancelled
    }
  });
});

describe('Control plane runner', () => {
  test('happy path: parallel disjoint scopes merge to =DONE with serialized gates and isolated lane env', async () => {
    const env = createRunnerEnv();
    try {
      const markerPath = join(env.baseDir, 'gate-marker.log');
      const gateCmd = `printf 'start %s %s\\n' "$SORCHE_LANE_PORT" "$TMPDIR" >> '${markerPath}'; sleep 0.05; printf 'end\\n' >> '${markerPath}'`;
      const flow = makeFlow({
        nodes: [
          {
            id: 'node-1',
            role: 'executor',
            pinned_model: 'mock/model',
            max_retries: 0,
            gate_cmd: gateCmd,
          },
          {
            id: 'node-2',
            role: 'executor',
            pinned_model: 'mock/model',
            max_retries: 0,
            gate_cmd: gateCmd,
          },
        ],
      });
      env.store.upsertScope({
        scope_id: 'scope-1',
        cluster: 'node-1',
        status: '=TODO',
        paths_rw: ['src/a.ts'],
      });
      env.store.upsertScope({
        scope_id: 'scope-2',
        cluster: 'node-2',
        status: '=TODO',
        paths_rw: ['src/b.ts'],
      });
      const adapter = createMockWorkerAdapter({
        name: 'mock',
        delayMs: 30,
      });
      const gateSemaphore = new GateSemaphore(1);
      const runner = createRunner({
        flow,
        projectRoot: env.projectRoot,
        store: env.store,
        ledger: env.ledger,
        adapters: { mock: adapter },
        resolveAdapter: () => 'mock',
        gateSemaphore,
        runsRoot: env.runsRoot,
        runId: 'run-happy',
      });
      const result = await runner.run();
      expect(result.ok).toBe(true);
      expect(result.status).toBe('completed');
      expect(result.adapterCalls).toBe(2);
      expect(result.gatesExecuted).toBeGreaterThanOrEqual(2);
      expect(result.maxConcurrentGates).toBe(1);

      const scope1 = env.store.getScope('scope-1');
      const scope2 = env.store.getScope('scope-2');
      expect(scope1?.status).toBe('=DONE');
      expect(scope2?.status).toBe('=DONE');

      const marker = parseGateMarker(markerPath);
      expect(marker.maxConcurrent).toBe(1);
      expect(marker.ports.length).toBe(2);
      expect(marker.tmpdirs.length).toBe(2);
      expect(new Set(marker.ports).size).toBe(2);
      expect(new Set(marker.tmpdirs).size).toBe(2);

      expect(adapter.recordedRequests.length).toBe(2);
      const requestPorts = new Set(
        adapter.recordedRequests.map(
          (request) =>
            (request.env as Record<string, string>).SORCHE_LANE_PORT,
        ),
      );
      const requestTmpdirs = new Set(
        adapter.recordedRequests.map(
          (request) => (request.env as Record<string, string>).TMPDIR,
        ),
      );
      expect(requestPorts.size).toBe(2);
      expect(requestTmpdirs.size).toBe(2);

      const merged = env.store.db
        .query("SELECT COUNT(*) AS count FROM merge_queue WHERE status = 'merged'")
        .get() as { count: number };
      expect(merged.count).toBe(2);
    } finally {
      env.cleanup();
    }
  });

  test('global budget_total_run_usd breach interrupts active lanes and parks them =BLK', async () => {
    const env = createRunnerEnv();
    try {
      const flow = makeFlow(
        {},
        {
          budget_per_lane_usd: 10,
          budget_total_run_usd: 0.1,
          max_parallel_lanes: 2,
        },
      );
      env.store.upsertScope({
        scope_id: 'scope-1',
        cluster: 'node-1',
        status: '=TODO',
        paths_rw: ['src/a.ts'],
      });
      env.store.upsertScope({
        scope_id: 'scope-2',
        cluster: 'node-2',
        status: '=TODO',
        paths_rw: ['src/b.ts'],
      });
      const adapter = createMockWorkerAdapter({
        name: 'mock',
        turns: [
          {
            delayMs: 300,
            events: [
              {
                type: 'usage',
                payload: {
                  prompt_tokens: 100,
                  completion_tokens: 20,
                  estimated_cost_usd: 0.2,
                },
              },
            ],
          },
          { delayMs: 3000 },
        ],
      });
      const runner = createRunner({
        flow,
        projectRoot: env.projectRoot,
        store: env.store,
        ledger: env.ledger,
        adapters: { mock: adapter },
        resolveAdapter: () => 'mock',
        runsRoot: env.runsRoot,
        runId: 'run-budget',
      });
      const result = await runner.run();
      expect(result.ok).toBe(false);
      expect(result.status).toBe('budget_breach');
      expect(result.adapterCalls).toBe(2);
      expect(env.ledger.getTotalSpendUsd('run-budget')).toBeGreaterThanOrEqual(
        0.1,
      );
      const scopes = env.store.listScopes();
      expect(scopes.length).toBe(2);
      for (const scope of scopes) {
        expect(scope.status).toBe('=BLK');
        expect(scope.sub_reason).toBe('budget_breach');
      }
    } finally {
      env.cleanup();
    }
  });

  test('static DAG cycle aborts pre-run with zero adapter calls', async () => {
    const env = createRunnerEnv();
    try {
      const flow = makeFlow();
      env.store.upsertScope({
        scope_id: 'scope-a',
        cluster: 'node-1',
        status: '=TODO',
        depends_on: ['scope-b'],
        paths_rw: ['src/a.ts'],
      });
      env.store.upsertScope({
        scope_id: 'scope-b',
        cluster: 'node-2',
        status: '=TODO',
        depends_on: ['scope-a'],
        paths_rw: ['src/b.ts'],
      });
      const adapter = createMockWorkerAdapter({ name: 'mock' });
      const runner = createRunner({
        flow,
        projectRoot: env.projectRoot,
        store: env.store,
        ledger: env.ledger,
        adapters: { mock: adapter },
        resolveAdapter: () => 'mock',
        runsRoot: env.runsRoot,
        runId: 'run-cycle',
      });
      const result = await runner.run();
      expect(result.ok).toBe(false);
      expect(result.status).toBe('dag_cycle');
      expect(result.cycle?.length ?? 0).toBeGreaterThan(0);
      expect(result.adapterCalls).toBe(0);
      expect(adapter.recordedRequests.length).toBe(0);
      expect(adapter.started).toBe(false);
      expect(env.store.getScope('scope-a')?.status).toBe('=TODO');
      expect(env.store.getScope('scope-b')?.status).toBe('=TODO');
    } finally {
      env.cleanup();
    }
  });

  test('mixed-driver routing dispatches node-1 and node-2 to their adapters', async () => {
    const env = createRunnerEnv();
    try {
      const flow = makeFlow({}, { max_parallel_lanes: 2 });
      env.store.upsertScope({
        scope_id: 'scope-1',
        cluster: 'node-1',
        status: '=TODO',
        paths_rw: ['src/a.ts'],
      });
      env.store.upsertScope({
        scope_id: 'scope-2',
        cluster: 'node-2',
        status: '=TODO',
        paths_rw: ['src/b.ts'],
      });
      const adapterA = createMockWorkerAdapter({ name: 'adapter-a' });
      const adapterB = createMockWorkerAdapter({ name: 'adapter-b' });
      const runner = createRunner({
        flow,
        projectRoot: env.projectRoot,
        store: env.store,
        ledger: env.ledger,
        adapters: { a: adapterA, b: adapterB },
        resolveAdapter: (node) => (node.id === 'node-1' ? adapterA : 'b'),
        runsRoot: env.runsRoot,
        runId: 'run-mixed',
      });
      const result = await runner.run();
      expect(result.ok).toBe(true);
      expect(result.status).toBe('completed');
      expect(adapterA.recordedRequests.length).toBe(1);
      expect(adapterB.recordedRequests.length).toBe(1);
      expect(adapterA.recordedRequests[0]?.nodeId).toBe('node-1');
      expect(adapterB.recordedRequests[0]?.nodeId).toBe('node-2');
      expect(env.store.getScope('scope-1')?.status).toBe('=DONE');
      expect(env.store.getScope('scope-2')?.status).toBe('=DONE');
    } finally {
      env.cleanup();
    }
  });

  test('delivers activeScope RW paths and rendered PROGRESS active slice to adapter.runTurn', async () => {
    const env = createRunnerEnv();
    try {
      mkdirSync(join(env.projectRoot, 'workspace/governance/docs'), {
        recursive: true,
      });
      writeFileSync(
        join(env.projectRoot, 'workspace/governance/docs/PROGRESS.md'),
        `# PROGRESS

## Ringkasan

- Bagian aktif: \`Active Task =ACT\`
- Diperbarui: 2026-01-02T00:00:00Z
- Terblokir: —
- Gerbang tertunda: —

## Resume Pointer

- Run: \`run-active-slice\` | Mode eksekusi: branch | Worktree: \`workspace/worktrees/_integration\` | Commit: —
- Gate terakhir: — (retry: 0/3)
- Active cluster: —
- Active error refs: —
- Extension queue terkait: —
- Next atomic action: —
- Read budget (minimal): —

### Active Task =ACT

- Implement the active scope spec in Slot 2.
`,
        'utf8',
      );
      const flow = makeFlow({
        governance: {
          progress: {
            enabled: true,
            path: 'workspace/governance/docs/PROGRESS.md',
          },
        },
      });
      env.store.upsertScope({
        scope_id: 'scope-1',
        cluster: 'node-1',
        status: '=TODO',
        paths_rw: ['src/a.ts'],
        paths_ro: ['tests/a.test.ts'],
      });
      const adapter = createMockWorkerAdapter({ name: 'mock' });
      const runner = createRunner({
        flow,
        projectRoot: env.projectRoot,
        store: env.store,
        ledger: env.ledger,
        adapters: { mock: adapter },
        resolveAdapter: () => 'mock',
        runsRoot: env.runsRoot,
        runId: 'run-active-slice',
      });
      const result = await runner.run();
      expect(result.ok).toBe(true);
      expect(adapter.recordedRequests.length).toBe(1);
      const request = adapter.recordedRequests[0]!;
      expect(request.activeScope).toEqual(['src/a.ts']);
      expect(request.cacheSafePrompt?.semiStatic).toContain(
        'Implement the active scope spec in Slot 2.',
      );
      expect(request.prompt).toContain(
        'Implement the active scope spec in Slot 2.',
      );
    } finally {
      env.cleanup();
    }
  });

  test('discardQuarantinePatch skips symlinked subdirs and symlinked patch files', () => {
    const env = createRunnerEnv();
    try {
      mkdirSync(env.runsRoot, { recursive: true });
      const outsideDir = join(env.baseDir, 'outside');
      mkdirSync(outsideDir, { recursive: true });
      const outsidePatch = join(
        outsideDir,
        'quarantine-scope-sym.patch',
      );
      writeFileSync(outsidePatch, 'outside\n', 'utf8');

      const realRunDir = join(env.runsRoot, 'run-real');
      mkdirSync(realRunDir, { recursive: true });
      const realPatch = join(realRunDir, 'quarantine-scope-sym.patch');
      writeFileSync(realPatch, 'real\n', 'utf8');

      symlinkSync(outsideDir, join(env.runsRoot, 'linked-run'), 'dir');
      const linkRunDir = join(env.runsRoot, 'run-link');
      mkdirSync(linkRunDir, { recursive: true });
      symlinkSync(
        outsidePatch,
        join(linkRunDir, 'quarantine-scope-sym.patch'),
        'file',
      );

      const removed = discardQuarantinePatch(env.runsRoot, 'scope-sym');
      expect(removed).toContain(realPatch);
      expect(removed).not.toContain(outsidePatch);
      expect(existsSync(realPatch)).toBe(false);
      expect(existsSync(outsidePatch)).toBe(true);
      expect(readFileSync(outsidePatch, 'utf8')).toBe('outside\n');
    } finally {
      env.cleanup();
    }
  });

  test('applyUnblockScope rejects =DONE and =ACT scopes with invalid_state', () => {
    const env = createRunnerEnv();
    try {
      env.store.upsertScope({ scope_id: 'scope-done', status: '=DONE' });
      env.store.upsertScope({ scope_id: 'scope-act', status: '=ACT' });
      env.store.upsertScope({
        scope_id: 'scope-blk',
        status: '=BLK',
        sub_reason: 'manual',
      });
      const done = applyUnblockScope(env.store, 'scope-done');
      expect(done.ok).toBe(false);
      expect(done.reason).toBe('invalid_state');
      expect(env.store.getScope('scope-done')?.status).toBe('=DONE');
      const act = applyUnblockScope(env.store, 'scope-act');
      expect(act.ok).toBe(false);
      expect(act.reason).toBe('invalid_state');
      expect(env.store.getScope('scope-act')?.status).toBe('=ACT');
      const blk = applyUnblockScope(env.store, 'scope-blk');
      expect(blk.ok).toBe(true);
      expect(blk.scope?.status).toBe('=TODO');
      expect(blk.scope?.sub_reason).toBe('');
    } finally {
      env.cleanup();
    }
  });

  test('drainMergeQueue breaks on retry_recovery instead of exhausting max rebase attempts', async () => {
    const env = createRunnerEnv();
    try {
      const baseSha = gitSync(env.projectRoot, ['rev-parse', 'HEAD']).trim();
      const laneWorktree = join(env.baseDir, 'lane-wt');
      gitSync(env.projectRoot, [
        'worktree',
        'add',
        '-b',
        'lane-conflict',
        laneWorktree,
        baseSha,
      ]);
      writeFileSync(join(laneWorktree, 'README.md'), 'lane conflict change\n', 'utf8');
      gitSync(laneWorktree, ['add', 'README.md']);
      gitSync(laneWorktree, ['commit', '-m', 'lane conflict change']);
      const laneSha = gitSync(laneWorktree, ['rev-parse', 'HEAD']).trim();
      gitSync(env.projectRoot, ['worktree', 'remove', '--force', laneWorktree]);

      const integrationSetup = join(env.baseDir, 'integration-setup-wt');
      gitSync(env.projectRoot, [
        'worktree',
        'add',
        '-b',
        'integration/run',
        integrationSetup,
        baseSha,
      ]);
      writeFileSync(
        join(integrationSetup, 'README.md'),
        'integration change\n',
        'utf8',
      );
      writeFileSync(
        join(integrationSetup, 'README.md'),
        'integration conflict change\n',
        'utf8',
      );
      gitSync(integrationSetup, ['add', 'README.md']);
      gitSync(integrationSetup, ['commit', '-m', 'integration conflict change']);
      gitSync(env.projectRoot, [
        'worktree',
        'remove',
        '--force',
        integrationSetup,
      ]);

      env.store.upsertScope({
        scope_id: 'scope-merge-retry',
        status: '=ACT',
        paths_rw: ['README.md'],
      });
      const lease = env.store.acquireLease('scope-merge-retry', {
        run_id: 'run-merge-retry',
      });
      const enqueue = enqueueMerge(env.store, {
        scopeId: 'scope-merge-retry',
        leaseEpoch: lease.leaseEpoch,
        commitSha: laneSha,
        baseSha,
      });
      expect(enqueue.ok).toBe(true);

      const runner = createRunner({
        flow: makeFlow({}, { max_rebase_attempts: 5 }),
        projectRoot: env.projectRoot,
        store: env.store,
        ledger: env.ledger,
        adapters: {},
        runsRoot: env.runsRoot,
        integrationBranch: 'integration/run',
        integrationWorktree: join(env.baseDir, 'runner-integration-wt'),
        gateCmd: 'true',
      });
      await (
        runner as unknown as { drainMergeQueue: () => Promise<void> }
      ).drainMergeQueue();
      const scope = env.store.getScope('scope-merge-retry');
      expect(scope?.rebase_attempts).toBe(1);
      expect(scope?.status).toBe('=ACT');
      const queueRow = env.store.db
        .query('SELECT status FROM merge_queue WHERE scope_id = ?')
        .get('scope-merge-retry') as { status: string } | null;
      expect(queueRow?.status).toBe('queued');
    } finally {
      env.cleanup();
    }
  });
});

describe('Hono + Bun WebSocket API server', () => {
  test('REST: health, board snapshot, unblock action, Zod 400 and run summary', async () => {
    const env = createApiEnv();
    try {
      const created = env.store.upsertScope({
        scope_id: 'scope-1',
        status: '=BLK',
        sub_reason: 'stale_lease',
        phase: 'quarantine',
      });
      const healthResponse = await fetch(`${env.baseUrl}/api/health`);
      expect(healthResponse.status).toBe(200);
      const health = (await healthResponse.json()) as Record<string, unknown>;
      expect(health.ok).toBe(true);
      expect(health.version).toBe('0.19.0');
      expect(health.parallelEnabled).toBe(true);
      expect(health.activeLanes).toBe(0);

      const boardResponse = await fetch(`${env.baseUrl}/api/board/scopes`);
      expect(boardResponse.status).toBe(200);
      const board = (await boardResponse.json()) as {
        scopes: Array<{ scope_id: string; status: string }>;
        latestSeq: number;
      };
      expect(board.latestSeq).toBe(created.seq);
      expect(board.scopes.length).toBe(1);
      expect(board.scopes[0]?.scope_id).toBe('scope-1');

      const invalidResponse = await fetch(
        `${env.baseUrl}/api/board/scopes/scope-1/action`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'not-a-valid-action' }),
        },
      );
      expect(invalidResponse.status).toBe(400);
      const invalidBody = (await invalidResponse.json()) as Record<
        string,
        unknown
      >;
      expect(typeof invalidBody.error).toBe('string');
      expect(JSON.stringify(invalidBody)).not.toContain('stack');

      const unblockResponse = await fetch(
        `${env.baseUrl}/api/board/scopes/scope-1/action`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'unblock' }),
        },
      );
      expect(unblockResponse.status).toBe(200);
      const unblockBody = (await unblockResponse.json()) as {
        ok: boolean;
        scope: { scope_id: string; status: string; sub_reason: string };
        seq: number;
      };
      expect(unblockBody.ok).toBe(true);
      expect(unblockBody.scope.status).toBe('=TODO');
      expect(unblockBody.scope.sub_reason).toBe('');
      expect(unblockBody.seq).toBeGreaterThan(created.seq);

      env.ledger.recordEvent({
        run_id: 'run-1',
        scope_id: 'scope-1',
        event_type: 'usage',
        prompt_tokens: 100,
        cached_tokens: 50,
        completion_tokens: 20,
        estimated_cost_usd: 0.25,
      });
      env.ledger.recordEvent({
        run_id: 'run-1',
        scope_id: 'scope-1',
        event_type: 'gate',
        payload: { passed: true, exitCode: 0 },
      });
      const summaryResponse = await fetch(
        `${env.baseUrl}/api/runs/run-1/summary`,
      );
      expect(summaryResponse.status).toBe(200);
      const summary = (await summaryResponse.json()) as {
        totalSpendUsd: number;
        totalCostUsd: number;
        eventCount: number;
        passedGates: number;
        summary: { runId: string };
      };
      expect(summary.totalSpendUsd).toBeCloseTo(0.25, 8);
      expect(summary.totalCostUsd).toBeCloseTo(0.25, 8);
      expect(summary.eventCount).toBe(2);
      expect(summary.passedGates).toBe(1);
      expect(summary.summary.runId).toBe('run-1');
    } finally {
      env.cleanup();
    }
  });

  test('action guards: unblock =DONE returns 409 and pause without runner returns 503', async () => {
    const env = createApiEnv();
    try {
      env.store.upsertScope({ scope_id: 'scope-done', status: '=DONE' });
      const unblock = await fetch(
        `${env.baseUrl}/api/board/scopes/scope-done/action`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'unblock' }),
        },
      );
      expect(unblock.status).toBe(409);
      const unblockBody = (await unblock.json()) as {
        error: string;
        reason?: string;
      };
      expect(unblockBody.error).toBe('Scope is not blocked');
      expect(unblockBody.reason).toBe('invalid_state');
      expect(env.store.getScope('scope-done')?.status).toBe('=DONE');

      const pause = await fetch(
        `${env.baseUrl}/api/board/scopes/scope-done/action`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'pause' }),
        },
      );
      expect(pause.status).toBe(503);
      const pauseBody = (await pause.json()) as { error: string };
      expect(pauseBody.error).toBe('Runner not attached');
    } finally {
      env.cleanup();
    }
  });

  test('WebSocket gap resync: seq 1..2 live, disconnect, recover 3..7 via since_seq', async () => {
    const env = createApiEnv();
    let client: ReturnType<typeof createWsClient> | undefined;
    try {
      client = createWsClient(`ws://127.0.0.1:${env.port}/ws/board`);
      await client.opened;
      const hello = await client.waitFor(
        (message) => message.type === 'board:hello',
      );
      expect(hello.latestSeq).toBe(0);

      const created = env.store.upsertScope({
        scope_id: 'scope-1',
        status: '=TODO',
      });
      expect(created.seq).toBe(1);
      const transitioned = env.store.transitionScope(
        'scope-1',
        created.scope.active_epoch,
        { status: '=ACT', phase: 'running' },
      );
      expect(transitioned.ok).toBe(true);
      if (!transitioned.ok) throw new Error('transition failed');
      expect(transitioned.seq).toBe(2);

      const live1 = await client.waitFor(
        (message) =>
          message.type === 'board:event' &&
          (message.event as { seq?: number } | undefined)?.seq === 1,
      );
      const live2 = await client.waitFor(
        (message) =>
          message.type === 'board:event' &&
          (message.event as { seq?: number } | undefined)?.seq === 2,
      );
      expect((live1.event as { seq: number }).seq).toBe(1);
      expect((live2.event as { seq: number }).seq).toBe(2);

      await client.close();
      client = undefined;

      const patches = [
        { status: '=WAIT' as const, phase: 'p1' },
        { status: '=ACT' as const, phase: 'p2' },
        { status: '=TODO' as const, phase: 'p3' },
        { status: '=WAIT' as const, phase: 'p4' },
        {
          status: '=BLK' as const,
          phase: 'p5',
          sub_reason: 'manual_block',
        },
      ];
      const missedSeqs: number[] = [];
      for (const patch of patches) {
        const result = env.store.transitionScope(
          'scope-1',
          created.scope.active_epoch,
          patch,
        );
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error('missed transition failed');
        missedSeqs.push(result.seq);
      }
      expect(missedSeqs).toEqual([3, 4, 5, 6, 7]);

      const resyncResponse = await fetch(
        `${env.baseUrl}/api/board/scopes?since_seq=2`,
      );
      expect(resyncResponse.status).toBe(200);
      const page = (await resyncResponse.json()) as {
        events: Array<{ seq: number; payload: Record<string, unknown> }>;
        latestSeq: number;
      };
      expect(page.latestSeq).toBe(7);
      expect(page.events.map((event) => event.seq)).toEqual([3, 4, 5, 6, 7]);
      expect(page.events).toEqual(env.store.getBoardEventsSince(2).events);
      expect(page.events[4]?.payload.status).toBe('=BLK');

      const boardResponse = await fetch(`${env.baseUrl}/api/board/scopes`);
      const board = (await boardResponse.json()) as {
        scopes: Array<{ scope_id: string; status: string }>;
        latestSeq: number;
      };
      expect(board.latestSeq).toBe(7);
      expect(board.scopes).toEqual(env.store.listScopes());
      expect(board.scopes[0]?.status).toBe('=BLK');
    } finally {
      if (client) await client.close();
      env.cleanup();
    }
  });

  test('single-port static UI: index/SPA fallback, assets, traversal blocked, API 404 stays JSON', async () => {
    const baseDir = mkdtempSync('/tmp/sorche-runtime-static-');
    const projectRoot = join(baseDir, 'repo');
    const staticDir = join(baseDir, 'dist');
    mkdirSync(join(staticDir, 'assets'), { recursive: true });
    mkdirSync(join(projectRoot, '.sorche'), { recursive: true });
    writeFileSync(
      join(staticDir, 'index.html'),
      '<!doctype html><div id="sorche-root">SOrche UI</div>\n',
      'utf8',
    );
    writeFileSync(
      join(staticDir, 'assets', 'app.js'),
      'console.log("sorche-ui");\n',
      'utf8',
    );
    writeFileSync(join(baseDir, 'secret.txt'), 'TOP-SECRET\n', 'utf8');
    symlinkSync(
      join(baseDir, 'secret.txt'),
      join(staticDir, 'assets', 'escape.txt'),
      'file',
    );
    const store = new ScopeStore({
      dbPath: join(baseDir, 'board.db'),
      repoRoot: projectRoot,
      runsRoot: join(baseDir, 'runs'),
      autoReclaimCleanLease: false,
    });
    const ledger = TelemetryLedger.open(
      join(baseDir, 'telemetry.db'),
      join(baseDir, 'telemetry-runs'),
    );
    const handle = createSOrcheApp({
      projectRoot,
      store,
      ledger,
      staticDir,
    });
    const server = handle.start(0);
    const port = (server as unknown as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const rootResponse = await fetch(`${baseUrl}/`);
      expect(rootResponse.status).toBe(200);
      expect(rootResponse.headers.get('content-type')).toContain('text/html');
      expect(rootResponse.headers.get('cache-control')).toBe('no-cache');
      expect(await rootResponse.text()).toContain('SOrche UI');

      const spaResponse = await fetch(`${baseUrl}/scopes/scope-1`);
      expect(spaResponse.status).toBe(200);
      expect(spaResponse.headers.get('content-type')).toContain('text/html');
      expect(await spaResponse.text()).toContain('SOrche UI');

      const assetResponse = await fetch(`${baseUrl}/assets/app.js`);
      expect(assetResponse.status).toBe(200);
      expect(assetResponse.headers.get('content-type')).toContain(
        'javascript',
      );
      expect(assetResponse.headers.get('cache-control')).toBe(
        'public, max-age=31536000, immutable',
      );
      expect(await assetResponse.text()).toContain('sorche-ui');

      const headResponse = await fetch(`${baseUrl}/assets/app.js`, {
        method: 'HEAD',
      });
      expect(headResponse.status).toBe(200);
      expect(await headResponse.text()).toBe('');

      const encodedTraversal = await fetch(
        `${baseUrl}/assets/%2e%2e/%2e%2e/secret.txt`,
      );
      expect([400, 404]).toContain(encodedTraversal.status);
      expect(await encodedTraversal.text()).not.toContain('TOP-SECRET');

      const dotTraversal = await fetch(`${baseUrl}/../secret.txt`);
      expect([400, 404]).toContain(dotTraversal.status);
      expect(await dotTraversal.text()).not.toContain('TOP-SECRET');

      const symlinkEscape = await fetch(`${baseUrl}/assets/escape.txt`);
      expect([400, 404]).toContain(symlinkEscape.status);
      expect(await symlinkEscape.text()).not.toContain('TOP-SECRET');

      const apiNotFound = await fetch(`${baseUrl}/api/does-not-exist`);
      expect(apiNotFound.status).toBe(404);
      expect(apiNotFound.headers.get('content-type')).toContain(
        'application/json',
      );
      expect(await apiNotFound.json()).toEqual({ error: 'Not Found' });
    } finally {
      handle.stop();
      try {
        store.close();
      } catch {
        // ignore
      }
      try {
        ledger.close();
      } catch {
        // ignore
      }
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  test('scope CRUD: create validates paths and DELETE protects =ACT scopes', async () => {
    const env = createApiEnv();
    try {
      const createResponse = await fetch(`${env.baseUrl}/api/board/scopes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope_id: 'scope-new',
          cluster: 'core',
          paths_rw: ['src/a.ts'],
          paths_ro: ['tests/a.test.ts'],
          depends_on: ['scope-1'],
          exclusive_lock: true,
          contract_change: false,
        }),
      });
      expect(createResponse.status).toBe(201);
      const created = (await createResponse.json()) as {
        ok: boolean;
        scope: {
          scope_id: string;
          status: string;
          cluster: string;
          paths_rw: string[];
          paths_ro: string[];
          exclusive_lock: boolean;
        };
        seq: number;
      };
      expect(created.ok).toBe(true);
      expect(created.scope.scope_id).toBe('scope-new');
      expect(created.scope.status).toBe('=TODO');
      expect(created.scope.cluster).toBe('core');
      expect(created.scope.paths_rw).toEqual(['src/a.ts']);
      expect(created.scope.paths_ro).toEqual(['tests/a.test.ts']);
      expect(created.scope.exclusive_lock).toBe(true);
      expect(created.seq).toBeGreaterThan(0);

      for (const badPath of ['../escape.txt', 'src/../../escape.ts', '/etc/passwd', 'C:\\secret.txt']) {
        const badPathResponse = await fetch(`${env.baseUrl}/api/board/scopes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            scope_id: 'scope-bad-path',
            paths_rw: [badPath],
          }),
        });
        expect(badPathResponse.status).toBe(400);
      }
      const badIdResponse = await fetch(`${env.baseUrl}/api/board/scopes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope_id: '../bad-id',
          paths_rw: ['src/a.ts'],
        }),
      });
      expect(badIdResponse.status).toBe(400);

      const deleteResponse = await fetch(
        `${env.baseUrl}/api/board/scopes/scope-new`,
        { method: 'DELETE' },
      );
      expect(deleteResponse.status).toBe(200);
      const deleted = (await deleteResponse.json()) as {
        ok: boolean;
        scopeId: string;
        seq: number;
      };
      expect(deleted.ok).toBe(true);
      expect(deleted.scopeId).toBe('scope-new');
      expect(deleted.seq).toBeGreaterThan(created.seq);
      expect(env.store.getScope('scope-new')).toBeNull();

      const deleteAgain = await fetch(
        `${env.baseUrl}/api/board/scopes/scope-new`,
        { method: 'DELETE' },
      );
      expect(deleteAgain.status).toBe(404);

      env.store.upsertScope({ scope_id: 'scope-active', status: '=ACT' });
      const overwriteActive = await fetch(`${env.baseUrl}/api/board/scopes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope_id: 'scope-active',
          paths_rw: ['src/active.ts'],
        }),
      });
      expect(overwriteActive.status).toBe(409);
      const overwriteActiveBody = (await overwriteActive.json()) as {
        reason?: string;
      };
      expect(overwriteActiveBody.reason).toBe('active_scope');
      expect(env.store.getScope('scope-active')?.status).toBe('=ACT');

      const deleteActive = await fetch(
        `${env.baseUrl}/api/board/scopes/scope-active`,
        { method: 'DELETE' },
      );
      expect(deleteActive.status).toBe(409);
      const deleteActiveBody = (await deleteActive.json()) as {
        reason?: string;
      };
      expect(deleteActiveBody.reason).toBe('active_scope');
      expect(env.store.getScope('scope-active')?.status).toBe('=ACT');
    } finally {
      env.cleanup();
    }
  });

  test('run lifecycle: start 202, concurrent 409, status, live telemetry:event, abort', async () => {
    const env = createRunApiEnv();
    let client: ReturnType<typeof createWsClient> | undefined;
    try {
      client = createWsClient(`ws://127.0.0.1:${env.port}/ws/board`);
      await client.opened;
      await client.waitFor((message) => message.type === 'board:hello');

      const startResponse = await fetch(`${env.baseUrl}/api/runs/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId: 'run-live-api' }),
      });
      expect(startResponse.status).toBe(202);
      const started = (await startResponse.json()) as {
        ok: boolean;
        runId: string;
        status: string;
      };
      expect(started).toEqual({
        ok: true,
        runId: 'run-live-api',
        status: 'running',
      });

      const secondStart = await fetch(`${env.baseUrl}/api/runs/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(secondStart.status).toBe(409);

      const statusResponse = await fetch(`${env.baseUrl}/api/runs/status`);
      expect(statusResponse.status).toBe(200);
      const status = (await statusResponse.json()) as {
        status: string;
        activeRunId: string | null;
        startedAt: string | null;
      };
      expect(status.status).toBe('running');
      expect(status.activeRunId).toBe('run-live-api');
      expect(typeof status.startedAt).toBe('string');

      const telemetryMessage = await client.waitFor(
        (message) =>
          message.type === 'telemetry:event' &&
          (message.event as { run_id?: string } | undefined)?.run_id ===
            'run-live-api',
        3000,
      );
      const liveEvent = telemetryMessage.event as {
        id: number;
        seq: number;
        run_id: string;
        event_type: string;
      };
      expect(liveEvent.run_id).toBe('run-live-api');
      expect(typeof liveEvent.id).toBe('number');
      expect(liveEvent.seq).toBe(liveEvent.id);

      const abortResponse = await fetch(`${env.baseUrl}/api/runs/abort`, {
        method: 'POST',
      });
      expect(abortResponse.status).toBe(200);
      const aborted = (await abortResponse.json()) as {
        ok: boolean;
        status: string;
        runId?: string;
      };
      expect(aborted.ok).toBe(true);
      expect(aborted.status).toBe('aborted');
      expect(aborted.runId).toBe('run-live-api');

      await client.waitFor(
        (message) =>
          message.type === 'run:status' &&
          message.status === 'aborted' &&
          message.lastResult !== undefined,
        3000,
      );
      const finalStatusResponse = await fetch(
        `${env.baseUrl}/api/runs/status`,
      );
      const finalStatus = (await finalStatusResponse.json()) as {
        status: string;
        activeRunId: string | null;
      };
      expect(finalStatus.status).toBe('aborted');
      expect(finalStatus.activeRunId).toBeNull();

      const eventsResponse = await fetch(
        `${env.baseUrl}/api/runs/run-live-api/events?limit=10`,
      );
      expect(eventsResponse.status).toBe(200);
      const eventsBody = (await eventsResponse.json()) as {
        runId: string;
        events: Array<{ id: number; run_id: string }>;
      };
      expect(eventsBody.runId).toBe('run-live-api');
      expect(eventsBody.events.length).toBeGreaterThanOrEqual(1);
      expect(eventsBody.events[0]?.run_id).toBe('run-live-api');

      const invalidQuery = await fetch(
        `${env.baseUrl}/api/runs/run-live-api/events?limit=0`,
      );
      expect(invalidQuery.status).toBe(400);
    } finally {
      if (client) await client.close();
      env.cleanup();
    }
  });
});
