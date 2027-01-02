/**
 * Provider-Agnostic OpenAI-Compatible HTTP + Sandboxed Tool-Loop Worker Adapter
 * (Stage 4C Lane 2)
 *
 * Talks to any OpenAI-compatible `/chat/completions` endpoint (OpenRouter,
 * DeepSeek, NVIDIA NIM, Groq, llama.cpp, Ollama, ...) through a named provider
 * registry, enforces the 3-slot cache-safe prompt order, executes a strict
 * built-in tool set inside the injected `SandboxDriver` (`bwrap`), and honours
 * per-provider rate limits, HTTP 429 retries, and prompt abort signals.
 *
 * Security invariants:
 *  - API keys are resolved from host env vars or explicit overrides, sent only
 *    in the Authorization header, and never appear in errors, events, or tool
 *    outputs;
 *  - sandboxed shell calls are routed exclusively through `SandboxDriver`
 *    (`--clearenv`, minimal env allowlist) and never receive provider secrets;
 *  - file tools validate every target with `resolveContainedPath` plus the
 *    path policy (denied patterns, activeScope RW containment, human-only).
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  isPathDenied,
  resolveMountPolicy,
  type ResolvedMountPolicy,
  type SandboxRole,
} from '../sandbox/path-policy';
import {
  createSandboxDriver,
  type SandboxConfig,
  type SandboxDriver,
} from '../sandbox/shell-sandbox';
import {
  calculateUsageCost,
  type ModelPricingRecord,
  type UsageTokens,
} from '../telemetry/pricing-cache';
import { resolveContainedPath } from '../shared/safe-path';
import type { SharedRateLimiter } from './rate-limiter';
import type {
  CacheSafePrompt,
  WorkerAdapter,
  WorkerEvent,
  WorkerSessionRequest,
  WorkerTurnRequest,
  WorkerTurnResult,
} from './worker-adapter';

export const DEFAULT_MAX_TOOL_TURNS = 12;
export const DEFAULT_MAX_HTTP_RETRIES = 3;
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
export const READ_FILE_OUTPUT_CAP_BYTES = 64 * 1024;
export const MAX_READ_FILE_BYTES = 2 * 1024 * 1024;
const HUMAN_ONLY_WRITE_CHECK_BYTES = 64 * 1024;

const DEFAULT_DENIED_READ_PATTERNS = [
  '.env*',
  'ROADMAP.md',
  'runs/**',
  'workspace/runs/**',
  '.sorche/runs/**',
  'sorche.db*',
];

const WRITE_PROTECTED_PATTERNS = [
  'PROGRESS.md',
  'docs/PROGRESS.md',
  'workspace/governance/docs/PROGRESS.md',
];

const EXECUTOR_WRITE_DENIED_PATTERNS = [
  'tests',
  'tests/**',
  'docs/brief',
  'docs/brief/**',
];

export type CacheControlMode = 'anthropic_breakpoints' | 'implicit' | 'none';

export interface ProviderEndpointConfig {
  id: string;
  /** Provider API root, e.g. `https://openrouter.ai/api/v1` or `http://127.0.0.1:8080/v1`. */
  baseUrl: string;
  /** Host env var holding the API key (optional for local endpoints). */
  apiKeyEnv?: string;
  /** Direct key override (tests); takes precedence over `apiKeyEnv`. */
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  /** Header name used to carry the stable per-lane session id (e.g. OpenCode Go). */
  sessionHeader?: string;
  cacheControlMode?: CacheControlMode;
  rateLimiter?: SharedRateLimiter;
}

export type ProviderRegistry =
  | Record<string, ProviderEndpointConfig>
  | Map<string, ProviderEndpointConfig>;

export interface ResolvedProviderEndpoint {
  providerId: string;
  provider: ProviderEndpointConfig;
  modelId: string;
  apiKey?: string;
}

export type OpenAICompatFetcher = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<Response>;

