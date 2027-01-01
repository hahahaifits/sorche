/**
 * Extension Queue Dispatcher (v1.5 / v1.6)
 *
 * Routes agent-authored extension requests to the correct cluster registry:
 * same-cluster compatible requests are auto-branched (when policy says
 * `auto_branch`); cross-gate, breaking, or frozen-public-API requests land in
 * `human_queue` for UI approval. Uses `module_groups` and
 * `extension_policy` from `workspace/flows/flow.json`.
 */

import type {
  BreakingRisk,
  ExtensionQueueItem,
  ModuleGroupConfig,
} from './symbol-registry';

export type DispatchDecision =
  | { kind: 'same_cluster_auto'; cluster: string }
  | { kind: 'human_queue'; targetCluster: string; reason: string };

export interface ExtensionRequest {
  id: string;
  /** Repo-relative module requesting the change. */
  requestedBy: string;
  targetSymbol: string;
  proposedChange: string;
  /** Why the change is needed (rationale for router/human review). */
  reason: string;
  breakingRisk: BreakingRisk;
}

export interface ExtensionPolicy {
  intra_cluster_compatible: 'auto_branch' | 'human_queue';
  cross_gate_or_breaking: 'human_queue';
}

/**
 * Decide destination queue based on clusters, risk, frozen public API, and the
 * policy from `flow.json`. Cross-gate and breaking requests both map to
 * `human_queue` (no separate `cross_gate_queue` variant).
 * Throws an explicit error when `requestedBy` or `targetSymbol` cannot be
 * mapped to any cluster in `module_groups`; must never write to a nonexistent
 * registry file.
 */
export function decideDispatch(
  _request: ExtensionRequest,
  _groups: ModuleGroupConfig[],
  _policy: ExtensionPolicy,
): DispatchDecision {
  throw new Error('queue-dispatcher: not implemented');
}

/** Persist the request into the target registry's `extension_queue`. */
export function enqueueExtension(
  _workspaceRoot: string,
  _request: ExtensionRequest,
  _decision: DispatchDecision,
): Promise<ExtensionQueueItem> {
  throw new Error('queue-dispatcher: not implemented');
}

/** Human approval path for `human_queue` items from the UI panel. */
export function approveExtension(
  _workspaceRoot: string,
  _requestId: string,
): Promise<void> {
  throw new Error('queue-dispatcher: not implemented');
}
