/**
 * OpenCode HTTP/SSE Worker Adapter (Stage 4C Lane 3, v1.8)
 *
 * Talks to a headless `opencode serve` endpoint using only HTTP + SSE:
 *   POST /session                 -> create a session
 *   POST /session/:id/message     -> submit a turn (JSON or SSE response)
 *   POST /session/:id/abort       -> abort the active turn on interrupt()
 *
 * Per-turn model routing is provider-agnostic: the `<provider>/<model>` spec is
 * split on the FIRST slash so provider ids containing underscores and model
 * ids containing slashes (e.g. `openrouter_b/deepseek/v4.1-flash`) work with
 * any provider configured in OpenCode's `opencode.jsonc` / auth store.
 *
 * Auth headers are read from options or host env and are never echoed into
 * errors or emitted events.
 */

import {
  calculateUsageCost,
  type ModelPricingRecord,
} from '../telemetry/pricing-cache';
import type { SharedRateLimiter } from './rate-limiter';
import type {
  WorkerAdapter,
  WorkerEvent,
  WorkerSessionRequest,
  WorkerTurnRequest,
  WorkerTurnResult,
} from './worker-adapter';

export interface OpenCodeAuthOptions {
  type?: 'bearer' | 'basic';
  token?: string;
  username?: string;
  password?: string;
  /** Pre-built Authorization header value (highest precedence). */
  authorization?: string;
}

export type OpenCodeFetcher = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

export interface OpenCodePricingLike {
  promptPerMillionUsd?: number;
  cachedReadPerMillionUsd?: number;
  completionPerMillionUsd?: number;
  reasoningPerMillionUsd?: number;
  prompt_per_million_usd?: number;
  cached_read_per_million_usd?: number;
  completion_per_million_usd?: number;
  reasoning_per_million_usd?: number;
}

export interface OpenCodeAdapterOptions {
  name?: string;
  /** Base URL of `opencode serve`, e.g. `http://127.0.0.1:4096`. */
  baseUrl?: string;
  auth?: OpenCodeAuthOptions;
  /** Host environment source for optional auth fallback (default process.env). */
  env?: Record<string, string | undefined>;
  /** Injectable fetch implementation for fully offline unit tests. */
  fetcher?: OpenCodeFetcher;
  /** Per-provider shared rate limiters keyed by provider id / alias. */
  rateLimiters?: Record<string, SharedRateLimiter>;
  /** Default rate limiter used when no per-provider limiter matches. */
  rateLimiter?: SharedRateLimiter;
  defaultAgent?: string;
  directory?: string;
  defaultProviderID?: string;
  healthPath?: string;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  pricingByModel?: Record<string, OpenCodePricingLike | ModelPricingRecord>;
  requestTimeoutMs?: number;
}

export interface ParsedOpenCodeModel {
  providerID?: string;
  modelID?: string;
  raw?: string;
}

export interface OpenCodeAdapterContract extends WorkerAdapter {
  ping(): Promise<boolean>;
  getSessionId(): string | null;
}

interface OpenCodeTurnRequest extends WorkerTurnRequest {
  modelID?: string;
  providerID?: string;
  agent?: string;
  directory?: string;
  scopeId?: string;
  laneId?: string;
  sessionId?: string;
  session_id?: string;
  onEvent?: (event: WorkerEvent) => void | Promise<void>;
}

const NORMALIZED_EVENT_TYPES = new Set([
  'thought',
  'read',
  'edit',
  'shell',
  'search',
  'usage',
  'status',
]);

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function sleepWithSignal(
  ms: number,
  signal: AbortSignal,
  customSleep?: (ms: number) => Promise<void>,
): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => finish();
    signal.addEventListener('abort', onAbort, { once: true });
    if (customSleep) {
      Promise.resolve(customSleep(ms)).then(finish, finish);
    } else {
      timer = setTimeout(finish, ms);
    }
  });
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Parse a model spec into `{ providerID, modelID }`.
 * Splits on the first slash only: `openrouter_b/deepseek/v4.1-flash` becomes
 * provider `openrouter_b` and model `deepseek/v4.1-flash`.
 */
export function parseOpenCodeModelSpec(
  spec: string | undefined | null,
  defaultProviderID?: string,
): ParsedOpenCodeModel {
  const raw = typeof spec === 'string' ? spec.trim() : '';
  if (raw === '') {
    return defaultProviderID ? { providerID: defaultProviderID } : {};
  }
  const slash = raw.indexOf('/');
  if (slash > 0 && slash < raw.length - 1) {
    return {
      providerID: raw.slice(0, slash),
      modelID: raw.slice(slash + 1),
      raw,
    };
  }
  return {
    ...(defaultProviderID ? { providerID: defaultProviderID } : {}),
    modelID: raw,
    raw,
  };
}

