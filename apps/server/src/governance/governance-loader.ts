/**
 * Governance Loader (v1.6 / v1.7)
 *
 * Resolves AGENTS.md scope per node (global / node / none) for the static-prefix
 * part of the AI context, and runs the zero-token preflight before any LLM call:
 *  - validate `flow.json` with zod;
 *  - reject leftover template tags/placeholders matching Blueprint §2:
 *    `/\{\{|PETUNJUK|\[(WAJIB|OPSIONAL|BOLEH-HAPUS)\]/`;
 *  - reject rubric leftovers in governance artifacts;
 *  - enforce exactly one `=ACT` section in PROGRESS.md, consistent with the
 *    Ringkasan and Resume Pointer;
 *  - verify the `tests/` integrity rule and frozen public API rules are wired;
 *  - when `docs.validate_ref_links_in_gate` is true, run the 0-token dead doc
 *    ref check from `bootstrap/doc-ref-validator.ts`.
 *
 * All governance paths are read from the project's `flow.json` config (never
 * hardcoded; dogfooding resolves `workspace/flows/flow.json`, default layouts
 * resolve from the configured SOrche directory); `projectRoot` only anchors
 * relative path resolution. On failure the run aborts before consuming tokens.
 */

import { existsSync, readFileSync } from 'node:fs';
import {
  isAbsolute,
  posix,
  relative,
  resolve,
} from 'node:path';
import { z } from 'zod';
import { validateDocRefs } from '../bootstrap/doc-ref-validator';
import { resolveContainedPath } from '../shared/safe-path';
import { parseProgress, validateProgress } from './progress-sync';

export type AgentsScope = 'global' | 'node' | 'none';

export type AgentRole = 'router' | 'planner' | 'tester' | 'executor';

export type StatusMarker = '=ACT' | '=DONE' | '=TODO' | '=WAIT' | '=BLK';

export interface NodeAgentsOverride {
  scope: AgentsScope;
  /** Required when scope is `node`; path relative to the project root. */
  path?: string;
}

export interface ParallelConfig {
  enabled: boolean;
  max_parallel_lanes: number;
  max_concurrent_gates: number;
  lane_start_stagger_ms: number;
  state_dir: string;
  integration_branch: string;
  integration_worktree: string;
  lease_heartbeat_ms: number;
  lease_stale_timeout_ms: number;
  auto_reclaim_clean_lease: boolean;
  merge_strategy: string;
  max_rebase_attempts: number;
  detect_semantic_stale_base: boolean;
  detect_wfg_deadlock: boolean;
  global_serialized_paths: string[];
  progress_projection_mode: string;
  wait_on_locked_origin: boolean;
  budget_per_lane_usd: number;
  budget_total_run_usd: number;
}

export interface GovernanceConfig {
  status_markers: {
    active: StatusMarker;
    done: StatusMarker;
    todo: StatusMarker;
    wait: StatusMarker;
    blocked: StatusMarker;
  };
  agents: {
    default_scope: AgentsScope;
    global_path: string;
    node_overrides: Record<string, NodeAgentsOverride>;
  };
  progress: {
    enabled: boolean;
    path: string;
    enforce_single_active: boolean;
    auto_sync_pointer: boolean;
    archive_done_details: boolean;
  };
  roadmap: {
    enabled: boolean;
    path: string;
    /** Must stay false: ROADMAP.md is never injected into routine AI context. */
    inject_into_ai_context: false;
    cache_drop_floor: number;
    digest_triggers: DigestTrigger[];
  };
}

export type DigestTrigger =
  | 'stage_transition'
  | 'model_escalation'
  | 'cross_gate_request'
  | 'error_marked_stale'
  | 'cache_drop_threshold'
  | 'budget_breach'
  | 'bootstrap_signoff_needed'
  | 'scope_redirect_limit';

export interface PreflightIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  path?: string;
}

export interface PreflightResult {
  ok: boolean;
  issues: PreflightIssue[];
  /** Resolved static-prefix text per role (empty for scope `none`). */
  agentsByRole: Partial<Record<AgentRole, string>>;
}