export interface OpenAICompatAdapterOptions {
  name?: string;
  providers: ProviderRegistry;
  defaultProviderId?: string;
  /** Default model reference when `runTurn` does not supply one. */
  model?: string;
  sandboxConfig: SandboxConfig;
  sandboxDriver?: SandboxDriver;
  projectRoot?: string;
  worktreeRoot?: string;
  activeScope?: string | string[];
  role?: SandboxRole;
  /** Extra denied path patterns merged with the policy defaults. */
  deniedPatterns?: string[];
  /** Extra `[human-only]` path patterns (never readable/writable). */
  humanOnlyPaths?: string[];
  maxToolTurns?: number;
  maxHttpRetries?: number;
  /** Per-HTTP-attempt timeout in milliseconds (default 120s). */
  requestTimeoutMs?: number;
  fetcher?: OpenAICompatFetcher;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Pricing records keyed by `providerId/modelId`, `modelId`, or full ref. */
  pricing?: Record<string, ModelPricingRecord>;
  /** Environment map for API key resolution (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  onEvent?: (event: WorkerEvent) => void;
  temperature?: number;
  maxTokens?: number;
}

export interface CacheControlMarker {
  type: 'ephemeral';
}

export interface TextContentBlock {
  type: 'text';
  text: string;
  cache_control?: CacheControlMarker;
}

export type ChatMessageContent = string | TextContentBlock[] | null;

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: ChatMessageContent;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface OpenAICompatUsagePayload {
  prompt_tokens: number;
  cached_tokens: number;
  uncached_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  cache_hit_ratio: number;
  estimated_cost_usd: number;
  providerId: string;
  modelId: string;
  staticPrefixHash: string | null;
  cachePrefixHash: string | null;
}

interface UsageAccumulator {
  prompt_tokens: number;
  cached_tokens: number;
  uncached_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  estimated_cost_usd: number;
}

export const OPENAI_COMPAT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Read a UTF-8 file inside the worktree. Denied paths are never readable.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Path relative to the worktree root.',
          },
          start_line: { type: 'integer', minimum: 1 },
          end_line: { type: 'integer', minimum: 1 },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        'Atomically write a UTF-8 file inside the activeScope RW paths.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Path relative to the worktree root.',
          },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_shell',
      description:
        'Run a command inside the sandboxed shell (bwrap). Never receives host secrets.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          args: { type: 'array', items: { type: 'string' } },
          cwd: { type: 'string' },
          timeout_ms: { type: 'integer', minimum: 1 },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
] as const;

function getProvider(
  providers: ProviderRegistry,
  id: string,
): ProviderEndpointConfig | undefined {
  if (providers instanceof Map) return providers.get(id);
  return Object.prototype.hasOwnProperty.call(providers, id)
    ? providers[id]
    : undefined;
}

/**
 * Resolve `<providerId>/<modelId>` when the prefix names a configured provider,
 * otherwise fall back to `defaultProviderId` with the full ref as model id.
 * Throws explicitly on unknown provider or missing required host env var.
 */
export function resolveProviderAndModel(
  modelRef: string,
  providers: ProviderRegistry,
  defaultProviderId?: string,
  env: Record<string, string | undefined> = process.env,
): ResolvedProviderEndpoint {
  if (typeof modelRef !== 'string' || modelRef.trim() === '') {
    throw new Error('model reference must be a non-empty string');
  }
  const trimmedRef = modelRef.trim();
  let providerKey: string | undefined;
  let modelId = trimmedRef;
  const slashIndex = trimmedRef.indexOf('/');
  if (slashIndex > 0) {
    const prefix = trimmedRef.slice(0, slashIndex);
    if (getProvider(providers, prefix)) {
      providerKey = prefix;
      modelId = trimmedRef.slice(slashIndex + 1);
    }
  }
  if (providerKey === undefined) {
    if (defaultProviderId && getProvider(providers, defaultProviderId)) {
      providerKey = defaultProviderId;
      modelId = trimmedRef;
    } else {
      const prefix =
        slashIndex > 0 ? trimmedRef.slice(0, slashIndex) : trimmedRef;
      throw new Error(
        `Unknown provider "${prefix}" for model "${trimmedRef}"`,
      );
    }
  }
  if (modelId.trim() === '') {
    throw new Error(`Missing model id in reference "${trimmedRef}"`);
  }
  const provider = getProvider(providers, providerKey);
  if (!provider) {
    throw new Error(`Unknown provider "${providerKey}"`);
  }
  const providerId = provider.id || providerKey;
  let apiKey: string | undefined;
  if (typeof provider.apiKey === 'string' && provider.apiKey.trim() !== '') {
    apiKey = provider.apiKey.trim();
  } else if (
    typeof provider.apiKeyEnv === 'string' &&
    provider.apiKeyEnv.trim() !== ''
  ) {
    const rawEnvValue = env[provider.apiKeyEnv];
    if (typeof rawEnvValue !== 'string' || rawEnvValue.trim() === '') {
      throw new Error(
        `Missing required API key env var "${provider.apiKeyEnv}" for provider "${providerId}"`,
      );
    }
    apiKey = rawEnvValue.trim();
  }
  return {
    providerId,
    provider,
    modelId,
    ...(apiKey !== undefined ? { apiKey } : {}),
  };
}

/**
 * Map a 3-slot `CacheSafePrompt` into ordered system + user chat messages.
 * Slot 1 and Slot 2 bytes are preserved verbatim; `anthropic_breakpoints`
 * attaches `cache_control: { type: 'ephemeral' }` to both prefix blocks.
 */
export function buildCacheSafeMessages(
  prompt: CacheSafePrompt,
  mode: CacheControlMode = 'implicit',
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (mode === 'anthropic_breakpoints') {
    const blocks: TextContentBlock[] = [];
    if (prompt.staticPrefix !== '') {
      blocks.push({
        type: 'text',
        text: prompt.staticPrefix,
        cache_control: { type: 'ephemeral' },
      });
    }
    if (prompt.semiStatic !== '') {
      blocks.push({
        type: 'text',
        text: prompt.semiStatic,
        cache_control: { type: 'ephemeral' },
      });
    }
    messages.push({ role: 'system', content: blocks });
  } else {
    const systemText = [prompt.staticPrefix, prompt.semiStatic]
      .filter((part) => part !== '')
      .join('\n\n');
    messages.push({ role: 'system', content: systemText });
  }
  messages.push({ role: 'user', content: prompt.dynamicTail });
  return messages;
}

/** Parse a `Retry-After` header (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (typeof headerValue !== 'string') return undefined;
  const trimmed = headerValue.trim();
  if (trimmed === '') return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }
    return undefined;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) return Math.max(0, parsedDate - nowMs);
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asFiniteNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.trunc(value);
}

function asFiniteNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Unknown error';
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { name?: unknown }).name === 'AbortError';
}

function createAbortError(): Error {
  try {
    return new DOMException('The operation was aborted.', 'AbortError');
  } catch {
    const fallback = new Error('Aborted');
    fallback.name = 'AbortError';
    return fallback;
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw createAbortError();
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      cleanup();
      rejectPromise(createAbortError());
    };
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolvePromise(value);
      },
      (error) => {
        cleanup();
        rejectPromise(error);
      },
    );
  });
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectPromise(createAbortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function redactSecrets(
  text: string,
  secrets: Array<string | undefined>,
): string {
  let redacted = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      redacted = redacted.split(secret).join('[redacted]');
    }
  }
  // Always scrub bearer tokens, even when shorter than the threshold above
  // or when they were not supplied in `secrets`.
  redacted = redacted.replace(/(Bearer\s+)[^\s"']+/gi, '$1[redacted]');
  return redacted;
}

function normalizeRole(value: unknown): SandboxRole {
  if (
    value === 'router' ||
    value === 'planner' ||
    value === 'tester' ||
    value === 'executor'
  ) {
    return value;
  }
  return 'executor';
}

function normalizeToolCall(
  raw: unknown,
  turn: number,
  index: number,
): ChatToolCall {
  const record = asRecord(raw) ?? {};
  const fn = asRecord(record.function) ?? {};
  const name = typeof fn.name === 'string' ? fn.name : '';
  let args: string;
  if (typeof fn.arguments === 'string') args = fn.arguments;
  else if (fn.arguments === undefined) args = '{}';
  else args = JSON.stringify(fn.arguments);
  const id =
    typeof record.id === 'string' && record.id !== ''
      ? record.id
      : `call_${turn}_${index}`;
  return { id, type: 'function', function: { name, arguments: args } };
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
      } else {
        const record = asRecord(part);
        if (record && typeof record.text === 'string') parts.push(record.text);
      }
    }
    return parts.join('');
  }
  return '';
}

function isInsideAbsolute(targetAbs: string, baseAbs: string): boolean {
  const base = resolve(baseAbs).replace(/\\/g, '/').replace(/\/+$/, '');
  const target = resolve(targetAbs).replace(/\\/g, '/');
  if (base === '') return true;
  return target === base || target.startsWith(`${base}/`);
}

function relativeToWorktree(worktreeRoot: string, absPath: string): string {
  return relative(resolve(worktreeRoot), resolve(absPath)).replace(/\\/g, '/');
}

/** Resolve realpath for an existing path, or the deepest existing ancestor
 *  realpath plus the remaining lexical segments for paths not yet created. */
function realpathWithFallback(absPath: string): string {
  const abs = resolve(absPath);
  try {
    return realpathSync(abs);
  } catch (error) {
    if (existsSync(abs)) throw error;
  }
  const segments: string[] = [];
  let ancestor = abs;
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) return abs;
    segments.unshift(relative(parent, ancestor).replace(/\\/g, '/'));
    ancestor = parent;
  }
  let ancestorReal: string;
  try {
    ancestorReal = realpathSync(ancestor);
  } catch {
    return abs;
  }
  return segments.length === 0
    ? ancestorReal
    : resolve(ancestorReal, ...segments);
}

