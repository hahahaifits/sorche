/**
 * Governance Loader (v1.6)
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

export type AgentsScope = 'global' | 'node' | 'none';

export type AgentRole = 'router' | 'planner' | 'tester' | 'executor';

export type StatusMarker = '=ACT' | '=DONE' | '=TODO' | '=BLK';

export interface NodeAgentsOverride {
  scope: AgentsScope;
  /** Required when scope is `node`; path relative to the project root. */
  path?: string;
}

export interface GovernanceConfig {
  status_markers: {
    active: StatusMarker;
    done: StatusMarker;
    todo: StatusMarker;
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

/**
 * Resolve the effective AGENTS scope for a node/role.
 * Lookup order: `node_overrides[nodeIdOrRole] ?? node_overrides[roleFallback]
 * ?? default_scope`.
 */
export function resolveAgentsScope(
  _nodeIdOrRole: string,
  _config: GovernanceConfig,
  _roleFallback?: AgentRole,
): { scope: AgentsScope; path?: string } {
  throw new Error('governance-loader: not implemented');
}

/**
 * Build static-prefix instructions for a role, resolving config paths from
 * `workspace/flows/flow.json` against `projectRoot`:
 *  - `global`: global AGENTS.md only;
 *  - `node`: global AGENTS.md (if present) + node delta file (delta only);
 *  - `none`: empty string (e.g. deterministic router or pure script nodes).
 */
export function loadAgentsInstructions(
  _role: AgentRole,
  _config: GovernanceConfig,
  _projectRoot: string,
): Promise<string> {
  throw new Error('governance-loader: not implemented');
}

/** Run the zero-token preflight; must pass before any worker/LLM is invoked. */
export function runPreflight(_projectRoot: string): Promise<PreflightResult> {
  throw new Error('governance-loader: not implemented');
}

/**
 * True when text still contains unfilled template placeholders/tags matching
 * Blueprint §2: `/\{\{|PETUNJUK|\[(WAJIB|OPSIONAL|BOLEH-HAPUS)\]/`.
 */
export function hasTemplatePlaceholders(_text: string): boolean {
  throw new Error('governance-loader: not implemented');
}