const StatusMarkerSchema = z.enum([
  '=ACT',
  '=DONE',
  '=TODO',
  '=WAIT',
  '=BLK',
]);
const AgentsScopeSchema = z.enum(['global', 'node', 'none']);
const AgentRoleSchema = z.enum(['router', 'planner', 'tester', 'executor']);
const DigestTriggerSchema = z.enum([
  'stage_transition',
  'model_escalation',
  'cross_gate_request',
  'error_marked_stale',
  'cache_drop_threshold',
  'budget_breach',
  'bootstrap_signoff_needed',
  'scope_redirect_limit',
]);
const FallbackStepSchema = z.enum([
  'docs_ref_lookup',
  'ast_import_trace',
  'fts5_error_search',
  'human_queue',
]);

const DEFAULT_PARALLEL_CONFIG: ParallelConfig = {
  enabled: false,
  max_parallel_lanes: 2,
  max_concurrent_gates: 1,
  lane_start_stagger_ms: 250,
  state_dir: 'workspace/state/scopes',
  integration_branch: 'integration/run',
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
  budget_per_lane_usd: 0.15,
  budget_total_run_usd: 0.4,
};

const ParallelConfigSchema = z
  .object({
    enabled: z.boolean().default(DEFAULT_PARALLEL_CONFIG.enabled),
    max_parallel_lanes: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_PARALLEL_CONFIG.max_parallel_lanes),
    max_concurrent_gates: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_PARALLEL_CONFIG.max_concurrent_gates),
    lane_start_stagger_ms: z
      .number()
      .int()
      .nonnegative()
      .default(DEFAULT_PARALLEL_CONFIG.lane_start_stagger_ms),
    state_dir: z
      .string()
      .min(1)
      .default(DEFAULT_PARALLEL_CONFIG.state_dir),
    integration_branch: z
      .string()
      .min(1)
      .default(DEFAULT_PARALLEL_CONFIG.integration_branch),
    integration_worktree: z
      .string()
      .min(1)
      .default(DEFAULT_PARALLEL_CONFIG.integration_worktree),
    lease_heartbeat_ms: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_PARALLEL_CONFIG.lease_heartbeat_ms),
    lease_stale_timeout_ms: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_PARALLEL_CONFIG.lease_stale_timeout_ms),
    auto_reclaim_clean_lease: z
      .boolean()
      .default(DEFAULT_PARALLEL_CONFIG.auto_reclaim_clean_lease),
    merge_strategy: z
      .string()
      .min(1)
      .default(DEFAULT_PARALLEL_CONFIG.merge_strategy),
    max_rebase_attempts: z
      .number()
      .int()
      .nonnegative()
      .default(DEFAULT_PARALLEL_CONFIG.max_rebase_attempts),
    detect_semantic_stale_base: z
      .boolean()
      .default(DEFAULT_PARALLEL_CONFIG.detect_semantic_stale_base),
    detect_wfg_deadlock: z
      .boolean()
      .default(DEFAULT_PARALLEL_CONFIG.detect_wfg_deadlock),
    global_serialized_paths: z
      .array(z.string())
      .default(DEFAULT_PARALLEL_CONFIG.global_serialized_paths),
    progress_projection_mode: z
      .string()
      .min(1)
      .default(DEFAULT_PARALLEL_CONFIG.progress_projection_mode),
    wait_on_locked_origin: z
      .boolean()
      .default(DEFAULT_PARALLEL_CONFIG.wait_on_locked_origin),
    budget_per_lane_usd: z
      .number()
      .nonnegative()
      .default(DEFAULT_PARALLEL_CONFIG.budget_per_lane_usd),
    budget_total_run_usd: z
      .number()
      .nonnegative()
      .default(DEFAULT_PARALLEL_CONFIG.budget_total_run_usd),
  })
  .strict()
  .default(DEFAULT_PARALLEL_CONFIG);

const NodeAgentsOverrideSchema = z
  .object({
    scope: AgentsScopeSchema,
    path: z.string().optional(),
  })
  .strict();

