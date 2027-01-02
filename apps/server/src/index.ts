/**
 * SOrche Server Entrypoint (Stage 4D)
 *
 * Boots the single Control Plane process:
 *  - resolves and validates `flow.json` from `.sorche/flow.json` or
 *    `workspace/flows/flow.json` (fail loud on missing/ambiguous/invalid);
 *  - runs zero-token preflight unless explicitly skipped;
 *  - loads host-env multi-provider endpoints into isolated rate limiters;
 *  - wires ScopeStore + TelemetryLedger + Runner + Hono/Bun WS API;
 *  - provides idempotent graceful shutdown and a safe CLI.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path';
import { z } from 'zod';
import { createOpenAICompatAdapter, type ProviderEndpointConfig } from './adapters/openai-compat-adapter';
import { createOpenCodeAdapter } from './adapters/opencode-adapter';
import { SharedRateLimiter } from './adapters/rate-limiter';
import type { WorkerAdapter } from './adapters/worker-adapter';
import {
  createSOrcheApp,
  type SOrcheApiHandle,
  type SOrcheRuntimeState,
  type WorkspaceBridge,
  type WorkspacePreflightSummary,
  type WorkspaceSummary,
} from './api/server';
import {
  createRunner,
  type Runner,
  type RunnerFlowConfig,
  type RunnerFlowNode,
} from './engine/runner';
import type { ScopeRecord, ScopeStore } from './engine/scope-store';
import { ScopeStore as ScopeStoreClass } from './engine/scope-store';
import {
  FlowConfigSchema,
  runPreflight,
  type FlowConfig,
  type PreflightIssue,
} from './governance/governance-loader';
import { resolveContainedPath } from './shared/safe-path';
import { TelemetryLedger } from './telemetry/event-ledger';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4310;
const DEFAULT_OPENCODE_URL = 'http://127.0.0.1:4096';
const SORCHE_REPO_ROOT = resolve(import.meta.dir, '../../..');

type SandboxConfig = Parameters<typeof createOpenAICompatAdapter>[0]['sandboxConfig'];

const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  driver: 'bwrap',
  outside_repo: 'deny',
  network_in_shell: false,
  strip_env_secrets: true,
  run_gate_outside_shell: true,
  in_repo_out_of_scope_mode: 'ro_slice_only',
  block_unscoped_recursive_scan: true,
  hard_denied_in_shell: [
    'workspace/governance/ROADMAP.md',
    'workspace/runs/**',
    'sorche.db*',
    '.env*',
  ],
};

export type HostEnv = Record<string, string | undefined>;

export interface LoadProvidersOptions {
  /** Per-provider lane-start stagger (from flow.parallel.lane_start_stagger_ms). */
  laneStartStaggerMs?: number;
  sandboxConfig?: SandboxConfig;
  projectRoot?: string;
  worktreeRoot?: string;
  fetcher?: Parameters<typeof createOpenAICompatAdapter>[0]['fetcher'];
}

export interface LoadedProvidersResult {
  providers: Record<string, ProviderEndpointConfig>;
  providerRegistry: Record<string, ProviderEndpointConfig>;
  providerIds: string[];
  rateLimiters: Record<string, SharedRateLimiter>;
  adapters: Record<string, WorkerAdapter>;
  opencodeBaseUrl?: string;
}

export interface BootSOrcheServerOptions {
  projectRoot?: string;
  /** Start with no project loaded yet (Tauri Studio idle boot). */
  idle?: boolean;
  port?: number;
  hostname?: string;
  host?: string;
  skipPreflight?: boolean;
  env?: HostEnv;
  flowPath?: string;
  dbPath?: string;
  stateDir?: string;
  runsRoot?: string;
  progressPath?: string;
  integrationWorktree?: string;
  workspaceRoot?: string;
  adapters?: Record<string, WorkerAdapter>;
  rateLimiters?: Record<string, SharedRateLimiter>;
  fetcher?: LoadProvidersOptions['fetcher'];
  maxBoardEvents?: number;
  runId?: string;
  /** Built web UI directory to serve on the same port (optional). */
  staticDir?: string;
  /** Override ~/.config/sorche/recent.json (tests stay strictly in /tmp). */
  recentProjectsPath?: string;
}

export interface BootSOrcheServerResult {
  server: Bun.Server<unknown>;
  port: number;
  url: string;
  wsUrl: string;
  store: ScopeStore;
  ledger: TelemetryLedger;
  runner: Runner;
  app: SOrcheApiHandle['app'];
  shutdown: () => Promise<void>;
  layoutMode: string;
  providers: LoadedProvidersResult;
  opened: boolean;
  projectRoot: string | null;
}

interface HostProviderInput {
  id: string;
  baseUrl: string;
  apiKeyEnv?: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  sessionHeader?: string;
  cacheControlMode?: ProviderEndpointConfig['cacheControlMode'];
}

const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const ProviderOverrideSchema = z.object({
  id: z.string().regex(PROVIDER_ID_PATTERN).optional(),
  name: z.string().regex(PROVIDER_ID_PATTERN).optional(),
  providerId: z.string().regex(PROVIDER_ID_PATTERN).optional(),
  baseUrl: z.string().min(1).optional(),
  base_url: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  apiKey: z.string().optional(),
  api_key: z.string().optional(),
  apiKeyEnv: z.string().regex(ENV_NAME_PATTERN).optional(),
  api_key_env: z.string().regex(ENV_NAME_PATTERN).optional(),
  extraHeaders: z.record(z.string(), z.string()).optional(),
  extra_headers: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  sessionHeader: z.string().min(1).optional(),
  session_header: z.string().min(1).optional(),
  cacheControlMode: z
    .enum(['anthropic_breakpoints', 'implicit', 'none'])
    .optional(),
});

