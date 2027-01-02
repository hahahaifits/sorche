#!/usr/bin/env bun
/**
 * Unified live smoke harness for SOrche.
 *
 * Modes:
 *   --mode board  Zero-token interactive board/telemetry verification.
 *   --mode llm    Real provider + bwrap + host gate + _integration merge queue.
 *
 * Every invocation builds a disposable git repo under
 * `/tmp/sorche-smoke-<mode>-<timestamp>` and never touches this repository or
 * its `sorche.db`.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  bootSOrcheServer,
  loadHostEnvFile,
  type BootSOrcheServerResult,
} from '../apps/server/src/index';
import type { ScopeStatus } from '../apps/server/src/engine/scope-store';

const DEFAULT_PORT = 4310;
const DEFAULT_LLM_MODEL = 'opencode-go/deepseek-v4.1-flash';
const BOARD_RUN_ID = 'smoke-board-1';
const LLM_RUN_ID = 'smoke-llm-1';

type Mode = 'board' | 'llm';

interface CliOptions {
  mode: Mode;
  port: number;
  model?: string;
  keepTmp: boolean;
  envFile?: string;
}

const USAGE = `Usage:
  bun run scripts/live-smoke.ts --mode board [--port 4310] [--env-file <path>] [--keep-tmp]
  bun run scripts/live-smoke.ts --mode llm [--model <provider/model>] [--port 4310] [--env-file <path>] [--keep-tmp]

Host env: ../.env (parent of Project_Sorche) is loaded automatically when present;
--env-file <path> loads an explicit file instead and fails loud if missing.

Examples:
  bun run scripts/live-smoke.ts --mode board
  bun run scripts/live-smoke.ts --mode llm
  bun run scripts/live-smoke.ts --mode llm --model opencode-go/deepseek-v4.1-flash
  bun run scripts/live-smoke.ts --mode llm --model openrouter/deepseek/deepseek-v4.1-flash
  bun run scripts/live-smoke.ts --mode llm --model ollama/qwen2.5-coder:7b
  bun run scripts/live-smoke.ts --mode llm --env-file /etc/sorche/smoke.env`;

function parseArgs(argv: string[]): CliOptions {
  let mode: Mode | undefined;
  let port = DEFAULT_PORT;
  let model: string | undefined;
  let keepTmp = false;
  let envFile: string | undefined;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--mode') {
      const value = argv[++index];
      if (value !== 'board' && value !== 'llm') {
        throw new Error('--mode must be "board" or "llm"');
      }
      mode = value;
    } else if (arg === '--port') {
      const value = argv[++index];
      if (!value || !/^\d+$/.test(value)) {
        throw new Error('--port requires a numeric port');
      }
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error('--port must be between 1 and 65535');
      }
      port = parsed;
    } else if (arg === '--model') {
      const value = argv[++index];
      if (!value || value.trim() === '') {
        throw new Error('--model requires a provider/model reference');
      }
      model = value.trim();
    } else if (arg === '--env-file') {
      const value = argv[++index];
      if (!value || value.trim() === '') {
        throw new Error('--env-file requires a path');
      }
      envFile = value.trim();
    } else if (arg === '--keep-tmp') {
      keepTmp = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!mode) throw new Error('--mode is required ("board" or "llm")');
  if (mode === 'llm') {
    if (!model) model = DEFAULT_LLM_MODEL;
    if (!model.includes('/')) {
      throw new Error(
        `--model must use <provider>/<model> form (default: ${DEFAULT_LLM_MODEL})`,
      );
    }
  }
  return {
    mode,
    port,
    ...(model ? { model } : {}),
    keepTmp,
    ...(envFile !== undefined ? { envFile } : {}),
  };
}

interface GitResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function tryGit(cwd: string, args: string[]): GitResult {
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ),
    GIT_TERMINAL_PROMPT: '0',
  };
  const proc = Bun.spawnSync(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function runGit(cwd: string, args: string[]): string {
  const result = tryGit(cwd, args);
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return result.stdout;
}

function writeRepoFile(root: string, relativePath: string, content: string): void {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

function initGitRepo(root: string): void {
  runGit(root, ['init', '-b', 'main']);
  runGit(root, ['config', 'user.name', 'SOrche Smoke']);
  runGit(root, ['config', 'user.email', 'sorche-smoke@localhost']);
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '--no-verify', '-m', 'initial smoke fixture']);
}

function createTempRepo(mode: Mode): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 14);
  let target = `/tmp/sorche-smoke-${mode}-${stamp}`;
  let suffix = 1;
  while (existsSync(target)) {
    target = `/tmp/sorche-smoke-${mode}-${stamp}-${suffix++}`;
  }
  mkdirSync(target, { recursive: true });
  return target;
}

function renderProgressMarkdown(options: {
  runId: string;
  activeTitle: string;
  activeBody: string[];
}): string {
  return `# PROGRESS

Status markers: =ACT =DONE =TODO =WAIT =BLK.

## Ringkasan

- Bagian aktif: \`${options.activeTitle} =ACT\`
- Diperbarui: 2026-01-02T00:00:00Z
- Terblokir: —
- Gerbang tertunda: —

## Resume Pointer

- Run: \`${options.runId}\` | Mode eksekusi: branch | Worktree: \`workspace/worktrees/_integration\` | Commit: —
- Gate terakhir: — (retry: 0/3)
- Active cluster: —
- Active error refs: —
- Extension queue terkait: —
- Next atomic action: —
- Read budget (minimal): —

## Keputusan terkunci (taktis)

—

## Temuan

—

### ${options.activeTitle} =ACT

${options.activeBody.join('\n')}
`;
}

function buildFlowJson(options: {
  mode: Mode;
  model?: string;
}): Record<string, unknown> {
  const pinnedModel = options.mode === 'llm' ? (options.model ?? null) : null;
  const baseExecutor = {
    id: 'executor',
    role: 'executor',
    pinned_model: pinnedModel,
    escalation_model: null,
    max_retries: 1,
    allowed_paths: ['src/**'],
    denied_paths: ['tests/**'],
    skills: [],
    gate_cmd: 'bun test',
    budget_soft_usd: 0.25,
  };

  // Parallel lane worktrees share the base tests/ tree, so each scope routes
  // to a node whose lane gate runs its own test file. The default `executor`
  // node keeps the full `bun test` gate from the flow spec.
  const nodes =
    options.mode === 'llm'
      ? [
          baseExecutor,
          {
            ...baseExecutor,
            id: 'scope-math',
            allowed_paths: ['src/math.ts'],
            gate_cmd: 'bun test tests/math.test.ts',
          },
          {
            ...baseExecutor,
            id: 'scope-strings',
            allowed_paths: ['src/strings.ts'],
            gate_cmd: 'bun test tests/strings.test.ts',
          },
        ]
      : [baseExecutor];

  return {
    version: '1.8',
    router: {
      mode: 'full_loop',
      default_escalation_threshold: 2,
    },
    parallel: {
      enabled: true,
      max_parallel_lanes: 2,
      max_concurrent_gates: 1,
      lane_start_stagger_ms: 250,
      state_dir: 'workspace/state/scopes',
      integration_branch: 'sorche/integration',
      integration_worktree: 'workspace/worktrees/_integration',
      lease_heartbeat_ms: 5000,
      lease_stale_timeout_ms: 30000,
      auto_reclaim_clean_lease: true,
      merge_strategy: 'rebase_merge',
      max_rebase_attempts: 3,
      detect_semantic_stale_base: true,
      detect_wfg_deadlock: true,
      global_serialized_paths: [],
      progress_projection_mode: 'board_fence',
      wait_on_locked_origin: true,
      budget_per_lane_usd: 0.25,
      budget_total_run_usd: 0.5,
    },
    bootstrap: {
      layout_mode: 'custom_layout',
      brief_dir: 'docs/brief',
      sorche_dir: 'workspace',
      require_user_signoff: false,
      freeze_after_signoff: [],
    },
    docs: {
      index_path: 'docs/INDEX.md',
      modules_dir: 'docs/modules',
      validate_ref_links_in_gate: false,
      max_doc_hops: 2,
      human_only_tag: '[human-only]',
    },
    sandbox: {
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
    },
    error_recovery: {
      entry_node: null,
      respect_graph_edges: true,
      max_scope_redirects: 2,
      context_fetch: {
        include_linked_docs: true,
        include_error_playbook: true,
        source_slice_lines_radius: 25,
        exclude_files: [
          'workspace/governance/ROADMAP.md',
          'workspace/runs/**',
          'sorche.db*',
          '.env*',
        ],
      },
      fallback_router: {
        enabled: false,
        steps: [
          'docs_ref_lookup',
          'ast_import_trace',
          'fts5_error_search',
          'human_queue',
        ],
        allow_cross_cluster_auto_write: false,
      },
    },
    nodes,
    edges: [],
    module_groups: [],
    knowledge_limits: {
      max_registry_symbols: 30,
      max_registry_bytes: 12288,
      max_registry_lines: 300,
      max_error_matches_injected: 2,
      max_fail_after_reuse: 2,
    },
    extension_policy: {
      intra_cluster_compatible: 'auto_branch',
      cross_gate_or_breaking: 'human_queue',
    },
    governance: {
      status_markers: {
        active: '=ACT',
        done: '=DONE',
        todo: '=TODO',
        wait: '=WAIT',
        blocked: '=BLK',
      },
      agents: {
        default_scope: 'global',
        global_path: 'workspace/governance/AGENTS.md',
        node_overrides: {},
      },
      progress: {
        enabled: true,
        path: 'workspace/governance/docs/PROGRESS.md',
        enforce_single_active: true,
        auto_sync_pointer: true,
        archive_done_details: true,
      },
      roadmap: {
        enabled: false,
        path: 'workspace/governance/ROADMAP.md',
        inject_into_ai_context: false,
        cache_drop_floor: 0.85,
        digest_triggers: [],
      },
    },
  };
}

function buildBoardFixture(root: string): void {
  writeRepoFile(
    root,
    'workspace/governance/AGENTS.md',
    `# SOrche Board Smoke Governance

Use the scope board and telemetry views to inspect progress.
Never write outside the active scope.
`,
  );
  writeRepoFile(
    root,
    'workspace/governance/docs/PROGRESS.md',
    renderProgressMarkdown({
      runId: BOARD_RUN_ID,
      activeTitle: 'scope-api',
      activeBody: [
        '- Scope: scope-api',
        '- Goal: implement REST endpoints and make tests/api.test.ts pass.',
        '- Finding: stale_base detected before rebase; awaiting completion.',
      ],
    }),
  );
  writeRepoFile(
    root,
    'workspace/flows/flow.json',
    `${JSON.stringify(buildFlowJson({ mode: 'board' }), null, 2)}\n`,
  );
  writeRepoFile(
    root,
    `workspace/runs/${BOARD_RUN_ID}/quarantine-scope-legacy.patch`,
    `diff --git a/src/legacy.ts b/src/legacy.ts
--- a/src/legacy.ts
+++ b/src/legacy.ts
@@ -1,2 +1,2 @@
-export const legacy = true;
+export const legacy = false;
`,
  );
  initGitRepo(root);
}

function buildLlmFixture(root: string, model: string): void {
  writeRepoFile(
    root,
    'src/math.ts',
    'export function add(a: number, b: number): number { return 0; }\n',
  );
  writeRepoFile(
    root,
    'tests/math.test.ts',
    `import { expect, test } from 'bun:test';
import { add } from '../src/math';

test('add sums two numbers', () => {
  expect(add(2, 3)).toBe(5);
  expect(add(-1, 4)).toBe(3);
});
`,
  );
  writeRepoFile(
    root,
    'src/strings.ts',
    'export function slugify(input: string): string { return ""; }\n',
  );
  writeRepoFile(
    root,
    'tests/strings.test.ts',
    `import { expect, test } from 'bun:test';
import { slugify } from '../src/strings';

test('slugify normalizes text', () => {
  expect(slugify('Hello World!')).toBe('hello-world');
});
`,
  );
  writeRepoFile(
    root,
    'workspace/governance/AGENTS.md',
    `# SOrche Live LLM Executor Instructions

You are executing one scope in an isolated git worktree.

- Use \`read_file\` to inspect the scoped source file and its test file.
- Use \`write_file\` to update only files inside your activeScope RW paths.
- Use \`run_shell\` to run \`bun test\` (or the scoped test command) and verify.
- Make \`bun test\` pass without editing anything under \`tests/**\`.
- Respond with a concise summary of the changed file and gate result.
`,
  );
  writeRepoFile(
    root,
    'workspace/governance/docs/PROGRESS.md',
    renderProgressMarkdown({
      runId: LLM_RUN_ID,
      activeTitle: 'Active Task',
      activeBody: [
        '- Implement src/math.ts and src/strings.ts so their tests pass.',
        '- Use read_file, write_file, and run_shell inside the sandbox.',
        '- Never edit files under tests/**.',
      ],
    }),
  );
  writeRepoFile(
    root,
    'workspace/flows/flow.json',
    `${JSON.stringify(buildFlowJson({ mode: 'llm', model }), null, 2)}\n`,
  );
  initGitRepo(root);
}

const ENV_FILE_HINT =
  'Put keys in ../.env (parent of Project_Sorche) or pass --env-file <path>.';

const KNOWN_PROVIDER_ENV: Record<string, string> = {
  openrouter: 'OPENROUTER_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  groq: 'GROQ_API_KEY',
  local_llamacpp: 'LLAMACPP_BASE_URL',
  ollama: 'OLLAMA_BASE_URL',
};

function expectedEnvCandidates(providerId: string): string[] | undefined {
  if (providerId === 'opencode-go') {
    return ['OPENCODE_GO_API_KEY', 'OPENCODE_API_KEY'];
  }
  const goNumbered = providerId.match(/^opencode-go_(\d+)$/);
  if (goNumbered) {
    const index = Number(goNumbered[1]);
    if (index >= 2 && index <= 10) {
      return [`OPENCODE_GO_API_KEY_${index}`, `OPENCODE_API_KEY_${index}`];
    }
  }
  if (KNOWN_PROVIDER_ENV[providerId]) return [KNOWN_PROVIDER_ENV[providerId]!];
  const numbered = providerId.match(/^openrouter_(\d+)$/);
  if (numbered) {
    const index = Number(numbered[1]);
    if (index >= 2 && index <= 50) return [`OPENROUTER_API_KEY_${index}`];
  }
  return undefined;
}

interface ProviderOverrideSummary {
  id?: string;
  apiKey?: string;
  apiKeyEnv?: string;
}

function parseOverrideSummaries(raw: string | undefined): ProviderOverrideSummary[] {
  if (!raw || raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const entries: Array<{ mapKey?: string; value: unknown }> = [];
  if (Array.isArray(parsed)) {
    for (const item of parsed) entries.push({ value: item });
  } else if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>;
    const nested = record.providers;
    if (nested !== undefined) {
      if (Array.isArray(nested)) {
        for (const item of nested) entries.push({ value: item });
      } else if (nested && typeof nested === 'object') {
        for (const [key, value] of Object.entries(
          nested as Record<string, unknown>,
        )) {
          entries.push({ mapKey: key, value });
        }
      }
    } else {
      for (const [key, value] of Object.entries(record)) {
        entries.push({ mapKey: key, value });
      }
    }
  }
  const results: ProviderOverrideSummary[] = [];
  for (const entry of entries) {
    if (!entry.value || typeof entry.value !== 'object') continue;
    const value = entry.value as Record<string, unknown>;
    const idCandidate =
      value.id ?? value.name ?? value.providerId ?? entry.mapKey;
    const id = typeof idCandidate === 'string' ? idCandidate : undefined;
    const apiKeyRaw = value.apiKey ?? value.api_key;
    const apiKeyEnvRaw = value.apiKeyEnv ?? value.api_key_env;
    results.push({
      ...(id ? { id } : {}),
      ...(typeof apiKeyRaw === 'string' ? { apiKey: apiKeyRaw } : {}),
      ...(typeof apiKeyEnvRaw === 'string' ? { apiKeyEnv: apiKeyEnvRaw } : {}),
    });
  }
  return results;
}

function assertProviderConfiguredFromEnv(
  model: string,
  env: Record<string, string | undefined>,
): string {
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) {
    throw new Error(
      `--model must use "<provider>/<model-id>" form, received "${model}"`,
    );
  }
  const providerId = model.slice(0, slash);
  const override = parseOverrideSummaries(env.SORCHE_PROVIDERS_JSON).find(
    (entry) => entry.id === providerId,
  );
  if (override) {
    if (typeof override.apiKey === 'string' && override.apiKey.trim() !== '') {
      return providerId;
    }
    if (override.apiKeyEnv) {
      if ((env[override.apiKeyEnv] ?? '').trim() !== '') return providerId;
      throw new Error(
        `Missing required host env var "${override.apiKeyEnv}" for provider "${providerId}" (model "${model}"). Export ${override.apiKeyEnv} and retry. ${ENV_FILE_HINT}`,
      );
    }
    // Local endpoints configured without an API key need no env var.
    return providerId;
  }
  const envCandidates = expectedEnvCandidates(providerId);
  if (envCandidates && envCandidates.length > 0) {
    if (envCandidates.some((name) => (env[name] ?? '').trim() !== '')) {
      return providerId;
    }
    let hint: string;
    if (providerId === 'opencode-go') {
      hint = 'Export OPENCODE_API_KEY (or OPENCODE_GO_API_KEY) and retry.';
    } else if (envCandidates.length > 1) {
      hint = `Export ${envCandidates[0]} (or ${envCandidates[1]}) and retry.`;
    } else {
      hint = `Export ${envCandidates[0]} and retry.`;
    }
    throw new Error(
      `Missing required host env var ${envCandidates.map((name) => `"${name}"`).join(' or ')} for provider "${providerId}" (model "${model}"). ${hint} ${ENV_FILE_HINT}`,
    );
  }
  throw new Error(
    `Provider "${providerId}" is not configured. Use a built-in provider (openrouter/opencode-go/deepseek/nvidia/groq/local_llamacpp/ollama) with its host env var, or register "${providerId}" via SORCHE_PROVIDERS_JSON.`,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const json = (value: unknown): string => JSON.stringify(value, null, 2);

function bootBoardMode(
  tmpRepo: string,
  port: number,
  booted: BootSOrcheServerResult,
): ReturnType<typeof setTimeout>[] {
  const store = booted.store;
  store.upsertScope({
    scope_id: 'scope-auth',
    cluster: 'executor',
    status: '=DONE',
    phase: 'merged',
    sub_reason: '',
    paths_rw: ['src/auth.ts'],
    paths_ro: ['tests/auth.test.ts'],
    depends_on: [],
  });
  store.upsertScope({
    scope_id: 'scope-api',
    cluster: 'executor',
    status: '=ACT',
    phase: 'rebase',
    sub_reason: 'stale_base',
    paths_rw: ['src/api.ts'],
    paths_ro: ['tests/api.test.ts'],
    depends_on: ['scope-auth'],
  });
  store.upsertScope({
    scope_id: 'scope-billing',
    cluster: 'executor',
    status: '=WAIT',
    phase: 'waiting',
    sub_reason: 'dependency_wait',
    paths_rw: ['src/billing.ts'],
    paths_ro: ['tests/billing.test.ts'],
    depends_on: ['scope-api'],
  });
  store.upsertScope({
    scope_id: 'scope-legacy',
    cluster: 'executor',
    status: '=BLK',
    phase: 'merge',
    sub_reason: 'merge_conflict',
    paths_rw: ['src/legacy.ts'],
    paths_ro: ['tests/legacy.test.ts'],
    rebase_attempts: 1,
  });
  store.upsertScope({
    scope_id: 'scope-ui',
    cluster: 'executor',
    status: '=TODO',
    phase: '',
    sub_reason: '',
    paths_rw: ['src/ui.ts'],
    paths_ro: ['tests/ui.test.ts'],
    depends_on: ['scope-billing'],
  });

  const ledger = booted.ledger;
  const event = (
    input: Parameters<typeof ledger.recordEvent>[0],
  ): void => {
    ledger.recordEvent({ run_id: BOARD_RUN_ID, node_id: 'executor', ...input });
  };
  event({
    scope_id: 'scope-auth',
    event_type: 'read',
    payload: { path: 'src/auth.ts', start_line: 1, end_line: 40, bytes: 1180, truncated: false },
  });
  event({
    scope_id: 'scope-auth',
    event_type: 'edit',
    payload: { path: 'src/auth.ts', bytes: 940, created: false },
  });
  event({
    scope_id: 'scope-auth',
    event_type: 'usage',
    payload: {
      prompt_tokens: 1280,
      cached_tokens: 1024,
      completion_tokens: 192,
      estimated_cost_usd: 0.00042,
      cache_hit_ratio: 0.8,
      static_prefix_hash: 'smoke-auth-prefix',
      providerId: 'openrouter',
      modelId: 'deepseek/deepseek-v4.1-flash',
    },
    prompt_tokens: 1280,
    cached_tokens: 1024,
    completion_tokens: 192,
    estimated_cost_usd: 0.00042,
  });
  event({
    scope_id: 'scope-auth',
    event_type: 'shell',
    payload: {
      command: 'bun test',
      args: [],
      cwd: null,
      exitCode: 0,
      timedOut: false,
    },
  });
  event({
    scope_id: 'scope-auth',
    event_type: 'gate',
    payload: {
      passed: true,
      exitCode: 0,
      command: 'bun test',
      durationMs: 412,
    },
  });
  event({
    scope_id: 'scope-api',
    event_type: 'read',
    payload: { path: 'src/api.ts', start_line: 1, end_line: 80, bytes: 2240, truncated: false },
  });
  event({
    scope_id: 'scope-api',
    event_type: 'edit',
    payload: { path: 'src/api.ts', bytes: 1860, created: false },
  });
  event({
    scope_id: 'scope-api',
    event_type: 'usage',
    payload: {
      prompt_tokens: 1640,
      cached_tokens: 1312,
      completion_tokens: 260,
      estimated_cost_usd: 0.00058,
      cache_hit_ratio: 0.8,
      static_prefix_hash: 'smoke-auth-prefix',
      providerId: 'openrouter',
      modelId: 'deepseek/deepseek-v4.1-flash',
    },
    prompt_tokens: 1640,
    cached_tokens: 1312,
    completion_tokens: 260,
    estimated_cost_usd: 0.00058,
  });
  event({
    scope_id: 'scope-api',
    event_type: 'shell',
    payload: {
      command: 'bun test tests/api.test.ts',
      args: ['tests/api.test.ts'],
      cwd: null,
      exitCode: 0,
      timedOut: false,
    },
  });
  event({
    scope_id: 'scope-api',
    event_type: 'gate',
    payload: {
      passed: true,
      exitCode: 0,
      command: 'bun test tests/api.test.ts',
      durationMs: 365,
    },
  });

  console.log(`
=== Mode A: board live smoke (0 tokens) ===
Temp repo:        ${tmpRepo}
Server:           ${booted.url}
WebSocket:        ${booted.wsUrl}
Quarantine patch: ${join(tmpRepo, 'workspace', 'runs', BOARD_RUN_ID, 'quarantine-scope-legacy.patch')}

Open http://localhost:5173 and load run "${BOARD_RUN_ID}" in the TopBar.
Click scope-legacy to test "Approve & Unblock" / "Discard Quarantine & Requeue" in the drawer.

Live transitions (every 3s, seq ticks on the dashboard):
  1. scope-api completes (=DONE)
  2. scope-billing activates (=ACT)
  3. scope-billing completes (=DONE)
  4. scope-ui activates (=ACT)

Press Ctrl+C to shut down and clean up.
`);

  const applyTimed = (
    scopeId: string,
    expectedStatus: ScopeStatus,
    patch: {
      status: ScopeStatus;
      phase: string;
      sub_reason: string;
    },
    label: string,
  ): void => {
    const current = store.getScope(scopeId);
    if (!current) {
      console.warn(`[board] skipped ${label}: scope ${scopeId} not found`);
      return;
    }
    if (current.status !== expectedStatus) {
      console.warn(
        `[board] skipped ${label}: expected ${scopeId}=${expectedStatus}, found ${current.status}`,
      );
      return;
    }
    const result = store.transitionScope(
      scopeId,
      current.active_epoch,
      patch,
    );
    if (result.ok) {
      console.log(`[board] seq=${result.seq} ${label} (${scopeId}=${patch.status})`);
    } else {
      console.warn(`[board] transition failed for ${label}: ${result.reason}`);
    }
  };

  const steps: Array<{
    delayMs: number;
    scopeId: string;
    expected: ScopeStatus;
    patch: { status: ScopeStatus; phase: string; sub_reason: string };
    label: string;
  }> = [
    {
      delayMs: 3000,
      scopeId: 'scope-api',
      expected: '=ACT',
      patch: { status: '=DONE', phase: 'merged', sub_reason: '' },
      label: 'scope-api completed',
    },
    {
      delayMs: 6000,
      scopeId: 'scope-billing',
      expected: '=WAIT',
      patch: { status: '=ACT', phase: 'running', sub_reason: '' },
      label: 'scope-billing activated',
    },
    {
      delayMs: 9000,
      scopeId: 'scope-billing',
      expected: '=ACT',
      patch: { status: '=DONE', phase: 'merged', sub_reason: '' },
      label: 'scope-billing completed',
    },
    {
      delayMs: 12000,
      scopeId: 'scope-ui',
      expected: '=TODO',
      patch: { status: '=ACT', phase: 'running', sub_reason: '' },
      label: 'scope-ui activated',
    },
  ];
  return steps.map((step) =>
    setTimeout(() => {
      applyTimed(step.scopeId, step.expected, step.patch, step.label);
    }, step.delayMs),
  );
}

function printLlmSummary(
  booted: BootSOrcheServerResult,
  tmpRepo: string,
  runnerResult: Awaited<ReturnType<BootSOrcheServerResult['runner']['run']>>,
): void {
  const scopes = booted.store.listScopes().map((scope) => ({
    scopeId: scope.scope_id,
    status: scope.status,
    phase: scope.phase,
    subReason: scope.sub_reason,
    pathsRw: scope.paths_rw,
  }));
  const logResult = tryGit(tmpRepo, [
    'log',
    '--oneline',
    '-5',
    'sorche/integration',
  ]);
  const integrationLog =
    logResult.exitCode === 0
      ? logResult.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
      : [`(unavailable: ${logResult.stderr.trim() || 'branch not created'})`];
  const summary = booted.ledger.summarizeRun(LLM_RUN_ID);
  console.log('\n=== Mode B: live LLM smoke summary ===');
  console.log(
    json({
      runId: LLM_RUN_ID,
      tempRepo: tmpRepo,
      runnerResult: {
        ok: runnerResult.ok,
        status: runnerResult.status,
        reason: runnerResult.reason ?? null,
        adapterCalls: runnerResult.adapterCalls,
        gatesExecuted: runnerResult.gatesExecuted,
        totalSpendUsd: runnerResult.totalSpendUsd,
        completedScopes: runnerResult.completedScopes,
        blockedScopes: runnerResult.blockedScopes,
      },
      scopeStatuses: scopes,
      integrationLog,
      ledgerSummary: {
        costUsd: summary.totalCostUsd,
        cacheHitRatio: summary.avgCacheHitRatio,
        passedGates: summary.passedGates,
        failedGates: summary.failedGates,
        toolFootprint: summary.toolFootprint,
        eventCount: summary.eventCount,
        wastedTokens: summary.wastedTokens,
        cacheDecayDetected: summary.cacheDecayDetected,
        costPerPassedGate: summary.costPerPassedGate,
      },
      fullLedgerSummary: summary,
    }),
  );
  console.log(
    `\nServer is still running at ${booted.url}. Press Ctrl+C to shut down and clean up.`,
  );
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[smoke] ${error instanceof Error ? error.message : String(error)}`);
    console.error(USAGE);
    process.exit(1);
  }

  const baseEnv = process.env as Record<string, string | undefined>;
  let hostEnv: Record<string, string | undefined>;
  try {
    hostEnv = loadHostEnvFile({
      ...(options.envFile !== undefined ? { envFile: options.envFile } : {}),
      baseEnv,
    });
  } catch (error) {
    console.error(
      `[smoke] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
  if (options.mode === 'llm') {
    try {
      assertProviderConfiguredFromEnv(options.model!, hostEnv);
    } catch (error) {
      console.error(`[smoke] ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  }

  const tmpRepo = createTempRepo(options.mode);
  let booted: BootSOrcheServerResult | undefined;
  let timers: ReturnType<typeof setTimeout>[] = [];
  let stopping = false;
  let resolveStop!: () => void;
  const stopPromise = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const onSignal = (): void => {
    if (stopping) return;
    stopping = true;
    resolveStop();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    if (options.mode === 'board') {
      buildBoardFixture(tmpRepo);
      booted = await bootSOrcheServer({
        projectRoot: tmpRepo,
        port: options.port,
        env: hostEnv,
      });
      timers = bootBoardMode(tmpRepo, options.port, booted);
      await stopPromise;
    } else {
      const model = options.model!;
      buildLlmFixture(tmpRepo, model);
      booted = await bootSOrcheServer({
        projectRoot: tmpRepo,
        port: options.port,
        runId: LLM_RUN_ID,
        env: hostEnv,
      });

      const providerId = model.slice(0, model.indexOf('/'));
      if (!booted.providers.providerIds.includes(providerId)) {
        const envCandidates = expectedEnvCandidates(providerId);
        throw new Error(
          `Provider "${providerId}" was not loaded from host env${envCandidates && envCandidates.length > 0 ? ` (missing env var ${envCandidates.map((name) => `"${name}"`).join(' or ')})` : ''}. ${ENV_FILE_HINT} Loaded providers: ${booted.providers.providerIds.join(', ') || '(none)'}`,
        );
      }
      if (!booted.providers.adapters.openai_compat) {
        throw new Error(
          'openai_compat adapter was not created; no OpenAI-compatible provider is configured',
        );
      }

      booted.store.upsertScope({
        scope_id: 'scope-math',
        cluster: 'scope-math',
        status: '=TODO',
        phase: '',
        sub_reason: '',
        paths_rw: ['src/math.ts'],
        paths_ro: ['tests/math.test.ts'],
        depends_on: [],
      });
      booted.store.upsertScope({
        scope_id: 'scope-strings',
        cluster: 'scope-strings',
        status: '=TODO',
        phase: '',
        sub_reason: '',
        paths_rw: ['src/strings.ts'],
        paths_ro: ['tests/strings.test.ts'],
        depends_on: [],
      });

      console.log(`
=== Mode B: live LLM smoke ===
Temp repo: ${tmpRepo}
Server:    ${booted.url}
Provider:  ${providerId}
Model:     ${model}
Run ID:    ${LLM_RUN_ID}
`);
      console.log(
        `Open http://localhost:5173 and load run "${LLM_RUN_ID}"... starting runner in 5 seconds.`,
      );
      await sleep(5000);

      void stopPromise.then(() => {
        void booted?.runner.abortRun().catch(() => undefined);
      });

      if (!stopping) {
        const result = await booted.runner.run();
        printLlmSummary(booted, tmpRepo, result);
      }
      await stopPromise;
    }
  } catch (error) {
    console.error(
      `[smoke] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  } finally {
    for (const timer of timers) clearTimeout(timer);
    try {
      await booted?.shutdown();
    } catch {
      // ignore shutdown failures; cleanup still proceeds
    }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (options.keepTmp) {
      console.log(`[smoke] kept temp repo: ${tmpRepo}`);
    } else {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  }
  process.exit(process.exitCode ?? 0);
}

if (import.meta.main) {
  void main();
}