function parseRetryAfterMs(headers: Headers | undefined): number | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined;
  const retryAfterMs = headers.get('retry-after-ms');
  if (retryAfterMs !== null && retryAfterMs.trim() !== '') {
    const parsed = Number(retryAfterMs.trim());
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  const retryAfter = headers.get('retry-after');
  if (retryAfter === null || retryAfter.trim() === '') return undefined;
  const trimmed = retryAfter.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

function resolveAuthHeader(
  options: OpenCodeAdapterOptions,
  env: Record<string, string | undefined>,
): string | undefined {
  const auth = options.auth;
  if (auth?.authorization && auth.authorization.trim() !== '') {
    return auth.authorization.trim();
  }
  if (auth?.token && auth.token.trim() !== '') {
    return `Bearer ${auth.token.trim()}`;
  }
  if (auth?.password !== undefined && auth.password !== '') {
    const username = auth.username?.trim() || 'opencode';
    const encoded = Buffer.from(`${username}:${auth.password}`, 'utf8').toString(
      'base64',
    );
    return `Basic ${encoded}`;
  }

  const direct =
    env.SORCHE_OPENCODE_AUTH ??
    env.OPENCODE_AUTH ??
    env.OPENCODE_SERVER_AUTH ??
    env.OPENCODE_AUTH_HEADER ??
    env.OPENCODE_SERVER_AUTHORIZATION;
  if (direct && direct.trim() !== '') {
    const value = direct.trim();
    return /^(?:Bearer|Basic)\s+/i.test(value) ? value : `Bearer ${value}`;
  }
  const token =
    env.SORCHE_OPENCODE_TOKEN ??
    env.OPENCODE_SERVER_TOKEN ??
    env.OPENCODE_TOKEN;
  if (token && token.trim() !== '') return `Bearer ${token.trim()}`;
  const password =
    env.SORCHE_OPENCODE_PASSWORD ?? env.OPENCODE_SERVER_PASSWORD;
  if (password !== undefined && password !== '') {
    const username =
      env.SORCHE_OPENCODE_USERNAME ??
      env.OPENCODE_SERVER_USERNAME ??
      'opencode';
    const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString(
      'base64',
    );
    return `Basic ${encoded}`;
  }
  return undefined;
}

function collectSecrets(
  options: OpenCodeAdapterOptions,
  env: Record<string, string | undefined>,
  authHeader: string | undefined,
): string[] {
  const values = new Set<string>();
  const add = (value: string | undefined): void => {
    if (typeof value === 'string' && value.trim().length >= 3) {
      values.add(value.trim());
    }
  };
  add(options.auth?.token);
  add(options.auth?.password);
  add(options.auth?.authorization);
  add(env.SORCHE_OPENCODE_TOKEN);
  add(env.OPENCODE_SERVER_TOKEN);
  add(env.OPENCODE_TOKEN);
  add(env.SORCHE_OPENCODE_PASSWORD);
  add(env.OPENCODE_SERVER_PASSWORD);
  add(env.SORCHE_OPENCODE_AUTH);
  add(env.OPENCODE_AUTH);
  add(env.OPENCODE_SERVER_AUTH);
  add(env.OPENCODE_AUTH_HEADER);
  add(env.OPENCODE_SERVER_AUTHORIZATION);
  if (authHeader) {
    add(authHeader);
    const space = authHeader.indexOf(' ');
    if (space >= 0) add(authHeader.slice(space + 1));
  }
  return [...values];
}

function redactString(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 3 && out.includes(secret)) {
      out = out.split(secret).join('[redacted]');
    }
  }
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]');
  out = out.replace(
    /("?(?:authorization|token|api[_-]?key|password)"?\s*[:=]\s*"?)[^"\s,}]+/gi,
    '$1[redacted]',
  );
  return out;
}

function redactValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') return redactString(value, secrets);
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, secrets));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (/^(?:authorization|token|password|api[_-]?key)$/i.test(key)) {
        out[key] = '[redacted]';
      } else {
        out[key] = redactValue(entry, secrets);
      }
    }
    return out;
  }
  return value;
}

function extractSessionId(payload: unknown): string | undefined {
  if (typeof payload === 'string' && payload.trim() !== '') {
    return payload.trim();
  }
  const obj = asObject(payload);
  if (!obj) return undefined;
  for (const key of ['id', 'sessionId', 'session_id']) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  const nested =
    asObject(obj.session) ??
    asObject(obj.data) ??
    asObject(asObject(obj.data)?.session);
  if (nested) return extractSessionId(nested);
  return undefined;
}

function parseSsePayloads(text: string): unknown[] {
  const payloads: unknown[] = [];
  let eventName: string | undefined;
  let dataLines: string[] = [];
  const dispatch = (): void => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return;
    }
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    const name = eventName;
    eventName = undefined;
    if (raw === '' || raw === '[DONE]') return;
    const parsed = safeJsonParse(raw);
    if (parsed !== undefined) {
      payloads.push(parsed);
    } else if (name) {
      payloads.push({ type: name, data: raw });
    }
  };
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine === '') {
      dispatch();
      continue;
    }
    if (rawLine.startsWith(':')) continue;
    if (rawLine.startsWith('event:')) {
      eventName = rawLine.slice(6).trim();
      continue;
    }
    if (rawLine.startsWith('data:')) {
      const data = rawLine.slice(5).replace(/^ /, '');
      const trimmed = data.trim();
      if (trimmed === '[DONE]') {
        dispatch();
        continue;
      }
      const parsedLine = safeJsonParse(trimmed);
      if (parsedLine !== undefined) {
        // OpenCode emits one complete JSON object per `data:` line. Dispatch
        // immediately so streams that omit blank separators still parse.
        dispatch();
        payloads.push(parsedLine);
      } else {
        dataLines.push(data);
      }
      continue;
    }
    if (rawLine.startsWith('id:') || rawLine.startsWith('retry:')) continue;
    // Tolerate NDJSON payloads without SSE `data:` framing.
    const parsedLine = safeJsonParse(rawLine.trim());
    if (parsedLine !== undefined) payloads.push(parsedLine);
  }
  dispatch();
  return payloads;
}

function looksLikeSse(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith('data:') ||
    trimmed.startsWith('event:') ||
    trimmed.startsWith('id:') ||
    trimmed.includes('\ndata:')
  );
}

function mapToolKind(
  toolName: string,
): 'read' | 'edit' | 'shell' | 'search' | 'status' {
  const normalized = toolName.toLowerCase().replace(/[\s.-]+/g, '_');
  if (/^(read|read_file|file_read|fileread|view|open_file)$/.test(normalized)) {
    return 'read';
  }
  if (
    /^(edit|edit_file|write|write_file|patch|apply_patch|multiedit|create|create_file|replace)$/.test(
      normalized,
    )
  ) {
    return 'edit';
  }
  if (
    /^(bash|shell|terminal|exec|execute|run|run_command|command)$/.test(
      normalized,
    )
  ) {
    return 'shell';
  }
  if (
    /^(grep|glob|search|search_files|find|list|ls|ripgrep|grep_search)$/.test(
      normalized,
    )
  ) {
    return 'search';
  }
  return 'status';
}

