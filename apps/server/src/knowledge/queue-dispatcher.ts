/**
 * Extension Queue Dispatcher (v1.5 / v1.8)
 *
 * Routes agent-authored extension requests to the correct cluster registry:
 * same-cluster compatible requests are auto-branched (when policy says
 * `auto_branch`); cross-cluster, breaking, frozen-public-API, or policy-blocked
 * requests land in `human_queue` for UI approval.
 *
 * Uses `module_groups` and `extension_policy` from flow.json. Never creates a
 * registry for an unmapped cluster. All writes are serialized per workspace via
 * `withWorkspaceLock` and use shared `atomicWriteJson`. If a detached
 * `<cluster>.requests.json` exists, it is the active queue store for that
 * cluster and `<cluster>.registry.json` keeps `extension_queue: []`.
 */

import {
  existsSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { posix } from 'node:path';
import { resolveContainedPath } from '../shared/safe-path';
import { atomicWriteJson, withWorkspaceLock } from './io-lock';
import type {
  BreakingRisk,
  ClusterRegistry,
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

function normalizeModulePath(modulePath: string): string {
  let normalized = modulePath.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  return posix.normalize(normalized);
}

function findClusterForModule(
  groups: ModuleGroupConfig[],
  modulePath: string,
): ModuleGroupConfig | undefined {
  const normalized = normalizeModulePath(modulePath);
  return groups.find((group) =>
    group.modules.some(
      (candidate) => normalizeModulePath(candidate) === normalized,
    ),
  );
}

function parseTargetCluster(targetSymbol: string): string | null {
  const dot = targetSymbol.indexOf('.');
  if (dot <= 0) return null;
  return targetSymbol.slice(0, dot);
}

/**
 * Decide destination queue based on clusters, risk, frozen public API, and the
 * policy from `flow.json`. Throws an explicit error when `requestedBy` or
 * `targetSymbol` cannot be mapped to any cluster in `module_groups`; never
 * writes to a nonexistent registry file.
 */
export function decideDispatch(
  request: ExtensionRequest,
  groups: ModuleGroupConfig[],
  policy: ExtensionPolicy,
): DispatchDecision {
  const callerGroup = findClusterForModule(groups, request.requestedBy);
  if (!callerGroup) {
    throw new Error(
      `Unmapped caller module in module_groups: ${request.requestedBy}`,
    );
  }
  const targetClusterName = parseTargetCluster(request.targetSymbol);
  if (!targetClusterName) {
    throw new Error(
      `Unmapped targetSymbol in module_groups: ${request.targetSymbol}`,
    );
  }
  const targetGroup = groups.find(
    (group) => group.cluster === targetClusterName,
  );
  if (!targetGroup) {
    throw new Error(
      `Unmapped target cluster for symbol ${request.targetSymbol}: ${targetClusterName}`,
    );
  }

  const reasons: string[] = [];
  if (callerGroup.cluster !== targetGroup.cluster) {
    reasons.push(
      `cross-cluster request from ${callerGroup.cluster} to ${targetGroup.cluster}`,
    );
  }
  if (request.breakingRisk === 'breaking') {
    reasons.push('breaking change risk');
  }
  if (targetGroup.frozen_public_api === true) {
    reasons.push(`target cluster ${targetGroup.cluster} has frozen_public_api`);
  }
  if (policy.intra_cluster_compatible === 'human_queue') {
    reasons.push('policy intra_cluster_compatible requires human_queue');
  }

  if (reasons.length > 0) {
    return {
      kind: 'human_queue',
      targetCluster: targetGroup.cluster,
      reason: reasons.join('; '),
    };
  }
  return { kind: 'same_cluster_auto', cluster: callerGroup.cluster };
}

function registryRelativePath(cluster: string): string {
  return posix.join('knowledge', 'registries', `${cluster}.registry.json`);
}

function requestsRelativePath(cluster: string): string {
  return posix.join('knowledge', 'registries', `${cluster}.requests.json`);
}

function readRegistryFile(
  workspaceRoot: string,
  cluster: string,
): { absolutePath: string; registry: ClusterRegistry } {
  let absolutePath: string;
  try {
    absolutePath = resolveContainedPath(
      workspaceRoot,
      registryRelativePath(cluster),
      { mustExist: true },
    );
  } catch {
    throw new Error(`Registry not found for cluster: ${cluster}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(absolutePath, 'utf8'));
  } catch {
    throw new Error(`Registry is unreadable for cluster: ${cluster}`);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (parsed as Partial<ClusterRegistry>).cluster !== cluster
  ) {
    throw new Error(`Registry not found for cluster: ${cluster}`);
  }
  const registry = parsed as ClusterRegistry;
  if (!Array.isArray(registry.extension_queue)) {
    registry.extension_queue = [];
  }
  return { absolutePath, registry };
}

function upsertQueueItem(
  queue: ExtensionQueueItem[],
  item: ExtensionQueueItem,
): void {
  const index = queue.findIndex((existing) => existing.id === item.id);
  if (index >= 0) {
    queue[index] = item;
  } else {
    queue.push(item);
  }
}

/**
 * Persist the request into the mapped target registry's `extension_queue`.
 * When a detached `<cluster>.requests.json` exists, it is the active queue
 * store and the registry keeps `extension_queue: []`. Serialized per workspace.
 */
export async function enqueueExtension(
  workspaceRoot: string,
  request: ExtensionRequest,
  decision: DispatchDecision,
): Promise<ExtensionQueueItem> {
  return withWorkspaceLock(workspaceRoot, async () => {
    const targetCluster =
      decision.kind === 'same_cluster_auto'
        ? decision.cluster
        : decision.targetCluster;
    const { absolutePath: registryAbsolute, registry } = readRegistryFile(
      workspaceRoot,
      targetCluster,
    );
    const requestsAbsolute = resolveContainedPath(
      workspaceRoot,
      requestsRelativePath(targetCluster),
    );
    const item: ExtensionQueueItem = {
      id: request.id,
      target_symbol: request.targetSymbol,
      requested_by: request.requestedBy,
      proposed_change: request.proposedChange,
      reason: request.reason,
      breaking_risk: request.breakingRisk,
      status:
        decision.kind === 'human_queue' ? 'human_queue' : 'pending_router',
      created_at: new Date().toISOString(),
    };

    if (existsSync(requestsAbsolute)) {
      let parsedRequests: unknown;
      try {
        parsedRequests = JSON.parse(readFileSync(requestsAbsolute, 'utf8'));
      } catch {
        throw new Error(
          `Requests file is unreadable for cluster: ${targetCluster}`,
        );
      }
      if (!Array.isArray(parsedRequests)) {
        throw new Error(
          `Requests file is unreadable for cluster: ${targetCluster}`,
        );
      }
      const queue = parsedRequests as ExtensionQueueItem[];
      upsertQueueItem(queue, item);
      atomicWriteJson(requestsAbsolute, queue);
      if (registry.extension_queue.length > 0) {
        registry.extension_queue = [];
        atomicWriteJson(registryAbsolute, registry);
      }
      return item;
    }

    upsertQueueItem(registry.extension_queue, item);
    atomicWriteJson(registryAbsolute, registry);
    return item;
  });
}

/**
 * Human approval path: flip `human_queue` -> `pending_router`; throws if
 * missing. Scans both `*.registry.json` and `*.requests.json` and writes back
 * to whichever file holds `requestId`. Serialized per workspace.
 */
export async function approveExtension(
  workspaceRoot: string,
  requestId: string,
): Promise<void> {
  return withWorkspaceLock(workspaceRoot, async () => {
    if (!existsSync(workspaceRoot)) {
      throw new Error(`Extension request not found: ${requestId}`);
    }
    let registriesDir: string;
    try {
      registriesDir = resolveContainedPath(
        workspaceRoot,
        posix.join('knowledge', 'registries'),
      );
    } catch {
      throw new Error(`Extension request not found: ${requestId}`);
    }
    if (!existsSync(registriesDir)) {
      throw new Error(`Extension request not found: ${requestId}`);
    }
    const entries = readdirSync(registriesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const isRegistry = entry.name.endsWith('.registry.json');
      const isRequests = entry.name.endsWith('.requests.json');
      if (!isRegistry && !isRequests) continue;
      const relativePath = posix.join(
        'knowledge',
        'registries',
        entry.name,
      );
      let absolutePath: string;
      try {
        absolutePath = resolveContainedPath(workspaceRoot, relativePath, {
          mustExist: true,
        });
      } catch {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(absolutePath, 'utf8'));
      } catch {
        continue;
      }
      if (isRequests) {
        if (!Array.isArray(parsed)) continue;
        const queue = parsed as ExtensionQueueItem[];
        const item = queue.find((candidate) => candidate.id === requestId);
        if (!item) continue;
        if (item.status === 'human_queue') {
          item.status = 'pending_router';
          atomicWriteJson(absolutePath, queue);
        }
        return;
      }
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !Array.isArray((parsed as Partial<ClusterRegistry>).extension_queue)
      ) {
        continue;
      }
      const registry = parsed as ClusterRegistry;
      const item = registry.extension_queue.find(
        (candidate) => candidate.id === requestId,
      );
      if (!item) continue;
      if (item.status === 'human_queue') {
        item.status = 'pending_router';
        atomicWriteJson(absolutePath, registry);
      }
      return;
    }
    throw new Error(`Extension request not found: ${requestId}`);
  });
}