interface FlatProviderInput {
  id?: string;
  name?: string;
  providerId?: string;
  baseUrl?: string;
  base_url?: string;
  url?: string;
  apiKey?: string;
  api_key?: string;
  apiKeyEnv?: string;
  api_key_env?: string;
  extraHeaders?: Record<string, string>;
  extra_headers?: Record<string, string>;
  headers?: Record<string, string>;
  sessionHeader?: string;
  session_header?: string;
  cacheControlMode?: ProviderEndpointConfig['cacheControlMode'];
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function redactHostSecrets(message: string, env: HostEnv): string {
  let out = message;
  const secretNames = Object.keys(env).filter((key) =>
    /(?:API_KEY|TOKEN|SECRET|PASSWORD|AUTH)/i.test(key),
  );
  for (const name of secretNames) {
    const value = env[name];
    if (typeof value === 'string' && value.trim().length >= 3) {
      out = out.split(value.trim()).join('[redacted]');
    }
  }
  return out;
}

function parseProvidersOverride(
  raw: string | undefined,
  env: HostEnv,
): HostProviderInput[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid SORCHE_PROVIDERS_JSON: malformed JSON');
  }

  const entries: Array<{ mapKey?: string; value: unknown }> = [];
  if (Array.isArray(parsed)) {
    for (const item of parsed) entries.push({ value: item });
  } else if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>;
    const nested =
      record.providers !== undefined ? record.providers : undefined;
    if (nested !== undefined) {
      if (Array.isArray(nested)) {
        for (const item of nested) entries.push({ value: item });
      } else if (nested && typeof nested === 'object') {
        for (const [key, value] of Object.entries(
          nested as Record<string, unknown>,
        )) {
          entries.push({ mapKey: key, value });
        }
      } else {
        throw new Error(
          'Invalid SORCHE_PROVIDERS_JSON: providers must be an object or array',
        );
      }
    } else {
      for (const [key, value] of Object.entries(record)) {
        entries.push({ mapKey: key, value });
      }
    }
  } else {
    throw new Error(
      'Invalid SORCHE_PROVIDERS_JSON: expected an object or array',
    );
  }

  const results: HostProviderInput[] = [];
  for (const entry of entries) {
    const parsedEntry = ProviderOverrideSchema.safeParse(entry.value);
    if (!parsedEntry.success) {
      const first = parsedEntry.error.issues[0];
      const path = first?.path?.join('.') || 'root';
      throw new Error(
        `Invalid SORCHE_PROVIDERS_JSON at ${path} (${first?.code ?? 'invalid'})`,
      );
    }
    const data = parsedEntry.data as FlatProviderInput;
    const id = data.id ?? data.name ?? data.providerId ?? entry.mapKey;
    if (typeof id !== 'string' || !PROVIDER_ID_PATTERN.test(id)) {
      throw new Error('Invalid SORCHE_PROVIDERS_JSON: invalid provider id');
    }
    const baseUrlRaw =
      data.baseUrl ?? data.base_url ?? data.url;
    if (typeof baseUrlRaw !== 'string' || !isValidHttpUrl(baseUrlRaw)) {
      throw new Error('Invalid SORCHE_PROVIDERS_JSON: invalid baseUrl');
    }
    const apiKeyEnv = data.apiKeyEnv ?? data.api_key_env;
    const apiKeyDirect =
      data.apiKey ??
      data.api_key ??
      (typeof apiKeyEnv === 'string' ? env[apiKeyEnv] : undefined);
    const extraHeaders =
      data.extraHeaders ?? data.extra_headers ?? data.headers;
    const sessionHeader = data.sessionHeader ?? data.session_header;
    results.push({
      id,
      baseUrl: normalizeBaseUrl(baseUrlRaw),
      ...(typeof apiKeyEnv === 'string' ? { apiKeyEnv } : {}),
      ...(typeof apiKeyDirect === 'string' && apiKeyDirect !== ''
        ? { apiKey: apiKeyDirect }
        : {}),
      ...(extraHeaders && typeof extraHeaders === 'object'
        ? { extraHeaders: extraHeaders as Record<string, string> }
        : {}),
      ...(typeof sessionHeader === 'string' && sessionHeader.trim() !== ''
        ? { sessionHeader: sessionHeader.trim() }
        : {}),
      ...(data.cacheControlMode !== undefined
        ? { cacheControlMode: data.cacheControlMode }
        : {}),
    });
  }
  return results;
}

