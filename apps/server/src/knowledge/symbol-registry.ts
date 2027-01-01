/**
 * Module & Symbol Registry (v1.5 / v1.6)
 *
 * One `<cluster>.registry.json` per cohesive module cluster (single layer,
 * single responsibility). Cluster membership comes deterministically from
 * `workspace/flows/flow.json` → `module_groups` (keyed by `cluster`);
 * tree-sitter extracts public symbols/signatures/consumers and flags
 * cross-cluster imports (0 LLM tokens).
 *
 * Size guard: when a registry exceeds `knowledge_limits`, mark it
 * `split_recommended`. Overflow target: first split the extension queue into
 * `<cluster>.requests.json`, then split sub-clusters if still too large.
 */

export type SizeStatus = 'ok' | 'split_recommended';

export type BreakingRisk = 'compatible' | 'breaking';

export type ExtensionQueueStatus =
  | 'pending_router'
  | 'in_progress'
  | 'human_queue'
  | 'done'
  | 'rejected';

export interface SymbolEntry {
  /** `<cluster>.<symbolName>` */
  id: string;
  /** Repo-relative path, e.g. `apps/server/src/auth/authn.ts`. */
  module: string;
  lang: string;
  signature: string;
  summary: string;
  consumers: string[];
}

export interface ExtensionQueueItem {
  id: string;
  target_symbol: string;
  /** Module that asked for the change (repo-relative path). */
  requested_by: string;
  proposed_change: string;
  /** Why the extension is requested (rationale for router/human review). */
  reason: string;
  breaking_risk: BreakingRisk;
  status: ExtensionQueueStatus;
  /** Optional ISO timestamp of enqueue. */
  created_at?: string;
}

export interface ClusterRegistry {
  cluster: string;
  layer: string;
  responsibility: string;
  modules: string[];
  /** Cluster/module names that must never be merged into this cluster. */
  external_gates: string[];
  size_status: SizeStatus;
  symbols: SymbolEntry[];
  extension_queue: ExtensionQueueItem[];
}

export interface ModuleGroupConfig {
  /** Cluster key matching `<cluster>.registry.json` and flow.module_groups. */
  cluster: string;
  modules: string[];
  layer: string;
  responsibility: string;
  external_gates: string[];
  frozen_public_api: boolean;
}

export interface KnowledgeLimits {
  max_registry_symbols: number;
  max_registry_bytes: number;
  max_registry_lines: number;
  max_error_matches_injected: number;
  max_fail_after_reuse: number;
}

/** Parse an AST with tree-sitter and return/update public symbols for a module. */
export function extractPublicSymbols(
  _projectRoot: string,
  _modulePath: string,
): Promise<SymbolEntry[]> {
  throw new Error('symbol-registry: not implemented');
}

/** Detect imports crossing cluster boundaries; return warnings for UI/inspector. */
export function findCrossClusterImports(
  _projectRoot: string,
  _groups: ModuleGroupConfig[],
): Promise<Array<{ from: string; to: string; fromCluster: string }>> {
  throw new Error('symbol-registry: not implemented');
}

/**
 * Evaluate registry size against limits and set `split_recommended` if needed.
 * When triggered, overflow target is `<cluster>.requests.json` first, then
 * sub-cluster split.
 */
export function checkSizeStatus(
  _registry: ClusterRegistry,
  _limits: KnowledgeLimits,
): SizeStatus {
  throw new Error('symbol-registry: not implemented');
}

/** Refresh `symbols`/`consumers`/`size_status` for the affected cluster. */
export function refreshClusterRegistry(
  _projectRoot: string,
  _clusterName: string,
  _groups: ModuleGroupConfig[],
  _limits: KnowledgeLimits,
): Promise<ClusterRegistry> {
  throw new Error('symbol-registry: not implemented');
}