function isOutsideRoot(relPath: string): boolean {
  return (
    relPath === '' ||
    relPath === '..' ||
    relPath.startsWith('../') ||
    isAbsolute(relPath)
  );
}

/**
 * Resolve the real target of `absPath` and verify it never escapes the real
 * worktree root (including via symlinked directories/files).
 */
function resolveRealTarget(
  worktreeRoot: string,
  absPath: string,
): { realAbs: string; realRel: string } {
  const rootAbs = resolve(worktreeRoot);
  let rootReal: string;
  try {
    rootReal = realpathSync(rootAbs);
  } catch {
    throw new Error(`Worktree root does not exist: ${worktreeRoot}`);
  }
  const realAbs = realpathWithFallback(resolve(absPath));
  const realRel = relative(rootReal, realAbs).replace(/\\/g, '/');
  if (isOutsideRoot(realRel)) {
    throw new Error(`Path escapes worktree root via symlink: ${absPath}`);
  }
  return { realAbs, realRel };
}

function normalizePolicyPaths(paths: string[]): string[] {
  const normalized: string[] = [];
  for (const p of paths) {
    try {
      normalized.push(realpathWithFallback(p));
    } catch {
      normalized.push(resolve(p));
    }
  }
  return Array.from(new Set(normalized));
}

interface ToolExecutionEnv {
  worktreeRoot: string;
  policy: ResolvedMountPolicy;
  role: SandboxRole;
  deniedPatterns: string[];
  humanOnlyPatterns: string[];
  deniedAbsPaths: string[];
  rwAbsPaths: string[];
  driver: SandboxDriver;
  signal: AbortSignal;
  emit: (event: WorkerEvent) => void;
}

function parseToolArguments(raw: string): Record<string, unknown> {
  if (raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('tool arguments must be valid JSON');
  }
  const record = asRecord(parsed);
  if (!record) throw new Error('tool arguments must be a JSON object');
  return record;
}