function collectHostProviders(env: HostEnv): HostProviderInput[] {
  const inputs: HostProviderInput[] = [];
  const add = (input: HostProviderInput): void => {
    if (!isValidHttpUrl(input.baseUrl)) {
      throw new Error(`Invalid base URL configured for provider ${input.id}`);
    }
    inputs.push({ ...input, baseUrl: normalizeBaseUrl(input.baseUrl) });
  };

  const openrouterKey = env.OPENROUTER_API_KEY;
  if (openrouterKey && openrouterKey.trim() !== '') {
    add({
      id: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKeyEnv: 'OPENROUTER_API_KEY',
      apiKey: openrouterKey.trim(),
    });
  }
  for (let index = 2; index <= 50; index++) {
    const envName = `OPENROUTER_API_KEY_${index}`;
    const key = env[envName];
    if (key && key.trim() !== '') {
      add({
        id: `openrouter_${index}`,
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKeyEnv: envName,
        apiKey: key.trim(),
      });
    }
  }
  const opencodeGoBaseUrl =
    env.OPENCODE_GO_BASE_URL?.trim() ||
    'https://opencode.ai/inference/go/openai/v1';
  const addOpencodeGo = (id: string, envNames: string[]): void => {
    const foundName = envNames.find((name) => {
      const value = env[name];
      return typeof value === 'string' && value.trim() !== '';
    });
    if (!foundName) return;
    add({
      id,
      baseUrl: opencodeGoBaseUrl,
      apiKeyEnv: foundName,
      apiKey: env[foundName]!.trim(),
      sessionHeader: 'x-opencode-session',
    });
  };
  for (let index = 1; index <= 10; index++) {
    const suffix = index === 1 ? '' : `_${index}`;
    const id = index === 1 ? 'opencode-go' : `opencode-go_${index}`;
    addOpencodeGo(id, [
      `OPENCODE_GO_API_KEY${suffix}`,
      `OPENCODE_API_KEY${suffix}`,
    ]);
  }
  const deepseekKey = env.DEEPSEEK_API_KEY;
  if (deepseekKey && deepseekKey.trim() !== '') {
    add({
      id: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      apiKey: deepseekKey.trim(),
    });
  }
  const nvidiaKey = env.NVIDIA_API_KEY;
  if (nvidiaKey && nvidiaKey.trim() !== '') {
    add({
      id: 'nvidia',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      apiKeyEnv: 'NVIDIA_API_KEY',
      apiKey: nvidiaKey.trim(),
    });
  }
  const groqKey = env.GROQ_API_KEY;
  if (groqKey && groqKey.trim() !== '') {
    add({
      id: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKeyEnv: 'GROQ_API_KEY',
      apiKey: groqKey.trim(),
    });
  }
  const llamacppBase = env.LLAMACPP_BASE_URL;
  if (llamacppBase && llamacppBase.trim() !== '') {
    const apiKey = env.LLAMACPP_API_KEY;
    add({
      id: 'local_llamacpp',
      baseUrl: llamacppBase.trim(),
      ...(apiKey && apiKey.trim() !== ''
        ? { apiKeyEnv: 'LLAMACPP_API_KEY', apiKey: apiKey.trim() }
        : {}),
    });
  }
  const ollamaBase = env.OLLAMA_BASE_URL;
  if (ollamaBase && ollamaBase.trim() !== '') {
    const apiKey = env.OLLAMA_API_KEY;
    add({
      id: 'ollama',
      baseUrl: ollamaBase.trim(),
      ...(apiKey && apiKey.trim() !== ''
        ? { apiKeyEnv: 'OLLAMA_API_KEY', apiKey: apiKey.trim() }
        : {}),
    });
  }

  for (const override of parseProvidersOverride(
    env.SORCHE_PROVIDERS_JSON,
    env,
  )) {
    add(override);
  }
  return inputs;
}

function resolveOpencodeActivation(env: HostEnv): string | undefined {
  const configured = env.SORCHE_OPENCODE_URL ?? env.OPENCODE_SERVER_URL;
  if (configured && configured.trim() !== '') {
    const value = configured.trim();
    if (/^(?:0|false|no|off)$/i.test(value)) return undefined;
    if (/^(?:1|true|yes|on)$/i.test(value)) return DEFAULT_OPENCODE_URL;
    const normalized = normalizeBaseUrl(value);
    if (!isValidHttpUrl(normalized)) {
      throw new Error('Invalid OpenCode server URL');
    }
    return normalized;
  }
  const enabled = env.SORCHE_OPENCODE_ENABLED ?? env.OPENCODE_ENABLED;
  if (enabled && /^(?:1|true|yes|on)$/i.test(enabled.trim())) {
    return DEFAULT_OPENCODE_URL;
  }
  return undefined;
}

/** Load all configured OpenAI-compatible providers + optional OpenCode adapter. */
export function loadProvidersFromEnv(
  env: HostEnv = process.env as HostEnv,
  options: LoadProvidersOptions = {},
): LoadedProvidersResult {
  const inputs = collectHostProviders(env);
  const providers: Record<string, ProviderEndpointConfig> = {};
  const rateLimiters: Record<string, SharedRateLimiter> = {};
  const staggerMs = Math.max(
    0,
    Math.floor(options.laneStartStaggerMs ?? 0),
  );
  for (const input of inputs) {
    const limiter = new SharedRateLimiter({
      laneStartStaggerMs: staggerMs,
    });
    rateLimiters[input.id] = limiter;
    providers[input.id] = {
      id: input.id,
      baseUrl: input.baseUrl,
      ...(input.apiKeyEnv ? { apiKeyEnv: input.apiKeyEnv } : {}),
      ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
      ...(input.extraHeaders ? { extraHeaders: input.extraHeaders } : {}),
      ...(input.sessionHeader ? { sessionHeader: input.sessionHeader } : {}),
      ...(input.cacheControlMode !== undefined
        ? { cacheControlMode: input.cacheControlMode }
        : {}),
      rateLimiter: limiter,
    };
  }

  const adapters: Record<string, WorkerAdapter> = {};
  if (Object.keys(providers).length > 0) {
    adapters.openai_compat = createOpenAICompatAdapter({
      providers,
      sandboxConfig: options.sandboxConfig ?? DEFAULT_SANDBOX_CONFIG,
      projectRoot: options.projectRoot,
      worktreeRoot: options.worktreeRoot,
      env,
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    });
  }

  const opencodeBaseUrl = resolveOpencodeActivation(env);
  if (opencodeBaseUrl) {
    adapters.opencode = createOpenCodeAdapter({
      baseUrl: opencodeBaseUrl,
      env,
      rateLimiters,
    });
  }

  return {
    providers,
    providerRegistry: providers,
    providerIds: Object.keys(providers),
    rateLimiters,
    adapters,
    ...(opencodeBaseUrl ? { opencodeBaseUrl } : {}),
  };
}