const NodeSchema = z
  .object({
    id: z.string().min(1),
    role: AgentRoleSchema,
    pinned_model: z.string().nullable().optional(),
    escalation_model: z.string().nullable().optional(),
    max_retries: z.number().int().nonnegative().optional(),
    allowed_paths: z.array(z.string()).optional(),
    denied_paths: z.array(z.string()).optional(),
    skills: z.array(z.string()).optional(),
    gate_cmd: z.string().optional(),
    budget_soft_usd: z.number().nonnegative().optional(),
  })
  .strict();

const EdgeSchema = z
  .object({
    from: z.string().min(1),
    to: z.string().min(1),
  })
  .strict();

const ModuleGroupSchema = z
  .object({
    cluster: z.string().min(1),
    layer: z.string().min(1),
    responsibility: z.string().min(1),
    modules: z.array(z.string().min(1)),
    external_gates: z.array(z.string()),
    frozen_public_api: z.boolean(),
  })
  .strict();

const FlowConfigObjectSchema = z
  .object({
    version: z.enum(['1.7', '1.8']),
    parallel: ParallelConfigSchema,
    router: z
      .object({
        mode: z.enum(['full_loop']),
        default_escalation_threshold: z.number().int().nonnegative(),
      })
      .strict(),
    bootstrap: z
      .object({
        layout_mode: z.enum(['default_v1.7', 'custom_layout']),
        brief_dir: z.string().min(1),
        sorche_dir: z.string().min(1),
        require_user_signoff: z.boolean(),
        freeze_after_signoff: z.array(z.string()),
      })
      .strict(),
    docs: z
      .object({
        index_path: z.string().min(1),
        modules_dir: z.string().min(1),
        validate_ref_links_in_gate: z.boolean(),
        max_doc_hops: z.number().int().nonnegative(),
        human_only_tag: z.string(),
      })
      .strict(),
    sandbox: z
      .object({
        driver: z.enum(['bwrap', 'win_restricted']),
        outside_repo: z.literal('deny'),
        network_in_shell: z.boolean(),
        strip_env_secrets: z.boolean(),
        run_gate_outside_shell: z.boolean(),
        in_repo_out_of_scope_mode: z.enum(['ro_slice_only', 'hidden']),
        block_unscoped_recursive_scan: z.boolean(),
        hard_denied_in_shell: z.array(z.string()),
      })
      .strict(),
    error_recovery: z
      .object({
        entry_node: z.string().min(1).nullable(),
        respect_graph_edges: z.boolean(),
        max_scope_redirects: z.number().int().nonnegative(),
        context_fetch: z
          .object({
            include_linked_docs: z.boolean(),
            include_error_playbook: z.boolean(),
            source_slice_lines_radius: z.number().int().nonnegative(),
            exclude_files: z.array(z.string()),
          })
          .strict(),
        fallback_router: z
          .object({
            enabled: z.boolean(),
            steps: z.array(FallbackStepSchema),
            allow_cross_cluster_auto_write: z.boolean(),
          })
          .strict(),
      })
      .strict(),
    nodes: z.array(NodeSchema),
    edges: z.array(EdgeSchema),
    module_groups: z.array(ModuleGroupSchema),
    knowledge_limits: z
      .object({
        max_registry_symbols: z.number().int().positive(),
        max_registry_bytes: z.number().int().positive(),
        max_registry_lines: z.number().int().positive(),
        max_error_matches_injected: z.number().int().positive(),
        max_fail_after_reuse: z.number().int().nonnegative(),
      })
      .strict(),
    extension_policy: z
      .object({
        intra_cluster_compatible: z.enum(['auto_branch', 'human_queue']),
        cross_gate_or_breaking: z.enum(['human_queue']),
      })
      .strict(),
    governance: z
      .object({
        status_markers: z
          .object({
            active: StatusMarkerSchema,
            done: StatusMarkerSchema,
            todo: StatusMarkerSchema,
            wait: StatusMarkerSchema.default('=WAIT'),
            blocked: StatusMarkerSchema,
          })
          .strict(),
        agents: z
          .object({
            default_scope: AgentsScopeSchema,
            global_path: z.string().min(1),
            node_overrides: z.record(z.string(), NodeAgentsOverrideSchema),
          })
          .strict(),
        progress: z
          .object({
            enabled: z.boolean(),
            path: z.string().min(1),
            enforce_single_active: z.boolean(),
            auto_sync_pointer: z.boolean(),
            archive_done_details: z.boolean(),
          })
          .strict(),
        roadmap: z
          .object({
            enabled: z.boolean(),
            path: z.string().min(1),
            inject_into_ai_context: z.literal(false),
            cache_drop_floor: z.number().min(0).max(1),
            digest_triggers: z.array(DigestTriggerSchema),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

export const FlowConfigSchema = FlowConfigObjectSchema.superRefine(
  (flow, ctx) => {
    const nodeIds = new Set<string>();
    for (const [index, node] of flow.nodes.entries()) {
      if (nodeIds.has(node.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate node id: ${node.id}`,
          path: ['nodes', index, 'id'],
        });
      }
      nodeIds.add(node.id);
    }

    const clusters = new Set<string>();
    const moduleOwners = new Map<string, string>();
    for (const [index, group] of flow.module_groups.entries()) {
      if (clusters.has(group.cluster)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate module cluster: ${group.cluster}`,
          path: ['module_groups', index, 'cluster'],
        });
      }
      clusters.add(group.cluster);
      for (const modulePath of group.modules) {
        const owner = moduleOwners.get(modulePath);
        if (owner !== undefined && owner !== group.cluster) {
          ctx.addIssue({
            code: 'custom',
            message: `Module ${modulePath} is assigned to multiple clusters (${owner}, ${group.cluster})`,
            path: ['module_groups', index, 'modules'],
          });
        } else {
          moduleOwners.set(modulePath, group.cluster);
        }
      }
    }

    for (const [index, edge] of flow.edges.entries()) {
      if (!nodeIds.has(edge.from)) {
        ctx.addIssue({
          code: 'custom',
          message: `Edge from references unknown node: ${edge.from}`,
          path: ['edges', index, 'from'],
        });
      }
      if (!nodeIds.has(edge.to)) {
        ctx.addIssue({
          code: 'custom',
          message: `Edge to references unknown node: ${edge.to}`,
          path: ['edges', index, 'to'],
        });
      }
    }

    if (flow.error_recovery.fallback_router.enabled) {
      const entry = flow.error_recovery.entry_node;
      if (entry === null || entry.trim() === '') {
        ctx.addIssue({
          code: 'custom',
          message:
            'error_recovery.entry_node is required when fallback_router.enabled is true',
          path: ['error_recovery', 'entry_node'],
        });
      } else if (!nodeIds.has(entry)) {
        ctx.addIssue({
          code: 'custom',
          message: `error_recovery.entry_node references unknown node: ${entry}`,
          path: ['error_recovery', 'entry_node'],
        });
      }
    }

    for (const [key, override] of Object.entries(
      flow.governance.agents.node_overrides,
    )) {
      if (
        override.scope === 'node' &&
        (!override.path || override.path.trim() === '')
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `Node override "${key}" with scope node requires a non-empty path`,
          path: ['governance', 'agents', 'node_overrides', key, 'path'],
        });
      }
    }

    if (flow.governance.roadmap.enabled) {
      const roadmapPath = normalizeConfigPath(
        flow.governance.roadmap.path,
      );
      const checkCollision = (
        candidate: string | undefined,
        path: Array<string | number>,
        label: string,
      ): void => {
        if (candidate === undefined) return;
        if (normalizeConfigPath(candidate) === roadmapPath) {
          ctx.addIssue({
            code: 'custom',
            message: `${label} collides with governance.roadmap.path`,
            path,
          });
        }
      };
      checkCollision(
        flow.governance.agents.global_path,
        ['governance', 'agents', 'global_path'],
        'governance.agents.global_path',
      );
      for (const [key, override] of Object.entries(
        flow.governance.agents.node_overrides,
      )) {
        checkCollision(
          override.path,
          ['governance', 'agents', 'node_overrides', key, 'path'],
          `governance.agents.node_overrides.${key}.path`,
        );
      }
      checkCollision(
        flow.governance.progress.path,
        ['governance', 'progress', 'path'],
        'governance.progress.path',
      );
    }
  },
);

function normalizeConfigPath(value: string): string {
  return posix
    .normalize(value.trim().replace(/\\/g, '/'))
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '');
}

export type FlowConfig = z.infer<typeof FlowConfigSchema>;

/**
 * Resolve the effective AGENTS scope for a node/role.
 * Lookup order: `node_overrides[nodeIdOrRole] ?? node_overrides[roleFallback]
 * ?? { scope: config.agents.default_scope, path: config.agents.global_path }`.
 */
export function resolveAgentsScope(
  nodeIdOrRole: string,
  config: GovernanceConfig,
  roleFallback?: AgentRole,
): { scope: AgentsScope; path?: string } {
  const override =
    config.agents.node_overrides[nodeIdOrRole] ??
    (roleFallback
      ? config.agents.node_overrides[roleFallback]
      : undefined) ?? {
      scope: config.agents.default_scope,
      path: config.agents.global_path,
    };

  if (override.scope === 'none') {
    return { scope: 'none' };
  }
  if (override.scope === 'global') {
    return { scope: 'global', path: config.agents.global_path };
  }
  return { scope: 'node', path: override.path };
}

function resolveProjectPath(
  projectRoot: string,
  relativePath: string,
  label: string,
): string {
  try {
    return resolveContainedPath(projectRoot, relativePath);
  } catch (error) {
    throw new Error(
      `${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Build static-prefix instructions for a node/role, resolving config paths
 * from `flow.json` against `projectRoot`:
 *  - `global`: global AGENTS.md only;
 *  - `node`: global AGENTS.md (if present) + node delta file (delta only);
 *  - `none`: empty string (e.g. deterministic router or pure script nodes).
 */
export async function loadAgentsInstructions(
  nodeIdOrRole: string,
  config: GovernanceConfig,
  projectRoot: string,
  roleFallback?: AgentRole,
): Promise<string> {
  const resolved = resolveAgentsScope(nodeIdOrRole, config, roleFallback);
  if (resolved.scope === 'none') return '';
  if (resolved.scope === 'global') {
    const globalPath = resolved.path ?? config.agents.global_path;
    const abs = resolveProjectPath(projectRoot, globalPath, 'AGENTS.md');
    return readFileSync(abs, 'utf8');
  }
  if (!resolved.path || resolved.path.trim() === '') {
    throw new Error(`Node AGENTS override for "${nodeIdOrRole}" is missing path`);
  }
  const deltaAbs = resolveProjectPath(
    projectRoot,
    resolved.path,
    'Node AGENTS delta',
  );
  if (!existsSync(deltaAbs)) {
    throw new Error(`Node AGENTS delta file not found: ${resolved.path}`);
  }
  const delta = readFileSync(deltaAbs, 'utf8');
  const globalAbs = resolveProjectPath(
    projectRoot,
    config.agents.global_path,
    'AGENTS.md',
  );
  const globalContent = existsSync(globalAbs)
    ? readFileSync(globalAbs, 'utf8')
    : '';
  if (globalContent === '') return delta;
  return `${globalContent}\n\n${delta}`;
}

interface ResolvedFlowLocation {
  abs: string;
  rel: string;
}

function discoverFlow(
  projectRoot: string,
  flowPath?: string,
): { ok: true; location: ResolvedFlowLocation } | { ok: false; issue: PreflightIssue } {
  const rootAbs = resolve(projectRoot);
  if (flowPath !== undefined) {
    const abs = isAbsolute(flowPath) ? flowPath : resolve(rootAbs, flowPath);
    if (!existsSync(abs)) {
      return {
        ok: false,
        issue: {
          severity: 'error',
          code: 'flow_not_found',
          message: `flow.json not found at ${flowPath}`,
          path: flowPath,
        },
      };
    }
    const rel = relative(rootAbs, abs);
    return {
      ok: true,
      location: {
        abs,
        rel:
          rel && !rel.startsWith('..') && !isAbsolute(rel)
            ? rel.replace(/\\/g, '/')
            : flowPath,
      },
    };
  }
  const candidates = [
    resolve(rootAbs, '.sorche/flow.json'),
    resolve(rootAbs, 'workspace/flows/flow.json'),
  ];
  const existing = candidates.filter((candidate) => existsSync(candidate));
  if (existing.length === 0) {
    return {
      ok: false,
      issue: {
        severity: 'error',
        code: 'flow_not_found',
        message:
          'flow.json not found at .sorche/flow.json or workspace/flows/flow.json',
      },
    };
  }
  if (existing.length > 1) {
    return {
      ok: false,
      issue: {
        severity: 'error',
        code: 'flow_ambiguous',
        message:
          'Multiple flow.json files found (.sorche/flow.json and workspace/flows/flow.json); refusing to guess',
      },
    };
  }
  const abs = existing[0]!;
  return {
    ok: true,
    location: {
      abs,
      rel: relative(rootAbs, abs).replace(/\\/g, '/'),
    },
  };
}

/** Run the zero-token preflight; must pass before any worker/LLM is invoked. */
export async function runPreflight(
  projectRoot: string,
  flowPath?: string,
): Promise<PreflightResult> {
  const rootAbs = resolve(projectRoot);
  const issues: PreflightIssue[] = [];
  const addIssue = (
    severity: 'error' | 'warning',
    code: string,
    message: string,
    path?: string,
  ): void => {
    const issue: PreflightIssue = { severity, code, message };
    if (path !== undefined) issue.path = path;
    issues.push(issue);
  };

  const discovered = discoverFlow(rootAbs, flowPath);
  if (!discovered.ok) {
    issues.push(discovered.issue);
    return { ok: false, issues, agentsByRole: {} };
  }
  const flowLocation = discovered.location;

  let rawFlow: string;
  try {
    rawFlow = readFileSync(flowLocation.abs, 'utf8');
  } catch {
    addIssue(
      'error',
      'flow_unreadable',
      `Cannot read flow.json: ${flowLocation.rel}`,
      flowLocation.rel,
    );
    return { ok: false, issues, agentsByRole: {} };
  }

  if (hasTemplatePlaceholders(rawFlow)) {
    addIssue(
      'error',
      'template_placeholder',
      `Template placeholders remain in ${flowLocation.rel}`,
      flowLocation.rel,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawFlow);
  } catch {
    addIssue(
      'error',
      'flow_json_invalid',
      `Invalid JSON in ${flowLocation.rel}`,
      flowLocation.rel,
    );
    return { ok: false, issues, agentsByRole: {} };
  }

  const parsedFlow = FlowConfigSchema.safeParse(parsedJson);
  if (!parsedFlow.success) {
    for (const issue of parsedFlow.error.issues) {
      addIssue(
        'error',
        'flow_schema_invalid',
        `${issue.path.join('.') || '(root)'}: ${issue.message}`,
        flowLocation.rel,
      );
    }
    return { ok: false, issues, agentsByRole: {} };
  }
  const flow = parsedFlow.data;
  const governance = flow.governance as GovernanceConfig;

  const resolveArtifact = (
    artifactPath: string,
    label: string,
  ): string | null => {
    try {
      return resolveProjectPath(rootAbs, artifactPath, label);
    } catch (error) {
      addIssue(
        'error',
        'path_traversal',
        error instanceof Error ? error.message : String(error),
        artifactPath,
      );
      return null;
    }
  };

  const scanArtifactPlaceholders = (
    artifactPath: string,
    label: string,
  ): string | undefined => {
    const abs = resolveArtifact(artifactPath, label);
    if (!abs) return undefined;
    if (!existsSync(abs)) {
      addIssue(
        'error',
        'artifact_not_found',
        `${label} not found: ${artifactPath}`,
        artifactPath,
      );
      return undefined;
    }
    let content: string;
    try {
      content = readFileSync(abs, 'utf8');
    } catch {
      addIssue(
        'error',
        'artifact_unreadable',
        `Cannot read ${label}: ${artifactPath}`,
        artifactPath,
      );
      return undefined;
    }
    if (hasTemplatePlaceholders(content)) {
      addIssue(
        'error',
        'template_placeholder',
        `Template placeholders remain in ${label}`,
        artifactPath,
      );
    }
    return content;
  };

  scanArtifactPlaceholders(
    governance.agents.global_path,
    'governance.agents.global_path',
  );

  const nodePaths = new Set<string>();
  for (const [nodeKey, override] of Object.entries(
    governance.agents.node_overrides,
  )) {
    if (override.scope === 'node' && override.path) {
      if (!nodePaths.has(override.path)) {
        nodePaths.add(override.path);
        scanArtifactPlaceholders(
          override.path,
          `governance.agents.node_overrides.${nodeKey}`,
        );
      }
    }
  }

  let progressRaw: string | undefined;
  if (governance.progress.enabled) {
    progressRaw = scanArtifactPlaceholders(
      governance.progress.path,
      'governance.progress.path',
    );
    if (progressRaw !== undefined) {
      const parallelEnabled = flow.parallel?.enabled === true;
      if (parallelEnabled || governance.progress.enforce_single_active) {
        try {
          const document = parseProgress(progressRaw).document;
          const validation = validateProgress(document, {
            parallelEnabled,
            maxParallelLanes: flow.parallel?.max_parallel_lanes,
          });
          for (const message of validation.errors) {
            addIssue(
              'error',
              'progress_invalid',
              message,
              governance.progress.path,
            );
          }
        } catch (error) {
          addIssue(
            'error',
            'progress_invalid',
            error instanceof Error ? error.message : String(error),
            governance.progress.path,
          );
        }
      }
      if (parallelEnabled) {
        for (const message of checkBoardMarkers(progressRaw)) {
          addIssue(
            'error',
            'progress_board_markers_invalid',
            message,
            governance.progress.path,
          );
        }
      }
    }
  }

  if (governance.roadmap.enabled) {
    // Placeholder scan only; never copy ROADMAP line text into issues or context.
    scanArtifactPlaceholders(
      governance.roadmap.path,
      'governance.roadmap.path',
    );
  }

  for (const node of flow.nodes) {
    if (node.role !== 'executor') continue;
    const denied = (node.denied_paths ?? []).map(normalizeAccessPattern);
    const allowed = (node.allowed_paths ?? []).map(normalizeAccessPattern);
    const testPatterns = ['tests', 'tests/**', 'tests/*'];
    const deniesTests = denied.some((pattern) =>
      testPatterns.includes(pattern),
    );
    const allowsTests = allowed.some((pattern) =>
      testPatterns.includes(pattern),
    );
    if (!deniesTests) {
      addIssue(
        'error',
        'tests_lock_missing',
        `Executor node "${node.id}" must deny tests/** in denied_paths`,
        'nodes',
      );
    }
    if (allowsTests) {
      addIssue(
        'error',
        'tests_allowed_conflict',
        `Executor node "${node.id}" must not allow tests/** in allowed_paths`,
        'nodes',
      );
    }
  }

  for (const [index, group] of flow.module_groups.entries()) {
    if (typeof group.frozen_public_api !== 'boolean') {
      addIssue(
        'error',
        'frozen_public_api_not_boolean',
        `module_groups[${index}].frozen_public_api must be an explicit boolean`,
        'module_groups',
      );
    }
  }

  if (flow.docs.validate_ref_links_in_gate) {
    const docsEntries: string[] = [];
    const indexAbs = resolveArtifact(flow.docs.index_path, 'docs.index_path');
    if (!indexAbs || !existsSync(indexAbs)) {
      addIssue(
        'error',
        'docs_index_missing',
        `docs.index_path not found: ${flow.docs.index_path}`,
        flow.docs.index_path,
      );
    } else {
      docsEntries.push(flow.docs.index_path);
    }
    const addDocsEntryIfPresent = (relativePath: string, label: string): void => {
      try {
        const abs = resolveProjectPath(rootAbs, relativePath, label);
        if (existsSync(abs) && !docsEntries.includes(relativePath)) {
          docsEntries.push(relativePath);
        }
      } catch {
        // Path traversal issues were already reported during artifact scans.
      }
    };
    addDocsEntryIfPresent(
      governance.agents.global_path,
      'governance.agents.global_path',
    );
    addDocsEntryIfPresent(
      governance.progress.path,
      'governance.progress.path',
    );
    for (const override of Object.values(governance.agents.node_overrides)) {
      if (override.scope === 'node' && override.path) {
        addDocsEntryIfPresent(override.path, 'governance.agents.node_overrides');
      }
    }
    if (docsEntries.length > 0) {
      const docResult = await validateDocRefs(
        rootAbs,
        flow.docs,
        docsEntries,
      );
      for (const issue of docResult.issues) {
        addIssue(
          issue.severity,
          `doc_ref_${issue.code}`,
          issue.message,
          issue.sourceFile,
        );
      }
    }
  }

  const agentsByRole: Partial<Record<AgentRole, string>> = {};
  for (const role of [
    'router',
    'planner',
    'tester',
    'executor',
  ] as AgentRole[]) {
    try {
      agentsByRole[role] = await loadAgentsInstructions(
        role,
        governance,
        rootAbs,
      );
    } catch (error) {
      addIssue(
        'error',
        'agents_load_failed',
        error instanceof Error ? error.message : String(error),
        role,
      );
    }
  }

  return {
    ok: issues.every((issue) => issue.severity !== 'error'),
    issues,
    agentsByRole,
  };
}

function normalizeAccessPattern(pattern: string): string {
  let normalized = pattern.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  normalized = normalized.replace(/^\/+/, '');
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function checkBoardMarkers(markdown: string): string[] {
  const startMarker = '<!-- SORCHE:BOARD:START -->';
  const endMarker = '<!-- SORCHE:BOARD:END -->';
  const tokens: Array<'start' | 'end'> = [];
  const findNext = (
    from: number,
  ): { index: number; kind: 'start' | 'end' } | null => {
    const startIndex = markdown.indexOf(startMarker, from);
    const endIndex = markdown.indexOf(endMarker, from);
    if (startIndex < 0 && endIndex < 0) return null;
    if (startIndex < 0) return { index: endIndex, kind: 'end' };
    if (endIndex < 0) return { index: startIndex, kind: 'start' };
    return startIndex < endIndex
      ? { index: startIndex, kind: 'start' }
      : { index: endIndex, kind: 'end' };
  };
  let cursor = 0;
  for (;;) {
    const next = findNext(cursor);
    if (!next) break;
    tokens.push(next.kind);
    cursor =
      next.index +
      (next.kind === 'start' ? startMarker.length : endMarker.length);
  }
  if (tokens.length === 0) return [];
  if (tokens.length % 2 !== 0) {
    return ['Board markers are unbalanced: START/END counts do not match'];
  }
  for (let i = 0; i < tokens.length; i += 2) {
    if (tokens[i] !== 'start' || tokens[i + 1] !== 'end') {
      return ['Board markers are malformed: expected START followed by END'];
    }
  }
  return [];
}

/**
 * True when text still contains unfilled template placeholders/tags matching
 * Blueprint §2: `/\{\{|PETUNJUK|\[(WAJIB|OPSIONAL|BOLEH-HAPUS)\]/`.
 */
export function hasTemplatePlaceholders(text: string): boolean {
  return /\{\{|PETUNJUK|\[(WAJIB|OPSIONAL|BOLEH-HAPUS)\]/.test(text);
}