function requireNonEmptyString(
  args: Record<string, unknown>,
  field: string,
): string {
  const value = args[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function isDeniedForRead(
  env: ToolExecutionEnv,
  absPath: string,
  relPath: string,
  rawInput: string,
): boolean {
  if (relPath.includes('[human-only]') || rawInput.includes('[human-only]')) {
    return true;
  }
  if (
    isPathDenied(relPath, env.deniedPatterns) ||
    isPathDenied(rawInput, env.deniedPatterns) ||
    isPathDenied(relPath, env.humanOnlyPatterns) ||
    isPathDenied(rawInput, env.humanOnlyPatterns)
  ) {
    return true;
  }
  for (const deniedAbs of env.deniedAbsPaths) {
    if (isInsideAbsolute(absPath, deniedAbs)) return true;
  }
  return false;
}

function isDeniedForWrite(
  env: ToolExecutionEnv,
  absPath: string,
  relPath: string,
): boolean {
  if (relPath.includes('[human-only]')) return true;
  if (
    isPathDenied(relPath, env.deniedPatterns) ||
    isPathDenied(relPath, env.humanOnlyPatterns) ||
    isPathDenied(relPath, WRITE_PROTECTED_PATTERNS)
  ) {
    return true;
  }
  if (
    env.role === 'executor' &&
    isPathDenied(relPath, EXECUTOR_WRITE_DENIED_PATTERNS)
  ) {
    return true;
  }
  for (const deniedAbs of env.deniedAbsPaths) {
    if (isInsideAbsolute(absPath, deniedAbs)) return true;
  }
  return false;
}

function isWritablePath(env: ToolExecutionEnv, absPath: string): boolean {
  return env.rwAbsPaths.some((rwPath) => isInsideAbsolute(absPath, rwPath));
}

function executeReadFile(
  args: Record<string, unknown>,
  env: ToolExecutionEnv,
): Record<string, unknown> {
  const rawPath = requireNonEmptyString(args, 'path');
  const absPath = resolveContainedPath(env.worktreeRoot, rawPath, {
    mustExist: true,
  });
  const relPath = relativeToWorktree(env.worktreeRoot, absPath);
  if (relPath === '') throw new Error('read_file target must be a file');
  const realTarget = resolveRealTarget(env.worktreeRoot, absPath);
  if (
    isDeniedForRead(env, absPath, relPath, rawPath) ||
    isDeniedForRead(env, realTarget.realAbs, realTarget.realRel, realTarget.realRel)
  ) {
    throw new Error(`read_file blocked by path policy: ${relPath}`);
  }
  const targetAbs = realTarget.realAbs;
  const stats = statSync(targetAbs);
  if (!stats.isFile()) {
    throw new Error(`read_file target is not a file: ${relPath}`);
  }
  if (stats.size > MAX_READ_FILE_BYTES) {
    throw new Error(
      `read_file blocked: ${relPath} exceeds maximum size (${MAX_READ_FILE_BYTES} bytes)`,
    );
  }
  const rawContent = readFileSync(targetAbs, 'utf8');
  if (/\[human-only\]/i.test(rawContent)) {
    throw new Error(
      `read_file blocked by path policy: ${relPath} ([human-only])`,
    );
  }
  const lines = rawContent.split(/\r?\n/);
  const startInput = asFiniteNonNegativeInt(args.start_line);
  const endInput = asFiniteNonNegativeInt(args.end_line);
  const startLine = Math.max(1, startInput ?? 1);
  const endLine =
    endInput === undefined
      ? lines.length
      : Math.max(startLine, endInput);
  const selected = lines.slice(startLine - 1, endLine).join('\n');
  let content = selected;
  let truncated = false;
  const byteLength = Buffer.byteLength(selected, 'utf8');
  if (byteLength > READ_FILE_OUTPUT_CAP_BYTES) {
    const slice = Buffer.from(selected, 'utf8').subarray(
      0,
      READ_FILE_OUTPUT_CAP_BYTES,
    );
    content = `${slice.toString('utf8')}\n...[truncated]`;
    truncated = true;
  }
  const effectiveEnd = Math.min(endLine, lines.length);
  env.emit({
    type: 'read',
    payload: {
      path: relPath,
      start_line: startLine,
      end_line: effectiveEnd,
      bytes: byteLength,
      truncated,
    },
  });
  return {
    path: relPath,
    content,
    start_line: startLine,
    end_line: effectiveEnd,
    total_lines: lines.length,
    truncated,
  };
}

function executeWriteFile(
  args: Record<string, unknown>,
  env: ToolExecutionEnv,
): Record<string, unknown> {
  const rawPath = requireNonEmptyString(args, 'path');
  if (typeof args.content !== 'string') {
    throw new Error('write_file requires string content');
  }
  const content = args.content;
  const absPath = resolveContainedPath(env.worktreeRoot, rawPath);
  const relPath = relativeToWorktree(env.worktreeRoot, absPath);
  if (relPath === '') {
    throw new Error('write_file target must be a file inside activeScope');
  }
  let targetIsSymlink = false;
  try {
    targetIsSymlink = lstatSync(absPath).isSymbolicLink();
  } catch {
    targetIsSymlink = false;
  }
  if (targetIsSymlink) {
    throw new Error(`write_file denied: ${relPath} is a symbolic link`);
  }
  const realTarget = resolveRealTarget(env.worktreeRoot, absPath);
  if (
    isDeniedForWrite(env, absPath, relPath) ||
    isDeniedForWrite(env, realTarget.realAbs, realTarget.realRel)
  ) {
    throw new Error(`write_file denied by path policy: ${relPath}`);
  }
  if (
    !isWritablePath(env, absPath) ||
    !isWritablePath(env, realTarget.realAbs)
  ) {
    throw new Error(
      `write_file denied: ${relPath} is outside activeScope RW paths`,
    );
  }
  const existed = existsSync(absPath);
  if (existed) {
    const stats = statSync(absPath);
    if (!stats.isFile()) {
      throw new Error(`write_file target is not a file: ${relPath}`);
    }
    if (stats.size > 0) {
      const checkLength = Math.min(stats.size, HUMAN_ONLY_WRITE_CHECK_BYTES);
      let checkFd: number | null = null;
      try {
        checkFd = openSync(absPath, 'r');
        const buffer = Buffer.alloc(checkLength);
        const bytesRead = readSync(checkFd, buffer, 0, checkLength, 0);
        const head = buffer.subarray(0, bytesRead).toString('utf8');
        if (/\[human-only\]/i.test(head)) {
          throw new Error(`write_file denied: ${relPath} ([human-only])`);
        }
      } finally {
        if (checkFd !== null) closeSync(checkFd);
      }
    }
  }
  mkdirSync(dirname(absPath), { recursive: true });
  const tempPath = `${absPath}.sorche-tmp-${process.pid}-${Math.random()
    .toString(16)
    .slice(2)}`;
  let tempFd: number | null = null;
  try {
    tempFd = openSync(tempPath, 'wx');
    writeFileSync(tempFd, content, 'utf8');
    fsyncSync(tempFd);
    closeSync(tempFd);
    tempFd = null;
    renameSync(tempPath, absPath);
  } catch (error) {
    if (tempFd !== null) {
      try {
        closeSync(tempFd);
      } catch {
        // ignore close failure while unwinding
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // temp file may not have been created
    }
    throw error;
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  env.emit({
    type: 'edit',
    payload: { path: relPath, bytes, created: !existed },
  });
  return { path: relPath, bytes, created: !existed };
}

async function executeRunShell(
  args: Record<string, unknown>,
  env: ToolExecutionEnv,
): Promise<Record<string, unknown>> {
  const command = requireNonEmptyString(args, 'command');
  let shellArgs: string[] | undefined;
  if (args.args !== undefined) {
    if (!Array.isArray(args.args)) {
      throw new Error('args must be an array of strings');
    }
    shellArgs = [];
    for (const item of args.args) {
      if (typeof item !== 'string') {
        throw new Error('args must be an array of strings');
      }
      shellArgs.push(item);
    }
  }
  let cwd: string | undefined;
  if (args.cwd !== undefined) {
    if (typeof args.cwd !== 'string') {
      throw new Error('cwd must be a string');
    }
    cwd = args.cwd;
  }
  let timeoutMs: number | undefined;
  if (args.timeout_ms !== undefined) {
    const parsed = asFiniteNonNegativeInt(args.timeout_ms);
    if (parsed === undefined) {
      throw new Error('timeout_ms must be a positive number');
    }
    timeoutMs = Math.min(Math.max(parsed, 1), 600_000);
  }
  const result = await raceWithAbort(
    env.driver.exec(
      {
        command,
        ...(shellArgs !== undefined ? { args: shellArgs } : {}),
        ...(cwd !== undefined && cwd.trim() !== '' ? { cwd } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      env.policy,
    ),
    env.signal,
  );
  env.emit({
    type: 'shell',
    payload: {
      command,
      args: shellArgs ?? [],
      cwd: cwd ?? null,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      ...(result.violation ? { violation: result.violation } : {}),
    },
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    ...(result.violation ? { violation: result.violation } : {}),
  };
}

async function executeToolCall(
  env: ToolExecutionEnv,
  name: string,
  rawArguments: string,
): Promise<Record<string, unknown>> {
  try {
    const args = parseToolArguments(rawArguments);
    if (name === 'read_file') return executeReadFile(args, env);
    if (name === 'write_file') return executeWriteFile(args, env);
    if (name === 'run_shell') return await executeRunShell(args, env);
    return { error: `Unknown tool: ${name}` };
  } catch (error) {
    if (isAbortError(error)) throw error;
    return { error: errorMessage(error) };
  }
}

export class OpenAICompatWorkerAdapter implements WorkerAdapter {
  readonly name: string;
  private readonly options: OpenAICompatAdapterOptions;
  private readonly providers: Map<string, ProviderEndpointConfig>;
  private readonly driver: SandboxDriver;
  private readonly fetcher: OpenAICompatFetcher;
  private closed = false;
  private activeSessionId: string | null = null;
  private readonly controllersBySession = new Map<string, Set<AbortController>>();
  private readonly allControllers = new Set<AbortController>();

  constructor(options: OpenAICompatAdapterOptions) {
    this.options = options;
    this.name = options.name ?? 'openai-compat';
    this.providers =
      options.providers instanceof Map
        ? new Map(options.providers)
        : new Map(Object.entries(options.providers));
    if (this.providers.size === 0) {
      throw new Error('At least one provider endpoint must be configured');
    }
    this.driver =
      options.sandboxDriver ?? createSandboxDriver(options.sandboxConfig);
    this.fetcher =
      options.fetcher ??
      ((url, init) =>
        globalThis.fetch(url, {
          method: init.method,
          headers: init.headers,
          body: init.body,
          signal: init.signal,
        }));
  }

  private registerController(
    key: string,
    controller: AbortController,
  ): void {
    this.allControllers.add(controller);
    let set = this.controllersBySession.get(key);
    if (!set) {
      set = new Set<AbortController>();
      this.controllersBySession.set(key, set);
    }
    set.add(controller);
  }

  private unregisterController(
    key: string,
    controller: AbortController,
  ): void {
    this.allControllers.delete(controller);
    const set = this.controllersBySession.get(key);
    if (!set) return;
    set.delete(controller);
    if (set.size === 0) this.controllersBySession.delete(key);
  }

  private findPricing(
    resolved: ResolvedProviderEndpoint,
    modelRef: string,
  ): ModelPricingRecord | undefined {
    const pricing = this.options.pricing;
    if (!pricing) return undefined;
    const keys = [
      `${resolved.providerId}/${resolved.modelId}`,
      resolved.modelId,
      modelRef,
    ];
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(pricing, key)) {
        return pricing[key];
      }
    }
    return undefined;
  }

  private buildUsagePayload(
    rawUsage: Record<string, unknown>,
    resolved: ResolvedProviderEndpoint,
    modelRef: string,
    prompt: CacheSafePrompt | undefined,
    staticPrefixHash: string | null,
  ): OpenAICompatUsagePayload {
    const promptDetails = asRecord(rawUsage.prompt_tokens_details);
    const completionDetails = asRecord(rawUsage.completion_tokens_details);
    const promptTokens =
      asFiniteNonNegativeInt(rawUsage.prompt_tokens) ??
      asFiniteNonNegativeInt(rawUsage.promptTokens) ??
      0;
    const cachedTokensRaw =
      asFiniteNonNegativeInt(promptDetails?.cached_tokens) ??
      asFiniteNonNegativeInt(rawUsage.cached_tokens) ??
      asFiniteNonNegativeInt(rawUsage.cachedTokens) ??
      0;
    const completionTokens =
      asFiniteNonNegativeInt(rawUsage.completion_tokens) ??
      asFiniteNonNegativeInt(rawUsage.completionTokens) ??
      0;
    const reasoningTokensRaw =
      asFiniteNonNegativeInt(completionDetails?.reasoning_tokens) ??
      asFiniteNonNegativeInt(rawUsage.reasoning_tokens) ??
      asFiniteNonNegativeInt(rawUsage.reasoningTokens) ??
      0;
    const reasoningTokens = Math.min(reasoningTokensRaw, completionTokens);
    const cachedTokens = Math.min(cachedTokensRaw, promptTokens);
    const usageInput: UsageTokens = {
      prompt_tokens: promptTokens,
      cached_tokens: cachedTokens,
      completion_tokens: completionTokens,
      reasoning_tokens: reasoningTokens,
    };
    const pricing = this.findPricing(resolved, modelRef);
    let estimatedCostUsd = 0;
    let cacheHitRatio = promptTokens > 0 ? cachedTokens / promptTokens : 0;
    if (pricing) {
      const breakdown = calculateUsageCost(usageInput, pricing);
      estimatedCostUsd = breakdown.estimated_cost_usd;
      cacheHitRatio = breakdown.cache_hit_ratio;
    }
    if (estimatedCostUsd === 0) {
      const rawOpencode = asRecord(rawUsage.opencode);
      const providerCost =
        asFiniteNonNegativeNumber(rawOpencode?.list_cost) ??
        asFiniteNonNegativeNumber(rawUsage.cost);
      if (providerCost !== undefined) {
        estimatedCostUsd = providerCost;
      }
    }
    return {
      prompt_tokens: promptTokens,
      cached_tokens: cachedTokens,
      uncached_tokens: Math.max(0, promptTokens - cachedTokens),
      completion_tokens: completionTokens,
      reasoning_tokens: reasoningTokens,
      cache_hit_ratio: cacheHitRatio,
      estimated_cost_usd: estimatedCostUsd,
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      staticPrefixHash,
      cachePrefixHash: prompt?.cachePrefixHash ?? null,
    };
  }

  private async waitForRetry(
    ms: number,
    signal: AbortSignal,
  ): Promise<void> {
    const delay = Math.max(0, ms);
    if (delay <= 0) return;
    const sleeper = this.options.sleep ?? defaultSleep;
    await raceWithAbort(sleeper(delay, signal), signal);
  }

  private async fetchWithTimeout(
    providerId: string,
    url: string,
    init: { method: string; headers: Record<string, string>; body: string },
    turnSignal: AbortSignal,
    timeoutMs: number,
  ): Promise<Response> {
    const attemptController = new AbortController();
    let timedOut = false;
    const onTurnAbort = (): void => {
      if (!attemptController.signal.aborted) {
        attemptController.abort(turnSignal.reason);
      }
    };
    if (turnSignal.aborted) attemptController.abort(turnSignal.reason);
    else turnSignal.addEventListener('abort', onTurnAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      if (!attemptController.signal.aborted) {
        attemptController.abort(new Error('request timeout'));
      }
    }, timeoutMs);
    try {
      return await raceWithAbort(
        this.fetcher(url, {
          ...init,
          signal: attemptController.signal,
        }),
        attemptController.signal,
      );
    } catch (error) {
      if (timedOut && !turnSignal.aborted) {
        throw new Error(
          `Provider "${providerId}" request timed out after ${timeoutMs}ms`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      turnSignal.removeEventListener('abort', onTurnAbort);
    }
  }

  private async requestCompletion(
    resolved: ResolvedProviderEndpoint,
    messages: ChatMessage[],
    signal: AbortSignal,
    meta: { prefixHash: string; nodeId?: string; sessionId: string },
  ): Promise<Record<string, unknown>> {
    const provider = resolved.provider;
    const url = `${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(provider.extraHeaders ?? {}),
    };
    if (provider.sessionHeader) {
      const overridden = Object.keys(provider.extraHeaders ?? {}).some(
        (key) => key.toLowerCase() === provider.sessionHeader!.toLowerCase(),
      );
      if (!overridden) {
        headers[provider.sessionHeader] = meta.sessionId;
      }
    }
    if (resolved.apiKey !== undefined) {
      headers.Authorization = `Bearer ${resolved.apiKey}`;
    }
    const body = JSON.stringify({
      model: resolved.modelId,
      messages,
      tools: OPENAI_COMPAT_TOOLS,
      tool_choice: 'auto',
      stream: false,
      ...(this.options.temperature !== undefined
        ? { temperature: this.options.temperature }
        : {}),
      ...(this.options.maxTokens !== undefined
        ? { max_tokens: this.options.maxTokens }
        : {}),
    });
    const limiter = provider.rateLimiter;
    const maxRetries = Math.max(
      0,
      Math.floor(this.options.maxHttpRetries ?? DEFAULT_MAX_HTTP_RETRIES),
    );
    const requestTimeoutMs = Math.max(
      1,
      Math.floor(
        this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      ),
    );
    let retries = 0;
    for (;;) {
      throwIfAborted(signal);
      if (limiter) {
        await raceWithAbort(
          limiter.acquire({
            modelId: resolved.modelId,
            prefixHash: meta.prefixHash,
            ...(meta.nodeId ? { laneId: meta.nodeId } : {}),
          }),
          signal,
        );
      }
      throwIfAborted(signal);
      const response = await this.fetchWithTimeout(
        resolved.providerId,
        url,
        { method: 'POST', headers, body },
        signal,
        requestTimeoutMs,
      );
      if (response.status === 429) {
        try {
          await response.body?.cancel();
        } catch {
          // drain/cancel errors must not mask the 429 retry path
        }
        const retryAfterMs = parseRetryAfterMs(
          response.headers.get('retry-after'),
        );
        if (limiter) {
          limiter.recordRateLimit(retryAfterMs);
        }
        if (retries >= maxRetries) {
          throw new Error(
            `Provider "${resolved.providerId}" rate limited (HTTP 429) after ${retries} retries`,
          );
        }
        retries += 1;
        if (!limiter) {
          const delay =
            retryAfterMs ?? Math.min(60_000, 1000 * 2 ** (retries - 1));
          await this.waitForRetry(delay, signal);
        }
        continue;
      }
      if (!response.ok) {
        let snippet = '';
        try {
          snippet = (await response.text()).slice(0, 400);
        } catch {
          snippet = '';
        }
        throw new Error(
          `Provider "${resolved.providerId}" HTTP ${response.status}: ${redactSecrets(
            snippet,
            [resolved.apiKey],
          )}`,
        );
      }
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        throw new Error(
          `Provider "${resolved.providerId}" returned invalid JSON`,
        );
      }
      const bodyObj = asRecord(parsed);
      if (!bodyObj) {
        throw new Error(
          `Provider "${resolved.providerId}" returned an unexpected response body`,
        );
      }
      if (
        typeof bodyObj.error === 'string' &&
        bodyObj.error.trim() !== ''
      ) {
        throw new Error(
          `Provider "${resolved.providerId}" error: ${redactSecrets(
            bodyObj.error,
            [resolved.apiKey],
          )}`,
        );
      }
      const errorObj = asRecord(bodyObj.error);
      if (errorObj) {
        const message =
          typeof errorObj.message === 'string'
            ? errorObj.message
            : 'provider error';
        throw new Error(
          `Provider "${resolved.providerId}" error: ${redactSecrets(message, [
            resolved.apiKey,
          ])}`,
        );
      }
      if (!Array.isArray(bodyObj.choices) || bodyObj.choices.length === 0) {
        throw new Error(
          `Provider "${resolved.providerId}" returned no choices`,
        );
      }
      const firstChoice = asRecord(bodyObj.choices[0]);
      const firstMessage = firstChoice
        ? asRecord(firstChoice.message)
        : undefined;
      if (
        firstMessage &&
        firstMessage.tool_calls !== undefined &&
        !Array.isArray(firstMessage.tool_calls)
      ) {
        throw new Error(
          `Provider "${resolved.providerId}" returned malformed tool_calls`,
        );
      }
      return bodyObj;
    }
  }

  async startSession(request: WorkerSessionRequest = {}): Promise<void> {
    if (this.closed) {
      throw new Error(`WorkerAdapter "${this.name}" is closed`);
    }
    const candidate =
      typeof request.sessionId === 'string'
        ? request.sessionId
        : typeof request.runId === 'string'
          ? request.runId
          : 'default';
    this.activeSessionId = candidate;
  }

  async interrupt(sessionId?: string): Promise<void> {
    const targets: AbortController[] = [];
    if (sessionId === undefined) {
      targets.push(...this.allControllers);
    } else {
      const set = this.controllersBySession.get(sessionId);
      if (set && set.size > 0) {
        targets.push(...set);
      } else if (this.activeSessionId === sessionId) {
        targets.push(...this.allControllers);
      }
    }
    for (const controller of targets) {
      if (!controller.signal.aborted) {
        try {
          controller.abort();
        } catch {
          // abort listeners must not block shutdown
        }
      }
    }
  }

  async runTurn(request: WorkerTurnRequest): Promise<WorkerTurnResult> {
    if (this.closed) {
      throw new Error(`WorkerAdapter "${this.name}" is closed`);
    }
    const modelRef =
      typeof request.model === 'string' && request.model.trim() !== ''
        ? request.model
        : this.options.model;
    if (typeof modelRef !== 'string' || modelRef.trim() === '') {
      throw new Error('model reference is required');
    }
    const resolved = resolveProviderAndModel(
      modelRef,
      this.providers,
      this.options.defaultProviderId,
      this.options.env ?? process.env,
    );
    const rawWorktree = request.worktreePath ?? this.options.worktreeRoot;
    if (typeof rawWorktree !== 'string' || rawWorktree.trim() === '') {
      throw new Error('worktreePath is required');
    }
    const worktreeRoot = resolve(rawWorktree);
    const role = normalizeRole(request.role ?? this.options.role ?? 'executor');
    const requestScope = (request as { activeScope?: string | string[] })
      .activeScope;
    const activeScope =
      requestScope ?? this.options.activeScope ?? 'src';
    const policy = resolveMountPolicy(
      role,
      activeScope,
      this.options.sandboxConfig,
      this.options.projectRoot ?? worktreeRoot,
      worktreeRoot,
    );

    const events: WorkerEvent[] = [];
    const emit = (event: WorkerEvent): void => {
      const recorded: WorkerEvent = {
        timestamp: new Date().toISOString(),
        ...event,
      };
      events.push(recorded);
      try {
        this.options.onEvent?.(recorded);
      } catch {
        // observer failures must not break the tool loop
      }
      const requestOnEvent = (
        request as { onEvent?: (event: WorkerEvent) => void }
      ).onEvent;
      if (requestOnEvent) {
        try {
          requestOnEvent(recorded);
        } catch {
          // ignore
        }
      }
    };

    const rawSessionId = (request as { sessionId?: string }).sessionId;
    const sessionKey = String(
      rawSessionId ?? request.runId ?? this.activeSessionId ?? 'default',
    );
    const controller = new AbortController();
    this.registerController(sessionKey, controller);
    const externalSignal = request.signal;
    const onExternalAbort = (): void => {
      if (!controller.signal.aborted) {
        controller.abort(externalSignal?.reason);
      }
    };
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const signal = controller.signal;

    const mode: CacheControlMode =
      resolved.provider.cacheControlMode ?? 'implicit';
    const prompt = request.cacheSafePrompt;
    const messages: ChatMessage[] = prompt
      ? buildCacheSafeMessages(prompt, mode)
      : [{ role: 'user', content: request.prompt ?? '' }];

    const maxToolTurns = Math.max(
      1,
      Math.floor(this.options.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS),
    );
    const prefixHash = prompt?.cachePrefixHash ?? prompt?.staticPrefixHash ?? 'no-prefix';
    const staticPrefixHash = prompt?.staticPrefixHash ?? null;
    const deniedPatterns = Array.from(
      new Set([
        ...DEFAULT_DENIED_READ_PATTERNS,
        ...(this.options.sandboxConfig.hard_denied_in_shell ?? []),
        ...(this.options.deniedPatterns ?? []),
      ]),
    );
    const deniedAbsPaths = Array.from(
      new Set([
        ...policy.deniedPaths,
        ...normalizePolicyPaths(policy.deniedPaths),
      ]),
    );
    const rwAbsPaths = Array.from(
      new Set([...policy.rwPaths, ...normalizePolicyPaths(policy.rwPaths)]),
    );
    const toolEnv: ToolExecutionEnv = {
      worktreeRoot,
      policy,
      role,
      deniedPatterns,
      humanOnlyPatterns: this.options.humanOnlyPaths ?? [],
      deniedAbsPaths,
      rwAbsPaths,
      driver: this.driver,
      signal,
      emit,
    };
    let totalUsageAcc: UsageAccumulator | null = null;
    const buildTotalUsage = (): OpenAICompatUsagePayload | undefined => {
      if (!totalUsageAcc) return undefined;
      const promptTokens = totalUsageAcc.prompt_tokens;
      const cachedTokens = totalUsageAcc.cached_tokens;
      return {
        prompt_tokens: promptTokens,
        cached_tokens: cachedTokens,
        uncached_tokens: totalUsageAcc.uncached_tokens,
        completion_tokens: totalUsageAcc.completion_tokens,
        reasoning_tokens: totalUsageAcc.reasoning_tokens,
        cache_hit_ratio:
          promptTokens > 0
            ? Math.min(1, cachedTokens / promptTokens)
            : 0,
        estimated_cost_usd:
          Math.round(totalUsageAcc.estimated_cost_usd * 1e12) / 1e12,
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        staticPrefixHash,
        cachePrefixHash: prompt?.cachePrefixHash ?? null,
      };
    };
    let lastAssistantText = '';
    let finalContent = '';

    try {
      emit({
        type: 'status',
        payload: {
          status: 'started',
          providerId: resolved.providerId,
          modelId: resolved.modelId,
        },
      });
      for (let turn = 0; turn < maxToolTurns; turn++) {
        throwIfAborted(signal);
        const responseBody = await this.requestCompletion(
          resolved,
          messages,
          signal,
          { prefixHash, nodeId: request.nodeId, sessionId: sessionKey },
        );
        const choices = Array.isArray(responseBody.choices)
          ? responseBody.choices
          : [];
        const firstChoice = asRecord(choices[0]) ?? {};
        const message = asRecord(firstChoice.message) ?? {};
        const contentText = extractMessageText(message.content);
        const rawToolCalls = Array.isArray(message.tool_calls)
          ? message.tool_calls
          : [];
        if (contentText !== '') {
          lastAssistantText = contentText;
          emit({ type: 'thought', payload: { content: contentText } });
        }
        const rawUsage = asRecord(responseBody.usage);
        if (rawUsage) {
          const turnUsage = this.buildUsagePayload(
            rawUsage,
            resolved,
            modelRef,
            prompt,
            staticPrefixHash,
          );
          if (!totalUsageAcc) {
            totalUsageAcc = {
              prompt_tokens: 0,
              cached_tokens: 0,
              uncached_tokens: 0,
              completion_tokens: 0,
              reasoning_tokens: 0,
              estimated_cost_usd: 0,
            };
          }
          totalUsageAcc.prompt_tokens += turnUsage.prompt_tokens;
          totalUsageAcc.cached_tokens += turnUsage.cached_tokens;
          totalUsageAcc.uncached_tokens += turnUsage.uncached_tokens;
          totalUsageAcc.completion_tokens += turnUsage.completion_tokens;
          totalUsageAcc.reasoning_tokens += Math.min(
            turnUsage.reasoning_tokens,
            turnUsage.completion_tokens,
          );
          totalUsageAcc.estimated_cost_usd += turnUsage.estimated_cost_usd;
          emit({ type: 'usage', payload: { ...turnUsage } });
        }
        if (rawToolCalls.length === 0) {
          finalContent = contentText;
          const totalUsage = buildTotalUsage();
          emit({
            type: 'status',
            payload: {
              status: 'completed',
              providerId: resolved.providerId,
              modelId: resolved.modelId,
            },
          });
          return {
            ok: true,
            status: 'completed',
            exitCode: 0,
            events,
            output: finalContent,
            providerId: resolved.providerId,
            modelId: resolved.modelId,
            ...(totalUsage ? { usage: totalUsage } : {}),
          };
        }
        const toolCalls = rawToolCalls.map((raw, index) =>
          normalizeToolCall(raw, turn, index),
        );
        messages.push({
          role: 'assistant',
          content: contentText !== '' ? contentText : null,
          tool_calls: toolCalls,
        });
        for (const toolCall of toolCalls) {
          throwIfAborted(signal);
          const toolResult = await executeToolCall(
            toolEnv,
            toolCall.function.name,
            toolCall.function.arguments,
          );
          throwIfAborted(signal);
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            name: toolCall.function.name,
            content: JSON.stringify(toolResult),
          });
        }
      }
      const totalUsageAtMax = buildTotalUsage();
      emit({
        type: 'status',
        payload: {
          status: 'max_tool_turns',
          providerId: resolved.providerId,
          modelId: resolved.modelId,
        },
      });
      return {
        ok: false,
        status: 'max_tool_turns',
        exitCode: 1,
        events,
        ...(lastAssistantText !== ''
          ? { output: lastAssistantText }
          : finalContent !== ''
            ? { output: finalContent }
            : {}),
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        error: `Exceeded maxToolTurns (${maxToolTurns})`,
        ...(totalUsageAtMax ? { usage: totalUsageAtMax } : {}),
      };
    } catch (error) {
      if (
        signal.aborted ||
        externalSignal?.aborted === true ||
        isAbortError(error)
      ) {
        const totalUsage = buildTotalUsage();
        emit({ type: 'status', payload: { status: 'interrupted' } });
        return {
          ok: false,
          status: 'interrupted',
          interrupted: true,
          events,
          error: 'interrupted',
          ...(totalUsage ? { usage: totalUsage } : {}),
        };
      }
      const message = redactSecrets(errorMessage(error), [resolved.apiKey]);
      const totalUsageOnError = buildTotalUsage();
      emit({ type: 'status', payload: { status: 'error', error: message } });
      return {
        ok: false,
        status: 'error',
        exitCode: 1,
        events,
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        error: message,
        ...(totalUsageOnError ? { usage: totalUsageOnError } : {}),
      };
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      this.unregisterController(sessionKey, controller);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.allControllers) {
      if (!controller.signal.aborted) {
        try {
          controller.abort();
        } catch {
          // ignore
        }
      }
    }
    this.allControllers.clear();
    this.controllersBySession.clear();
    this.activeSessionId = null;
  }
}

export function createOpenAICompatAdapter(
  options: OpenAICompatAdapterOptions,
): OpenAICompatWorkerAdapter {
  return new OpenAICompatWorkerAdapter(options);
}