interface LoadedFlow {
  flow: FlowConfig;
  layoutMode: string;
  flowFilePath: string;
  relativeFlowPath: string;
}

function discoverAndValidateFlow(
  projectRoot: string,
  flowPath?: string,
): LoadedFlow {
  const root = resolve(projectRoot);
  if (!existsSync(root)) {
    throw new Error(`Project root does not exist: ${projectRoot}`);
  }
  const candidatePaths: string[] = [];
  if (flowPath && flowPath.trim() !== '') {
    const normalized = flowPath.trim().replace(/\\/g, '/');
    if (isAbsolute(normalized)) {
      const rel = relative(root, resolve(normalized));
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error('flow.json path escapes projectRoot');
      }
      candidatePaths.push(resolveContainedPath(root, rel, { mustExist: true }));
    } else {
      candidatePaths.push(
        resolveContainedPath(root, normalized, { mustExist: true }),
      );
    }
  } else {
    const candidates = [
      resolve(root, '.sorche/flow.json'),
      resolve(root, 'workspace/flows/flow.json'),
    ];
    const existing = candidates.filter((candidate) => existsSync(candidate));
    if (existing.length === 0) {
      throw new Error(
        'flow.json not found at .sorche/flow.json or workspace/flows/flow.json',
      );
    }
    if (existing.length > 1) {
      throw new Error(
        'flow.json is ambiguous: both .sorche/flow.json and workspace/flows/flow.json exist',
      );
    }
    candidatePaths.push(existing[0]!);
  }

  const flowFilePath = candidatePaths[0]!;
  let rawText: string;
  try {
    rawText = readFileSync(flowFilePath, 'utf8');
  } catch {
    throw new Error('flow.json is unreadable');
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new Error('flow.json is invalid JSON');
  }

  let layoutMode: string | undefined;
  let validationInput: unknown = parsedJson;
  if (
    parsedJson &&
    typeof parsedJson === 'object' &&
    !Array.isArray(parsedJson)
  ) {
    const record = parsedJson as Record<string, unknown>;
    const bootstrap = record.bootstrap;
    if (bootstrap && typeof bootstrap === 'object' && !Array.isArray(bootstrap)) {
      const bootstrapRecord = bootstrap as Record<string, unknown>;
      const mode = bootstrapRecord.layout_mode;
      if (typeof mode === 'string') layoutMode = mode;
      if (mode === 'default_v1.8') {
        validationInput = {
          ...record,
          bootstrap: { ...bootstrapRecord, layout_mode: 'default_v1.7' },
        };
      }
    }
  }

  const validated = FlowConfigSchema.safeParse(validationInput);
  if (!validated.success) {
    const first = validated.error.issues[0];
    const path = first?.path?.join('.') || 'root';
    throw new Error(
      `flow.json failed schema validation at ${path}: ${first?.message ?? 'invalid'}`,
    );
  }
  const relativeFlowPath = relative(root, flowFilePath).replace(/\\/g, '/');
  return {
    flow: validated.data,
    layoutMode: layoutMode ?? validated.data.bootstrap.layout_mode,
    flowFilePath,
    relativeFlowPath,
  };
}