export class OpenCodeAdapter implements OpenCodeAdapterContract {
  readonly name: string;
  private readonly options: OpenCodeAdapterOptions;
  private readonly baseUrl: string;
  private readonly fetcher: OpenCodeFetcher;
  private readonly authHeader?: string;
  private readonly secrets: string[];
  private readonly maxRetries: number;
  private sessionId: string | null = null;
  private sessionDirectory: string | undefined;
  private readonly sessions = new Map<string, { directory?: string }>();
  private readonly activeTurns = new Map<
    string,
    { controller: AbortController; interrupted: boolean; directory?: string }
  >();
  private turnCounter = 0;
  private closed = false;

  constructor(options: OpenCodeAdapterOptions = {}) {
    this.options = options;
    this.name = options.name ?? 'opencode';
    const env = options.env ?? (process.env as Record<string, string | undefined>);
    const configuredBaseUrl =
      options.baseUrl ?? env.OPENCODE_SERVER_URL ?? 'http://127.0.0.1:4096';
    this.baseUrl = configuredBaseUrl.replace(/\/+$/, '');
    this.fetcher =
      options.fetcher ??
      ((url, init) => globalThis.fetch(url, init));
    this.authHeader = resolveAuthHeader(options, env);
    this.secrets = collectSecrets(options, env, this.authHeader);
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 2));
  }

  private sanitize(text: string): string {
    return redactString(text, this.secrets);
  }

  private buildHeaders(
    directory?: string,
    agent?: string,
    stream = false,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream, application/json' : 'application/json, text/event-stream',
    };
    if (this.authHeader) headers.Authorization = this.authHeader;
    if (directory && directory.trim() !== '') {
      headers['x-opencode-directory'] = directory.trim();
    }
    if (agent && agent.trim() !== '') {
      headers['x-opencode-agent'] = agent.trim();
    }
    return headers;
  }

  private async safeFetch(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    try {
      return await this.fetcher(url, init);
    } catch (error) {
      if (init.signal?.aborted === true) {
        throw new Error('OpenCode request aborted');
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`OpenCode request failed: ${this.sanitize(message)}`);
    }
  }

  private async readResponseText(response: Response): Promise<string> {
    try {
      if (typeof response.text === 'function') return await response.text();
    } catch {
      // fall through to body reading
    }
    try {
      const body = response.body;
      if (body) return await new Response(body).text();
    } catch {
      // ignore
    }
    return '';
  }

  private getRateLimiter(
    model: ParsedOpenCodeModel,
  ): SharedRateLimiter | undefined {
    const limiters = this.options.rateLimiters ?? {};
    const keys = [
      model.providerID,
      model.raw,
      model.modelID,
      'default',
      '*',
    ].filter((key): key is string => typeof key === 'string' && key !== '');
    for (const key of keys) {
      const limiter = limiters[key];
      if (limiter) return limiter;
    }
    return this.options.rateLimiter;
  }

  private getPricing(
    model: ParsedOpenCodeModel,
  ): ModelPricingRecord | undefined {
    const map = this.options.pricingByModel;
    if (!map) return undefined;
    const keys = [
      model.raw,
      model.providerID && model.modelID
        ? `${model.providerID}/${model.modelID}`
        : undefined,
      model.modelID,
      model.providerID,
    ].filter((key): key is string => typeof key === 'string' && key !== '');
    for (const key of keys) {
      const raw = map[key];
      if (!raw) continue;
      const record = raw as OpenCodePricingLike & Partial<ModelPricingRecord>;
      const prompt = record.promptPerMillionUsd ?? record.prompt_per_million_usd;
      const completion =
        record.completionPerMillionUsd ?? record.completion_per_million_usd;
      if (prompt === undefined || completion === undefined) continue;
      return {
        modelId: record.modelId ?? model.raw ?? model.modelID ?? key,
        promptPerMillionUsd: prompt,
        cachedReadPerMillionUsd:
          record.cachedReadPerMillionUsd ??
          record.cached_read_per_million_usd ??
          prompt,
        completionPerMillionUsd: completion,
        reasoningPerMillionUsd:
          record.reasoningPerMillionUsd ?? record.reasoning_per_million_usd,
        fetchedAt: record.fetchedAt ?? new Date().toISOString(),
      };
    }
    return undefined;
  }

  private resolveTurnModel(request: OpenCodeTurnRequest): ParsedOpenCodeModel {
    const explicitProvider =
      typeof request.providerID === 'string' && request.providerID.trim() !== ''
        ? request.providerID.trim()
        : undefined;
    const explicitModel =
      typeof request.modelID === 'string' && request.modelID.trim() !== ''
        ? request.modelID.trim()
        : undefined;
    if (explicitProvider || explicitModel) {
      return {
        ...(explicitProvider ? { providerID: explicitProvider } : {}),
        ...(explicitModel ? { modelID: explicitModel } : {}),
        raw: request.model,
      };
    }
    const modelValue = request.model;
    if (modelValue && typeof modelValue === 'object') {
      const obj = modelValue as Record<string, unknown>;
      const providerID =
        asString(obj.providerID) ?? asString(obj.provider_id);
      const modelID =
        asString(obj.modelID) ?? asString(obj.model_id) ?? asString(obj.id);
      return {
        ...(providerID ? { providerID } : {}),
        ...(modelID ? { modelID } : {}),
      };
    }
    return parseOpenCodeModelSpec(
      typeof modelValue === 'string' ? modelValue : undefined,
      this.options.defaultProviderID,
    );
  }

  private async createSession(
    directory: string | undefined,
    title?: string,
  ): Promise<string> {
    const body: Record<string, unknown> = {};
    if (title) body.title = `sorche ${title}`;
    const response = await this.safeFetch(`${this.baseUrl}/session`, {
      method: 'POST',
      headers: this.buildHeaders(directory),
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const text = this.sanitize((await this.readResponseText(response)).slice(0, 300));
      throw new Error(
        `OpenCode session creation failed: HTTP ${response.status}${
          text ? `: ${text}` : ''
        }`,
      );
    }
    const text = await this.readResponseText(response);
    const payload = safeJsonParse(text) ?? text;
    const sessionId = extractSessionId(payload);
    if (!sessionId) {
      throw new Error('OpenCode session creation response missing session id');
    }
    this.sessions.set(sessionId, directory !== undefined ? { directory } : {});
    return sessionId;
  }

  async startSession(request: WorkerSessionRequest = {}): Promise<void> {
    if (this.closed) {
      throw new Error(`OpenCodeAdapter "${this.name}" is closed`);
    }
    const directory =
      asString(request.directory) ?? this.options.directory;
    const explicitSessionId =
      asString(request.sessionId) ?? asString(request.session_id);
    if (explicitSessionId && explicitSessionId.trim() !== '') {
      const sessionId = explicitSessionId.trim();
      this.sessionId = sessionId;
      this.sessionDirectory = directory;
      this.sessions.set(sessionId, directory !== undefined ? { directory } : {});
      return;
    }
    const title = asString(request.title) ?? asString(request.nodeId);
    const sessionId = await this.createSession(directory, title);
    this.sessionId = sessionId;
    this.sessionDirectory = directory;
  }

  private buildMessageBody(
    prompt: string,
    model: ParsedOpenCodeModel,
    agent?: string,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      parts: [{ type: 'text', text: prompt }],
    };
    if (model.providerID || model.modelID) {
      body.model = {
        ...(model.providerID ? { providerID: model.providerID } : {}),
        ...(model.modelID ? { modelID: model.modelID } : {}),
      };
    }
    if (agent && agent.trim() !== '') body.agent = agent.trim();
    return body;
  }

  private interruptedResult(events: WorkerEvent[]): WorkerTurnResult {
    const statusEvent: WorkerEvent = {
      type: 'status',
      timestamp: new Date().toISOString(),
      payload: { status: 'interrupted' },
    };
    return {
      ok: false,
      status: 'interrupted',
      interrupted: true,
      events: [...events, statusEvent],
    };
  }

  async runTurn(request: WorkerTurnRequest): Promise<WorkerTurnResult> {
    if (this.closed) {
      throw new Error(`OpenCodeAdapter "${this.name}" is closed`);
    }
    const turnRequest = request as OpenCodeTurnRequest;
    let sessionId =
      asString(turnRequest.sessionId) ??
      asString(turnRequest.session_id) ??
      this.sessionId;
    if (!sessionId) {
      const createdDirectory =
        turnRequest.directory ?? this.options.directory;
      sessionId = await this.createSession(
        createdDirectory,
        asString(request.nodeId) ?? asString(request.runId),
      );
      this.sessionId = sessionId;
      this.sessionDirectory = createdDirectory;
    }
    if (!sessionId) {
      return {
        ok: false,
        status: 'error',
        error: 'OpenCode session was not initialized',
        events: [],
      };
    }
    this.sessionId = sessionId;
    if (!this.sessions.has(sessionId)) {
      const knownDirectory = this.sessionDirectory ?? this.options.directory;
      this.sessions.set(
        sessionId,
        knownDirectory !== undefined ? { directory: knownDirectory } : {},
      );
    }

    const model = this.resolveTurnModel(turnRequest);
    const directory =
      turnRequest.directory ??
      this.options.directory ??
      request.worktreePath ??
      this.sessions.get(sessionId)?.directory ??
      this.sessionDirectory;
    const agent = turnRequest.agent ?? this.options.defaultAgent;
    const prompt =
      typeof request.prompt === 'string'
        ? request.prompt
        : request.cacheSafePrompt?.fullPrompt ?? '';
    const prefixHash =
      request.cacheSafePrompt?.cachePrefixHash ??
      request.cacheSafePrompt?.staticPrefixHash ??
      String(request.nodeId ?? request.runId ?? 'turn');
    const laneId = String(
      turnRequest.laneId ??
        turnRequest.scopeId ??
        request.nodeId ??
        request.runId ??
        'lane',
    );
    const limiter = this.getRateLimiter(model);
    const body = JSON.stringify(this.buildMessageBody(prompt, model, agent));
    const messageUrl = `${this.baseUrl}/session/${encodeURIComponent(
      sessionId,
    )}/message`;

    const turnKey =
      sessionId.trim() !== '' ? sessionId : `turn:${++this.turnCounter}`;
    const controller = new AbortController();
    const turnState: {
      controller: AbortController;
      interrupted: boolean;
      directory?: string;
    } = {
      controller,
      interrupted: false,
      ...(directory !== undefined ? { directory } : {}),
    };
    this.activeTurns.set(turnKey, turnState);
    const isAborted = (): boolean =>
      turnState.interrupted || controller.signal.aborted;
    const externalSignal = request.signal;
    const onExternalAbort = (): void => {
      turnState.interrupted = true;
      controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const events: WorkerEvent[] = [];
    const emit = async (event: WorkerEvent): Promise<void> => {
      const safeEvent: WorkerEvent = {
        ...event,
        ...(event.payload !== undefined
          ? {
              payload: redactValue(event.payload, this.secrets) as Record<
                string,
                unknown
              >,
            }
          : {}),
      };
      events.push(safeEvent);
      if (turnRequest.onEvent) {
        await turnRequest.onEvent(safeEvent);
      }
    };
    let output = '';
    try {
      if (isAborted()) {
        return this.interruptedResult(events);
      }

      let response: Response | undefined;
      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        if (isAborted()) {
          return this.interruptedResult(events);
        }
        if (limiter) {
          await raceWithAbort(
            limiter.acquire({
              modelId: model.modelID ?? model.raw ?? 'default',
              prefixHash,
              laneId,
            }),
            controller.signal,
          );
        }
        if (isAborted()) {
          return this.interruptedResult(events);
        }
        let current: Response;
        try {
          current = await this.safeFetch(messageUrl, {
            method: 'POST',
            headers: this.buildHeaders(directory, agent, true),
            body,
            signal: controller.signal,
          });
        } catch (error) {
          if (isAborted()) {
            return this.interruptedResult(events);
          }
          const message = error instanceof Error ? error.message : String(error);
          if (attempt < this.maxRetries) {
            const delay = Math.min(1000 * 2 ** attempt, 8000);
            if (delay > 0) {
              await sleepWithSignal(delay, controller.signal, this.options.sleep);
            }
            if (isAborted()) return this.interruptedResult(events);
            continue;
          }
          return {
            ok: false,
            status: 'error',
            error: this.sanitize(message),
            events,
          };
        }

        if (current.status === 429) {
          const retryAfterMs = parseRetryAfterMs(current.headers);
          try {
            void current.body?.cancel().catch(() => {});
          } catch {
            // ignore body cancel errors
          }
          if (limiter) {
            limiter.recordRateLimit(retryAfterMs);
          } else {
            const delay =
              retryAfterMs ?? Math.min(1000 * 2 ** attempt, 8000);
            if (delay > 0) {
              await sleepWithSignal(delay, controller.signal, this.options.sleep);
            }
          }
          if (isAborted()) return this.interruptedResult(events);
          if (attempt >= this.maxRetries) {
            return {
              ok: false,
              status: 'error',
              error: 'OpenCode HTTP 429 rate limited',
              events,
            };
          }
          continue;
        }

        if (!current.ok) {
          const text = this.sanitize(
            (await this.readResponseText(current)).slice(0, 300),
          );
          return {
            ok: false,
            status: 'error',
            error: `OpenCode HTTP ${current.status}${text ? `: ${text}` : ''}`,
            events,
          };
        }

        limiter?.resetBackoff();
        response = current;
        break;
      }

      if (!response) {
        return {
          ok: false,
          status: 'error',
          error: 'OpenCode request failed after retries',
          events,
        };
      }
      if (isAborted()) {
        return this.interruptedResult(events);
      }

      const contentType =
        typeof response.headers?.get === 'function'
          ? response.headers.get('content-type') ?? ''
          : '';
      const isSse = contentType.includes('text/event-stream');
      if (isSse && response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let abortedDuringStream = false;
        const cancelReader = (): void => {
          try {
            void reader.cancel().catch(() => {});
          } catch {
            // ignore
          }
        };
        const onAbortCancel = (): void => cancelReader();
        if (controller.signal.aborted) cancelReader();
        else controller.signal.addEventListener('abort', onAbortCancel, { once: true });

        let remainder = '';
        let currentEventName: string | undefined;
        let dataLines: string[] = [];
        const emitPayload = async (payload: unknown): Promise<void> => {
          const translated = this.translatePayloads([payload], model);
          output += translated.output;
          for (const event of translated.events) {
            await emit(event);
            if (isAborted()) {
              abortedDuringStream = true;
              return;
            }
          }
        };
        const dispatchSse = async (): Promise<void> => {
          if (dataLines.length === 0) {
            currentEventName = undefined;
            return;
          }
          const raw = dataLines.join('\n').trim();
          dataLines = [];
          const name = currentEventName;
          currentEventName = undefined;
          if (raw === '' || raw === '[DONE]') return;
          const parsed = safeJsonParse(raw);
          if (parsed !== undefined) await emitPayload(parsed);
          else if (name) await emitPayload({ type: name, data: raw });
        };
        const processSseLine = async (rawLine: string): Promise<void> => {
          if (abortedDuringStream || isAborted()) return;
          if (rawLine === '') {
            await dispatchSse();
            return;
          }
          if (rawLine.startsWith(':')) return;
          if (rawLine.startsWith('event:')) {
            currentEventName = rawLine.slice(6).trim();
            return;
          }
          if (rawLine.startsWith('data:')) {
            const data = rawLine.slice(5).replace(/^ /, '');
            const trimmed = data.trim();
            if (trimmed === '[DONE]') {
              await dispatchSse();
              return;
            }
            const parsedLine = safeJsonParse(trimmed);
            if (parsedLine !== undefined) {
              await dispatchSse();
              if (abortedDuringStream || isAborted()) return;
              await emitPayload(parsedLine);
            } else {
              dataLines.push(data);
            }
            return;
          }
          if (rawLine.startsWith('id:') || rawLine.startsWith('retry:')) return;
          const parsedLine = safeJsonParse(rawLine.trim());
          if (parsedLine !== undefined) await emitPayload(parsedLine);
        };
        const feedSse = async (text: string, flush = false): Promise<void> => {
          remainder += text;
          let newlineIndex = remainder.indexOf('\n');
          while (newlineIndex >= 0) {
            let line = remainder.slice(0, newlineIndex);
            remainder = remainder.slice(newlineIndex + 1);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            await processSseLine(line);
            if (abortedDuringStream || isAborted()) return;
            newlineIndex = remainder.indexOf('\n');
          }
          if (flush && remainder !== '') {
            let line = remainder;
            remainder = '';
            if (line.endsWith('\r')) line = line.slice(0, -1);
            await processSseLine(line);
          }
        };

        try {
          for (;;) {
            if (isAborted()) {
              cancelReader();
              abortedDuringStream = true;
              break;
            }
            const chunk = await reader.read();
            if (isAborted()) {
              cancelReader();
              abortedDuringStream = true;
              break;
            }
            if (chunk.done) break;
            if (chunk.value) {
              const textChunk = decoder.decode(chunk.value, { stream: true });
              if (textChunk !== '') await feedSse(textChunk);
            }
            if (abortedDuringStream || isAborted()) {
              cancelReader();
              abortedDuringStream = true;
              break;
            }
          }
          if (!abortedDuringStream && !isAborted()) {
            const tail = decoder.decode();
            if (tail !== '') await feedSse(tail);
            await feedSse('', true);
            if (isAborted()) {
              cancelReader();
              abortedDuringStream = true;
            }
          }
        } catch (error) {
          cancelReader();
          if (isAborted()) return this.interruptedResult(events);
          const message = error instanceof Error ? error.message : String(error);
          return {
            ok: false,
            status: 'error',
            error: this.sanitize(message),
            events,
          };
        } finally {
          controller.signal.removeEventListener('abort', onAbortCancel);
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
        }
        if (abortedDuringStream || isAborted()) {
          cancelReader();
          return this.interruptedResult(events);
        }
      } else {
        const text = await this.readResponseText(response);
        if (isAborted()) return this.interruptedResult(events);
        let payloads: unknown[];
        if (isSse || looksLikeSse(text)) {
          payloads = parseSsePayloads(text);
        } else {
          const parsed = safeJsonParse(text);
          if (parsed !== undefined) {
            payloads = [parsed];
          } else if (text.trim() !== '') {
            payloads = parseSsePayloads(text);
          } else {
            payloads = [];
          }
        }
        const translated = this.translatePayloads(payloads, model);
        output += translated.output;
        for (const event of translated.events) {
          await emit(event);
          if (isAborted()) return this.interruptedResult(events);
        }
      }
      await emit({
        type: 'status',
        timestamp: new Date().toISOString(),
        payload: {
          status: 'completed',
          ...(model.providerID ? { providerID: model.providerID } : {}),
          ...(model.modelID ? { modelID: model.modelID } : {}),
        },
      });
      if (isAborted()) {
        return this.interruptedResult(events);
      }
      return {
        ok: true,
        status: 'completed',
        events,
        ...(output !== '' ? { output } : {}),
      };
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      if (this.activeTurns.get(turnKey) === turnState) {
        this.activeTurns.delete(turnKey);
      }
    }
  }

  private translatePayloads(
    payloads: unknown[],
    model: ParsedOpenCodeModel,
  ): { events: WorkerEvent[]; output: string } {
    const events: WorkerEvent[] = [];
    let output = '';
    let lastUsageKey = '';
    const pricing = this.getPricing(model);

    const pushEvent = (
      type: string,
      payload: Record<string, unknown>,
    ): void => {
      events.push({
        type,
        timestamp: new Date().toISOString(),
        payload,
      });
    };

    const extractUsage = (
      source: Record<string, unknown>,
      force = false,
    ): void => {
      const tokensRaw =
        asObject(source.tokens) ??
        asObject(source.usage) ??
        asObject(source.tokenUsage) ??
        asObject(source.token_usage);
      const directUsage =
        tokensRaw !== undefined
          ? tokensRaw
          : source.prompt_tokens !== undefined ||
              source.promptTokens !== undefined ||
              source.input_tokens !== undefined ||
              source.completion_tokens !== undefined ||
              source.output_tokens !== undefined
            ? source
            : undefined;
      const hasCost =
        source.cost !== undefined ||
        source.estimated_cost_usd !== undefined ||
        source.cost_usd !== undefined ||
        source.total_cost !== undefined ||
        source.estimatedCostUsd !== undefined;
      if (!directUsage && !hasCost && !force) return;
      const usageSource = directUsage ?? {};
      const promptTokens =
        asNumber(
          usageSource.input ??
            usageSource.prompt_tokens ??
            usageSource.promptTokens ??
            usageSource.input_tokens ??
            source.prompt_tokens ??
            source.promptTokens,
        ) ?? 0;
      const cacheObj = asObject(usageSource.cache);
      const cachedTokens = Math.min(
        promptTokens,
        asNumber(
          cacheObj?.read ??
            usageSource.cached_tokens ??
            usageSource.cachedTokens ??
            usageSource.cache_read_input_tokens ??
            source.cached_tokens,
        ) ?? 0,
      );
      const completionTokens =
        asNumber(
          usageSource.output ??
            usageSource.completion_tokens ??
            usageSource.completionTokens ??
            usageSource.output_tokens ??
            source.completion_tokens ??
            source.completionTokens,
        ) ?? 0;
      const reasoningTokens =
        asNumber(
          usageSource.reasoning ??
            usageSource.reasoning_tokens ??
            usageSource.reasoningTokens ??
            source.reasoning_tokens,
        ) ?? 0;
      let estimatedCost = asNumber(
        source.estimated_cost_usd ??
          source.estimatedCostUsd ??
          source.cost_usd ??
          source.cost ??
          source.total_cost,
      );
      if (estimatedCost === undefined && pricing) {
        const computed = calculateUsageCost(
          {
            prompt_tokens: promptTokens,
            cached_tokens: cachedTokens,
            completion_tokens: completionTokens,
            reasoning_tokens: reasoningTokens,
          },
          pricing,
        );
        estimatedCost = computed.estimated_cost_usd;
      }
      const payload: Record<string, unknown> = {
        prompt_tokens: promptTokens,
        cached_tokens: cachedTokens,
        uncached_tokens: Math.max(0, promptTokens - cachedTokens),
        completion_tokens: completionTokens,
        reasoning_tokens: reasoningTokens,
        cache_hit_ratio:
          promptTokens > 0 ? cachedTokens / promptTokens : 0,
        estimated_cost_usd: estimatedCost ?? 0,
        ...(model.providerID ? { providerID: model.providerID } : {}),
        ...(model.modelID ? { modelID: model.modelID } : {}),
      };
      const key = JSON.stringify(payload);
      if (key === lastUsageKey) return;
      lastUsageKey = key;
      pushEvent('usage', payload);
    };

    const pushThought = (
      text: string,
      kind?: string,
    ): void => {
      if (text === '') return;
      output += text;
      pushEvent('thought', {
        text,
        ...(kind !== undefined ? { kind } : {}),
      });
    };

    const pushStatus = (
      status: string,
      extra: Record<string, unknown> = {},
    ): void => {
      pushEvent('status', { status, ...extra });
    };

    const translatePart = (value: unknown): void => {
      const part = asObject(value);
      if (!part) return;
      const type = asString(part.type)?.toLowerCase() ?? '';
      if (
        type === 'text' ||
        type === 'reasoning' ||
        type === 'thinking' ||
        type === 'thought' ||
        type === 'redacted_thinking'
      ) {
        const text =
          asString(part.text) ??
          asString(part.content) ??
          asString(part.thinking) ??
          '';
        if (text !== '') pushThought(text, type === 'text' ? undefined : type);
        if (part.tokens !== undefined || part.cost !== undefined) {
          extractUsage(part, true);
        }
        return;
      }
      if (
        type === 'tool' ||
        type === 'tool-call' ||
        type === 'tool_use' ||
        type === 'tool_call' ||
        type === 'tool-invocation' ||
        part.tool !== undefined ||
        (part.name !== undefined && part.state !== undefined)
      ) {
        const functionObj = asObject(part.function);
        const toolName =
          asString(part.tool) ??
          asString(part.toolName) ??
          asString(part.name) ??
          asString(functionObj?.name) ??
          '';
        if (toolName === '') return;
        const state = asObject(part.state) ?? {};
        const input =
          asObject(state.input) ??
          asObject(part.input) ??
          asObject(part.args) ??
          asObject(part.arguments) ??
          asObject(functionObj?.arguments) ??
          {};
        const outputText =
          asString(state.output) ??
          asString(state.result) ??
          asString(part.output) ??
          asString(part.result);
        const status = asString(state.status) ?? asString(part.status) ?? '';
        const metadata = asObject(state.metadata) ?? {};
        const exitCode =
          asNumber(metadata.exit) ??
          asNumber(metadata.exitCode) ??
          asNumber(metadata.exit_code) ??
          asNumber(part.exitCode);
        const kind = mapToolKind(toolName);
        const basePayload: Record<string, unknown> = {
          tool: toolName,
          ...(status !== '' ? { status } : {}),
        };
        if (kind === 'read') {
          pushEvent('read', {
            ...basePayload,
            path:
              asString(input.filePath) ??
              asString(input.filepath) ??
              asString(input.path) ??
              asString(input.file) ??
              asString(part.filePath) ??
              '',
            ...(outputText !== undefined ? { output: outputText } : {}),
          });
          return;
        }
        if (kind === 'edit') {
          pushEvent('edit', {
            ...basePayload,
            path:
              asString(input.filePath) ??
              asString(input.filepath) ??
              asString(input.path) ??
              asString(input.file) ??
              asString(part.filePath) ??
              '',
            ...(asString(input.diff) !== undefined
              ? { diff: asString(input.diff) }
              : {}),
            ...(outputText !== undefined ? { output: outputText } : {}),
          });
          return;
        }
        if (kind === 'shell') {
          pushEvent('shell', {
            ...basePayload,
            command:
              asString(input.command) ??
              asString(input.cmd) ??
              asString(input.script) ??
              '',
            ...(outputText !== undefined ? { output: outputText } : {}),
            ...(exitCode !== undefined ? { exitCode } : {}),
          });
          return;
        }
        if (kind === 'search') {
          pushEvent('search', {
            ...basePayload,
            query:
              asString(input.pattern) ??
              asString(input.query) ??
              asString(input.regex) ??
              asString(input.glob) ??
              asString(input.path) ??
              '',
            ...(asString(input.path) !== undefined
              ? { path: asString(input.path) }
              : {}),
            ...(outputText !== undefined ? { output: outputText } : {}),
          });
          return;
        }
        pushStatus('tool', {
          ...basePayload,
          ...(outputText !== undefined ? { output: outputText } : {}),
        });
        return;
      }
      if (
        type === 'step-finish' ||
        type === 'step_finish' ||
        type === 'usage' ||
        part.tokens !== undefined ||
        part.cost !== undefined
      ) {
        extractUsage(part, true);
        return;
      }
      if (type === 'error') {
        const errorText =
          asString(part.error) ??
          asString(part.message) ??
          asString(asObject(part.error)?.message) ??
          'error';
        pushStatus('error', { error: this.sanitize(errorText) });
      }
    };

    const translateInfo = (info: Record<string, unknown>): void => {
      const error = info.error;
      if (error !== undefined && error !== null) {
        const message =
          asString(error) ??
          asString(asObject(error)?.message) ??
          asString(asObject(error)?.data) ??
          'error';
        pushStatus('error', { error: this.sanitize(message) });
      }
      if (Array.isArray(info.parts)) {
        for (const part of info.parts) translatePart(part);
      }
      if (
        info.tokens !== undefined ||
        info.usage !== undefined ||
        info.cost !== undefined ||
        info.estimated_cost_usd !== undefined
      ) {
        extractUsage(info);
      }
    };

    const translateMessage = (message: Record<string, unknown>): void => {
      if (Array.isArray(message.parts)) {
        for (const part of message.parts) translatePart(part);
      }
      const info =
        asObject(message.info) ??
        asObject(message.message) ??
        message;
      translateInfo(info);
      if (typeof message.role === 'string' && message.role === 'assistant' && typeof message.output === 'string') {
        output += message.output;
      }
    };

    const processPayload = (raw: unknown, depth = 0): void => {
      if (depth > 8 || raw === null || raw === undefined) return;
      if (Array.isArray(raw)) {
        for (const item of raw) processPayload(item, depth + 1);
        return;
      }
      const obj = asObject(raw);
      if (!obj) return;
      const rawType = asString(obj.type) ?? '';

      if (rawType === 'usage') {
        const payloadSource = asObject(obj.payload) ?? obj;
        extractUsage(payloadSource, true);
        return;
      }
      if (NORMALIZED_EVENT_TYPES.has(rawType)) {
        const payload = asObject(obj.payload) ?? {};
        const timestamp = asString(obj.timestamp) ?? new Date().toISOString();
        events.push({ type: rawType, timestamp, payload });
        if (rawType === 'thought') {
          const text = asString(payload.text);
          if (text) output += text;
        }
        return;
      }
      if (Array.isArray(obj.events)) {
        for (const item of obj.events) processPayload(item, depth + 1);
        return;
      }
      if (Array.isArray(obj.data) && !asObject(obj.info) && !Array.isArray(obj.parts)) {
        for (const item of obj.data) processPayload(item, depth + 1);
        return;
      }
      if (Array.isArray(obj.parts) || asObject(obj.info) || asObject(obj.message)) {
        translateMessage(obj);
        return;
      }
      if (
        rawType === 'message.part.updated' ||
        rawType === 'message.part.created' ||
        rawType === 'message.part.removed' ||
        rawType === 'part.updated' ||
        rawType === 'message.part.delta'
      ) {
        const props = asObject(obj.properties) ?? obj;
        if (rawType === 'message.part.delta' && asString(props.delta) !== undefined) {
          pushThought(asString(props.delta) ?? '');
          return;
        }
        const part = props.part ?? obj.part ?? props;
        translatePart(part);
        return;
      }
      if (
        rawType === 'message.updated' ||
        rawType === 'message.created' ||
        rawType === 'message.completed' ||
        rawType === 'message.finished'
      ) {
        const props = asObject(obj.properties) ?? obj;
        const info =
          asObject(props.info) ??
          asObject(props.message) ??
          props;
        translateInfo(info);
        if (Array.isArray(props.parts)) {
          for (const part of props.parts) translatePart(part);
        }
        return;
      }
      if (rawType.startsWith('session.')) {
        const props = asObject(obj.properties) ?? obj;
        if (rawType === 'session.error') {
          const error = props.error ?? obj.error;
          const message =
            asString(error) ??
            asString(asObject(error)?.message) ??
            asString(asObject(error)?.data) ??
            'error';
          pushStatus('error', { error: this.sanitize(message) });
        } else {
          const statusObj = asObject(props.status);
          const statusText =
            asString(statusObj?.type) ??
            asString(props.status) ??
            (rawType === 'session.idle' ? 'idle' : rawType.slice(8));
          pushStatus(statusText);
        }
        return;
      }
      if (rawType === 'message.part.delta' && asString(obj.delta) !== undefined) {
        pushThought(asString(obj.delta) ?? '');
        return;
      }
      if (
        rawType === 'text' ||
        rawType === 'reasoning' ||
        rawType === 'thinking' ||
        rawType === 'thought' ||
        rawType === 'tool' ||
        rawType === 'tool-call' ||
        rawType === 'tool_use' ||
        rawType === 'tool_call' ||
        rawType === 'step-finish' ||
        rawType === 'step_finish' ||
        rawType === 'file' ||
        rawType === 'error' ||
        obj.tool !== undefined ||
        obj.part !== undefined
      ) {
        if (obj.part !== undefined && rawType === '') {
          translatePart(obj.part);
        } else {
          translatePart(obj);
        }
        return;
      }
      if (asObject(obj.payload) !== undefined) {
        processPayload(obj.payload, depth + 1);
        return;
      }
      if (obj.usage !== undefined || obj.tokens !== undefined || obj.cost !== undefined) {
        extractUsage(obj);
      }
      if (obj.error !== undefined) {
        const message =
          asString(obj.error) ??
          asString(asObject(obj.error)?.message) ??
          'error';
        pushStatus('error', { error: this.sanitize(message) });
      }
      if (typeof obj.output === 'string') {
        output += obj.output;
      }
    };

    for (const payload of payloads) processPayload(payload);
    return { events, output };
  }

  async interrupt(sessionId?: string): Promise<void> {
    const targets: string[] = [];
    const statesToAbort: Array<{
      controller: AbortController;
      interrupted: boolean;
    }> = [];
    if (typeof sessionId === 'string' && sessionId.trim() !== '') {
      const target = sessionId.trim();
      const state = this.activeTurns.get(target);
      if (state) {
        state.interrupted = true;
        statesToAbort.push(state);
      }
      targets.push(target);
    } else if (this.activeTurns.size > 0) {
      for (const [key, state] of this.activeTurns) {
        state.interrupted = true;
        statesToAbort.push(state);
        if (!key.startsWith('turn:')) targets.push(key);
      }
    } else if (this.sessionId) {
      targets.push(this.sessionId);
    }

    // Abort local controllers FIRST so reads/fetches unblock immediately.
    for (const state of statesToAbort) {
      try {
        state.controller.abort();
      } catch {
        // ignore
      }
    }

    // Then send best-effort abort requests with a short timeout.
    await Promise.allSettled(
      [...new Set(targets)].map(async (targetSessionId) => {
        try {
          const directory =
            this.activeTurns.get(targetSessionId)?.directory ??
            this.sessions.get(targetSessionId)?.directory ??
            this.options.directory;
          await this.fetcher(
            `${this.baseUrl}/session/${encodeURIComponent(targetSessionId)}/abort`,
            {
              method: 'POST',
              headers: this.buildHeaders(directory),
              body: JSON.stringify({}),
              signal: AbortSignal.timeout(3000),
            },
          );
        } catch {
          // Interrupt is best-effort: the lane is fenced/reclaimed regardless.
        }
      }),
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const state of this.activeTurns.values()) {
      state.interrupted = true;
      try {
        state.controller.abort();
      } catch {
        // ignore
      }
    }
  }

  async ping(): Promise<boolean> {
    const paths = this.options.healthPath
      ? [this.options.healthPath]
      : ['/global/health', '/health'];
    for (const path of paths) {
      const normalized = path.startsWith('/') ? path : `/${path}`;
      try {
        const response = await this.fetcher(
          `${this.baseUrl}${normalized}`,
          {
            method: 'GET',
            headers: this.buildHeaders(this.options.directory),
          },
        );
        if (response.ok) return true;
      } catch {
        // try the next candidate health path
      }
    }
    return false;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }
}

export const HttpOpenCodeAdapter = OpenCodeAdapter;

export function createOpenCodeAdapter(
  options: OpenCodeAdapterOptions = {},
): OpenCodeAdapter {
  return new OpenCodeAdapter(options);
}