function resolveInsideProject(
  projectRoot: string,
  candidate: string,
  label: string,
): string {
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    throw new Error(`${label} path must be non-empty`);
  }
  const root = resolve(projectRoot);
  let relativePath = candidate.trim().replace(/\\/g, '/');
  if (isAbsolute(relativePath)) {
    const rel = relative(root, resolve(relativePath));
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`${label} escapes projectRoot`);
    }
    relativePath = rel === '' ? '.' : rel.replace(/\\/g, '/');
  }
  try {
    return resolveContainedPath(root, relativePath, {
      ...(relativePath === '.' ? { allowRoot: true } : {}),
    });
  } catch (error) {
    throw new Error(
      `${label} path rejected: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function formatPreflightFailure(issues: PreflightIssue[]): string {
  const errors = issues.filter((issue) => issue.severity === 'error');
  return errors
    .map((issue) => `${issue.code}: ${issue.message}`)
    .join('; ');
}

function pickAdapterKeyForNode(
  node: RunnerFlowNode,
  providers: Record<string, ProviderEndpointConfig>,
  adapters: Record<string, WorkerAdapter>,
): string {
  const nodeRecord = node as unknown as Record<string, unknown>;
  const model =
    typeof node.pinned_model === 'string'
      ? node.pinned_model
      : typeof nodeRecord.model === 'string'
        ? nodeRecord.model
        : '';
  const slash = model.indexOf('/');
  const providerId = slash > 0 ? model.slice(0, slash) : '';
  if (providerId === 'opencode' || providerId.startsWith('opencode_')) {
    if (adapters.opencode) return 'opencode';
  }
  if (providerId && providers[providerId] && adapters.openai_compat) {
    return 'openai_compat';
  }
  const explicit =
    nodeRecord.adapter ??
    nodeRecord.driver ??
    nodeRecord.worker_adapter ??
    nodeRecord.provider;
  if (typeof explicit === 'string' && adapters[explicit]) return explicit;
  if (adapters.openai_compat) return 'openai_compat';
  if (adapters.opencode) return 'opencode';
  return Object.keys(adapters)[0] ?? 'openai_compat';
}

interface PreparedWorkspace {
  projectRoot: string;
  flow: FlowConfig;
  layoutMode: string;
  sorcheDir: string;
  dbPath: string;
  stateDir: string;
  runsRoot: string;
  progressPath: string;
  integrationWorktree: string;
  workspaceRoot: string;
  loadedProviders: LoadedProvidersResult;
  adapters: Record<string, WorkerAdapter>;
  rateLimiters: Record<string, SharedRateLimiter>;
  preflight: WorkspacePreflightSummary;
}

interface ActiveWorkspace {
  runtime: SOrcheRuntimeState;
  prepared: PreparedWorkspace;
}

function emptyLoadedProviders(): LoadedProvidersResult {
  return {
    providers: {},
    providerRegistry: {},
    providerIds: [],
    rateLimiters: {},
    adapters: {},
  };
}

function applyModelOverride(
  flow: FlowConfig,
  modelOverride?: string,
): FlowConfig {
  if (!modelOverride) return flow;
  let cloned: FlowConfig;
  try {
    cloned = JSON.parse(JSON.stringify(flow)) as FlowConfig;
  } catch {
    cloned = { ...flow };
  }
  const record = cloned as unknown as RunnerFlowConfig &
    Record<string, unknown>;
  record.default_model = modelOverride;
  if (Array.isArray(record.nodes)) {
    record.nodes = record.nodes.map((node) => ({
      ...node,
      pinned_model: modelOverride,
    }));
  }
  return cloned;
}

async function prepareWorkspace(
  options: BootSOrcheServerOptions,
  projectRootInput: string,
  env: HostEnv,
): Promise<PreparedWorkspace> {
  const projectRoot = resolve(projectRootInput);
  const loadedFlow = discoverAndValidateFlow(projectRoot, options.flowPath);
  const { flow, layoutMode } = loadedFlow;

  let preflightOk = true;
  let preflightIssues: PreflightIssue[] = [];
  try {
    const preflight = await runPreflight(projectRoot, options.flowPath);
    preflightOk = preflight.ok;
    preflightIssues = preflight.issues;
  } catch (error) {
    preflightOk = false;
    preflightIssues = [
      {
        severity: 'error',
        code: 'preflight_exception',
        message: error instanceof Error ? error.message : String(error),
      } as PreflightIssue,
    ];
  }
  if (options.skipPreflight !== true && !preflightOk) {
    throw new Error(
      `Preflight failed: ${formatPreflightFailure(preflightIssues)}`,
    );
  }
  const preflight: WorkspacePreflightSummary = {
    ok: preflightOk,
    issues: preflightIssues.map((issue) => ({
      severity: issue.severity,
      code: issue.code,
      message: issue.message,
      ...(issue.path !== undefined ? { path: issue.path } : {}),
    })),
  };

  const sorcheDirPath = resolveInsideProject(
    projectRoot,
    flow.bootstrap.sorche_dir,
    'sorcheDir',
  );
  const dbPath = resolveInsideProject(
    projectRoot,
    options.dbPath ?? 'sorche.db',
    'dbPath',
  );
  const stateDir = resolveInsideProject(
    projectRoot,
    options.stateDir ?? flow.parallel.state_dir,
    'stateDir',
  );
  const runsRoot = resolveInsideProject(
    projectRoot,
    options.runsRoot ?? `${flow.bootstrap.sorche_dir.replace(/\/+$/, '')}/runs`,
    'runsRoot',
  );
  const progressPath = resolveInsideProject(
    projectRoot,
    options.progressPath ?? flow.governance.progress.path,
    'progressPath',
  );
  const integrationWorktree = resolveInsideProject(
    projectRoot,
    options.integrationWorktree ?? flow.parallel.integration_worktree,
    'integrationWorktree',
  );
  const workspaceRoot = options.workspaceRoot
    ? resolveInsideProject(projectRoot, options.workspaceRoot, 'workspaceRoot')
    : sorcheDirPath;

  const loadedProviders = loadProvidersFromEnv(env, {
    laneStartStaggerMs: flow.parallel.lane_start_stagger_ms,
    sandboxConfig: (flow.sandbox ?? DEFAULT_SANDBOX_CONFIG) as SandboxConfig,
    projectRoot,
    worktreeRoot: integrationWorktree,
    ...(options.fetcher ? { fetcher: options.fetcher } : {}),
  });
  const adapters: Record<string, WorkerAdapter> = {
    ...loadedProviders.adapters,
    ...(options.adapters ?? {}),
  };
  const rateLimiters = {
    ...loadedProviders.rateLimiters,
    ...(options.rateLimiters ?? {}),
  };
  return {
    projectRoot,
    flow,
    layoutMode,
    sorcheDir: flow.bootstrap.sorche_dir,
    dbPath,
    stateDir,
    runsRoot,
    progressPath,
    integrationWorktree,
    workspaceRoot,
    loadedProviders,
    adapters,
    rateLimiters,
    preflight,
  };
}

function createActiveWorkspace(
  prepared: PreparedWorkspace,
  options: BootSOrcheServerOptions,
): ActiveWorkspace {
  let store: ScopeStore | undefined;
  let ledger: TelemetryLedger | undefined;
  try {
    store = new ScopeStoreClass({
      dbPath: prepared.dbPath,
      stateDir: prepared.stateDir,
      repoRoot: prepared.projectRoot,
      progressPath: prepared.progressPath,
      runsRoot: prepared.runsRoot,
      autoReclaimCleanLease:
        prepared.flow.parallel.auto_reclaim_clean_lease,
    });
    ledger = TelemetryLedger.open(prepared.dbPath, prepared.runsRoot);
    const runtime: SOrcheRuntimeState = {
      projectRoot: prepared.projectRoot,
      store,
      ledger,
      workspaceRoot: prepared.workspaceRoot,
      sorcheDir: prepared.sorcheDir,
      providerIds: prepared.loadedProviders.providerIds,
      layoutMode: prepared.layoutMode,
      parallelEnabled: prepared.flow.parallel.enabled === true,
    };
    const makeRunner = (overrides: {
      runId?: string;
      modelOverride?: string;
    }): Runner => {
      const flowForRun = applyModelOverride(
        prepared.flow,
        overrides.modelOverride,
      );
      const runner = createRunner({
        flow: flowForRun as unknown as RunnerFlowConfig,
        projectRoot: prepared.projectRoot,
        store: store!,
        ledger: ledger!,
        adapters: prepared.adapters,
        resolveAdapter: (node: RunnerFlowNode, _scope?: ScopeRecord) =>
          pickAdapterKeyForNode(
            node,
            prepared.loadedProviders.providers,
            prepared.adapters,
          ),
        rateLimiters: prepared.rateLimiters,
        runsRoot: prepared.runsRoot,
        integrationBranch: flowForRun.parallel.integration_branch,
        integrationWorktree: prepared.integrationWorktree,
        preflight: options.skipPreflight !== true,
        skipPreflight: options.skipPreflight === true,
        ...(overrides.runId ? { runId: overrides.runId } : {}),
      });
      runtime.runner = runner;
      return runner;
    };
    runtime.createRunner = (overrides) =>
      makeRunner({
        ...(overrides.runId !== undefined
          ? { runId: overrides.runId }
          : {}),
        ...(overrides.modelOverride !== undefined
          ? { modelOverride: overrides.modelOverride }
          : {}),
      });
    runtime.runner = makeRunner(
      options.runId ? { runId: options.runId } : {},
    );
    return { runtime, prepared };
  } catch (error) {
    try {
      ledger?.close();
    } catch {
      // ignore
    }
    try {
      store?.close();
    } catch {
      // ignore
    }
    throw error;
  }
}

async function disposeActiveWorkspace(
  active: ActiveWorkspace | null,
): Promise<void> {
  if (!active) return;
  try {
    await active.runtime.runner?.abortRun();
  } catch {
    // ignore abort errors during close
  }
  try {
    active.runtime.ledger.close();
  } catch {
    // ignore ledger close errors
  }
  try {
    active.runtime.store.close();
  } catch {
    // ignore store close errors
  }
}

function readRecentProjects(filePath: string): string[] {
  try {
    if (!existsSync(filePath)) return [];
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    let rawList: unknown;
    if (Array.isArray(parsed)) {
      rawList = parsed;
    } else if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      rawList = record.projects ?? record.recentProjects ?? record.recent;
    }
    if (!Array.isArray(rawList)) return [];
    const out: string[] = [];
    for (const item of rawList) {
      if (typeof item === 'string' && item.trim() !== '' && !out.includes(item)) {
        out.push(item);
      }
    }
    return out.slice(0, 50);
  } catch {
    return [];
  }
}

function persistRecentProject(
  filePath: string,
  projectRoot: string,
): string[] {
  const normalized = resolve(projectRoot);
  const next = [
    normalized,
    ...readRecentProjects(filePath).filter(
      (entry) => resolve(entry) !== normalized,
    ),
  ].slice(0, 20);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      `${JSON.stringify({ projects: next, recentProjects: next }, null, 2)}\n`,
      'utf8',
    );
  } catch {
    // Recent-project persistence is best effort.
  }
  return next;
}

function envWithProjectParentDotEnv(
  baseEnv: HostEnv,
  projectRoot: string,
): HostEnv {
  try {
    return loadHostEnvFile({
      projectRoot,
      sorcheRepoRoot: projectRoot,
      baseEnv,
    });
  } catch {
    return { ...baseEnv };
  }
}

/** Boot the full SOrche server (Control Plane + API + WS). */
export async function bootSOrcheServer(
  options: BootSOrcheServerOptions = {},
): Promise<BootSOrcheServerResult> {
  const env = options.env ?? (process.env as HostEnv);
  const hostname =
    options.hostname ?? options.host ?? env.SORCHE_HOST ?? DEFAULT_HOST;
  const port =
    options.port ??
    (env.SORCHE_PORT !== undefined && env.SORCHE_PORT.trim() !== ''
      ? Number(env.SORCHE_PORT)
      : DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${String(port)}`);
  }

  const envStaticDir =
    env.SORCHE_WEB_DIST && env.SORCHE_WEB_DIST.trim() !== ''
      ? env.SORCHE_WEB_DIST.trim()
      : undefined;
  const repoStaticDir = resolve(SORCHE_REPO_ROOT, 'apps/web/dist');
  const staticDir =
    options.staticDir !== undefined
      ? resolve(options.staticDir)
      : envStaticDir !== undefined
        ? resolve(envStaticDir)
        : existsSync(resolve(repoStaticDir, 'index.html'))
          ? repoStaticDir
          : undefined;

  const recentProjectsPath = options.recentProjectsPath
    ? resolve(options.recentProjectsPath)
    : resolve(homedir(), '.config', 'sorche', 'recent.json');

  let activeWorkspace: ActiveWorkspace | null = null;
  let preflightSummary: WorkspacePreflightSummary | null = null;
  const shouldOpenInitial =
    options.idle !== true &&
    typeof options.projectRoot === 'string' &&
    options.projectRoot.trim() !== '';
  if (shouldOpenInitial) {
    const prepared = await prepareWorkspace(
      options,
      options.projectRoot!,
      env,
    );
    activeWorkspace = createActiveWorkspace(prepared, options);
    preflightSummary = prepared.preflight;
  }

  const getRuntime = (): SOrcheRuntimeState | null =>
    activeWorkspace ? activeWorkspace.runtime : null;

  const buildSummary = (): WorkspaceSummary => ({
    opened: activeWorkspace !== null,
    projectRoot: activeWorkspace ? activeWorkspace.runtime.projectRoot : null,
    layoutMode: activeWorkspace ? activeWorkspace.prepared.layoutMode : null,
    providerIds: activeWorkspace
      ? [...activeWorkspace.prepared.loadedProviders.providerIds]
      : [],
    preflight: preflightSummary,
    recentProjects: readRecentProjects(recentProjectsPath),
  });

  const closeActiveWorkspace = async (): Promise<void> => {
    const old = activeWorkspace;
    activeWorkspace = null;
    preflightSummary = null;
    await disposeActiveWorkspace(old);
  };

  let workspaceOpQueue: Promise<unknown> = Promise.resolve();
  const runWorkspaceOp = <T>(op: () => Promise<T>): Promise<T> => {
    const result = workspaceOpQueue.then(op, op);
    workspaceOpQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const workspaceBridge: WorkspaceBridge = {
    summary: () => buildSummary(),
    open: (projectRootInput) =>
      runWorkspaceOp(async () => {
        if (
          typeof projectRootInput !== 'string' ||
          projectRootInput.trim() === ''
        ) {
          return {
            ok: false,
            status: 400,
            error: 'Invalid project directory',
          };
        }
        const root = resolve(projectRootInput.trim());
        try {
          if (!existsSync(root) || !statSync(root).isDirectory()) {
            return {
              ok: false,
              status: 400,
              error: 'Project directory does not exist',
            };
          }
        } catch {
          return {
            ok: false,
            status: 400,
            error: 'Project directory does not exist',
          };
        }
        let envForOpen: HostEnv = env;
        let prepared: PreparedWorkspace;
        try {
          envForOpen = envWithProjectParentDotEnv(env, root);
          prepared = await prepareWorkspace(options, root, envForOpen);
        } catch (error) {
          const message = redactHostSecrets(
            error instanceof Error ? error.message : String(error),
            envForOpen,
          );
          return {
            ok: false,
            status: 400,
            error: message || 'Failed to open project',
          };
        }
        let created: ActiveWorkspace;
        try {
          await closeActiveWorkspace();
          created = createActiveWorkspace(prepared, options);
        } catch (error) {
          const message = redactHostSecrets(
            error instanceof Error ? error.message : String(error),
            envForOpen,
          );
          return {
            ok: false,
            status: 400,
            error: message || 'Failed to open project',
          };
        }
        activeWorkspace = created;
        preflightSummary = prepared.preflight;
        persistRecentProject(recentProjectsPath, root);
        return {
          ok: true,
          projectRoot: root,
          summary: buildSummary(),
        };
      }),
    close: () =>
      runWorkspaceOp(async () => {
        await closeActiveWorkspace();
        return { ok: true, summary: buildSummary() };
      }),
  };

  let apiHandle: SOrcheApiHandle | undefined;
  let server: Bun.Server<unknown>;
  try {
    apiHandle = createSOrcheApp({
      getRuntime,
      workspace: workspaceBridge,
      hostname,
      port,
      ...(staticDir !== undefined ? { staticDir } : {}),
      ...(options.maxBoardEvents !== undefined
        ? { maxBoardEvents: options.maxBoardEvents }
        : {}),
    });
    server = apiHandle.start(port, hostname) as unknown as Bun.Server<unknown>;
  } catch (error) {
    try {
      apiHandle?.stop();
    } catch {
      // ignore
    }
    await closeActiveWorkspace();
    throw error;
  }

  const actualPort =
    Number((server as unknown as { port?: number }).port) || port;
  const url = `http://${hostname}:${actualPort}`;
  const wsUrl = `ws://${hostname}:${actualPort}/ws/board`;

  let placeholder:
    | {
        store: ScopeStore;
        ledger: TelemetryLedger;
        runner: Runner;
      }
    | undefined;
  const ensurePlaceholder = () => {
    if (placeholder) return placeholder;
    const store = new ScopeStoreClass({ dbPath: ':memory:' });
    const ledger = new TelemetryLedger();
    const runner = createRunner({
      flow: {} as RunnerFlowConfig,
      projectRoot: options.projectRoot
        ? resolve(options.projectRoot)
        : resolve(SORCHE_REPO_ROOT),
      store,
      ledger,
      adapters: {},
    });
    placeholder = { store, ledger, runner };
    return placeholder;
  };

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      try {
        await closeActiveWorkspace();
      } catch {
        // ignore workspace shutdown errors
      }
      try {
        apiHandle?.stop();
      } catch {
        // ignore server stop errors
      }
      try {
        placeholder?.ledger.close();
      } catch {
        // ignore ledger close errors
      }
      try {
        placeholder?.store.close();
      } catch {
        // ignore store close errors
      }
    })();
    return shutdownPromise;
  };

  return {
    server,
    port: actualPort,
    url,
    wsUrl,
    get store() {
      return activeWorkspace
        ? activeWorkspace.runtime.store
        : ensurePlaceholder().store;
    },
    get ledger() {
      return activeWorkspace
        ? activeWorkspace.runtime.ledger
        : ensurePlaceholder().ledger;
    },
    get runner() {
      return (
        activeWorkspace?.runtime.runner ?? ensurePlaceholder().runner
      );
    },
    app: apiHandle.app,
    shutdown,
    get layoutMode() {
      return activeWorkspace ? activeWorkspace.prepared.layoutMode : 'idle';
    },
    get providers() {
      return activeWorkspace
        ? activeWorkspace.prepared.loadedProviders
        : emptyLoadedProviders();
    },
    get opened() {
      return activeWorkspace !== null;
    },
    get projectRoot() {
      return activeWorkspace ? activeWorkspace.runtime.projectRoot : null;
    },
  };
}

/** Desktop helper: boots idle unless a projectRoot is explicitly provided. */
export async function bootSOrcheDesktopServer(
  options: BootSOrcheServerOptions = {},
): Promise<BootSOrcheServerResult> {
  return bootSOrcheServer(options);
}

export interface LoadHostEnvFileOptions {
  /** Explicit --env-file path; fails loud when missing. */
  envFile?: string;
  /** Current --project root (used to find its parent ../.env). */
  projectRoot?: string;
  /** SOrche repository root (used to find its parent ../.env). */
  sorcheRepoRoot?: string;
  /** Base environment (defaults to process.env); existing non-empty keys win. */
  baseEnv?: HostEnv;
}

/**
 * Parse a dotenv-style file and merge it onto a base environment without
 * overwriting existing non-empty keys. Value contents are never logged.
 */
export function loadHostEnvFile(
  options: LoadHostEnvFileOptions = {},
): HostEnv {
  const baseEnv = options.baseEnv ?? (process.env as HostEnv);
  const merged: HostEnv = { ...baseEnv };

  const applyFile = (filePath: string): void => {
    const content = readFileSync(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/\r$/, '').trim();
      if (line === '' || line.startsWith('#')) continue;
      const withoutExport = line.startsWith('export ')
        ? line.slice('export '.length).trimStart()
        : line;
      const eq = withoutExport.indexOf('=');
      if (eq <= 0) continue;
      const key = withoutExport.slice(0, eq).trim();
      if (key === '') continue;
      let value = withoutExport.slice(eq + 1).trim();
      if (
        value.length >= 2 &&
        ((value.startsWith("'") && value.endsWith("'")) ||
          (value.startsWith('"') && value.endsWith('"')))
      ) {
        value = value.slice(1, -1);
      }
      const existing = merged[key];
      if (typeof existing === 'string' && existing.trim() !== '') continue;
      merged[key] = value;
    }
  };

  if (options.envFile !== undefined) {
    const resolved = resolve(options.envFile);
    if (!existsSync(resolved)) {
      throw new Error(`Env file not found: ${resolved}`);
    }
    applyFile(resolved);
    return merged;
  }

  const candidates: string[] = [];
  const repoParentEnv = resolve(
    options.sorcheRepoRoot ?? SORCHE_REPO_ROOT,
    '../.env',
  );
  candidates.push(repoParentEnv);
  if (options.projectRoot) {
    const projectParentEnv = resolve(resolve(options.projectRoot), '../.env');
    if (resolve(projectParentEnv) !== resolve(repoParentEnv)) {
      candidates.push(projectParentEnv);
    }
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) applyFile(candidate);
  }
  return merged;
}

export interface CliArgs {
  projectRoot: string;
  port?: number;
  hostname?: string;
  preflightOnly: boolean;
  envFile?: string;
  idle: boolean;
}

export function parseCliArgs(argv: string[]): CliArgs {
  let projectRoot = process.cwd();
  let port: number | undefined;
  let hostname: string | undefined;
  let preflightOnly = false;
  let envFile: string | undefined;
  let idle = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--project') {
      const value = argv[++i];
      if (!value) throw new Error('--project requires a directory');
      projectRoot = resolve(value);
    } else if (arg === '--port') {
      const value = argv[++i];
      if (!value || !/^\d+$/.test(value)) throw new Error('--port requires a number');
      port = Number(value);
    } else if (arg === '--host') {
      const value = argv[++i];
      if (!value) throw new Error('--host requires an IP');
      hostname = value;
    } else if (arg === '--env-file') {
      const value = argv[++i];
      if (!value) throw new Error('--env-file requires a path');
      envFile = value;
    } else if (arg === '--preflight-only') {
      preflightOnly = true;
    } else if (arg === '--idle') {
      idle = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { projectRoot, port, hostname, preflightOnly, envFile, idle };
}

async function runCli(): Promise<void> {
  let env = process.env as HostEnv;
  try {
    const args = parseCliArgs(process.argv.slice(2));
    env = loadHostEnvFile({
      ...(args.envFile !== undefined ? { envFile: args.envFile } : {}),
      ...(args.idle ? {} : { projectRoot: args.projectRoot }),
      baseEnv: env,
    });
    if (args.preflightOnly) {
      const result = await runPreflight(args.projectRoot);
      const summary = {
        ok: result.ok,
        issues: result.issues.map((issue) => ({
          severity: issue.severity,
          code: issue.code,
          message: issue.message,
          ...(issue.path !== undefined ? { path: issue.path } : {}),
        })),
      };
      console.log(JSON.stringify(summary, null, 2));
      process.exit(result.ok ? 0 : 1);
    }
    const booted = await bootSOrcheServer({
      ...(args.idle ? { idle: true } : { projectRoot: args.projectRoot }),
      ...(args.port !== undefined ? { port: args.port } : {}),
      ...(args.hostname !== undefined ? { hostname: args.hostname } : {}),
      env,
    });
    console.log(
      JSON.stringify({
        ok: true,
        url: booted.url,
        wsUrl: booted.wsUrl,
        port: booted.port,
        opened: booted.opened,
      }),
    );
    let shuttingDown = false;
    const handleSignal = (): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      void booted
        .shutdown()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    };
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        ok: false,
        error: redactHostSecrets(message, env),
      }),
    );
    process.exit(1);
  }
}

if (import.meta.main) {
  void runCli();
}
