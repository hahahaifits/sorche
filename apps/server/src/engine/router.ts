/**
 * Deterministic Router (Stage 4B Lane 1) — zero LLM tokens.
 *
 * Routing decisions are pure functions of (state, flow). Supports
 * `flow.router.mode === 'initial_map'` (static edge order) and `'full_loop'`
 * (re-evaluates after every step/gate), model pinning/escalation, retry
 * exhaustion, budget/blocked pass-through, and intra-cluster auto-branching
 * for compatible `pending_router` extension requests.
 */

export interface RouterNode {
  id: string;
  role?: string;
  pinned_model?: string | null;
  escalation_model?: string | null;
  escalation_threshold?: number;
  max_retries?: number;
  [key: string]: unknown;
}

export interface RouterEdge {
  from: string;
  to: string;
  [key: string]: unknown;
}

export interface RouterExtensionItem {
  id: string;
  target_symbol?: string;
  breaking_risk?: 'compatible' | 'breaking';
  status?: string;
  cluster?: string;
  [key: string]: unknown;
}

export interface RouterFlow {
  router?: {
    mode?: 'initial_map' | 'full_loop' | string;
    default_escalation_threshold?: number;
  };
  nodes?: RouterNode[];
  edges?: RouterEdge[];
  extension_policy?: {
    intra_cluster_compatible?: 'auto_branch' | 'human_queue';
    cross_gate_or_breaking?: string;
  };
  [key: string]: unknown;
}

export interface RouterState {
  currentNodeId?: string;
  currentNode?: string;
  nodeId?: string;
  completedNodeIds?: string[];
  retryCount?: number;
  attempt?: number;
  consecutiveFailures?: number;
  lastGatePassed?: boolean;
  advance?: boolean;
  budgetExceeded?: boolean;
  blockedReason?: string | null;
  activeCluster?: string;
  extensionQueue?: RouterExtensionItem[];
  pendingExtensions?: RouterExtensionItem[];
  resolvedNodeOrder?: string[];
  /** Optional explicit entry node (otherwise derived from edges/nodes). */
  entryNode?: string;
  [key: string]: unknown;
}

export type RouteDecision =
  | {
      action: 'run_node';
      nodeId: string;
      model: string | null;
      escalated: boolean;
    }
  | {
      action: 'branch_extension';
      cluster: string;
      requestId: string;
    }
  | {
      action: 'halt_blocked';
      status: '=BLK';
      reason: string;
    };

function getNode(
  flow: RouterFlow,
  nodeId: string,
): RouterNode | undefined {
  return (flow.nodes ?? []).find((node) => node.id === nodeId);
}

function getEntryNodeId(
  flow: RouterFlow,
  state: RouterState,
): string | undefined {
  if (typeof state.entryNode === 'string' && state.entryNode) {
    return state.entryNode;
  }
  if (
    Array.isArray(state.resolvedNodeOrder) &&
    state.resolvedNodeOrder.length > 0
  ) {
    const completed = new Set(state.completedNodeIds ?? []);
    const fromOrder = state.resolvedNodeOrder.find(
      (candidate) => !completed.has(candidate),
    );
    if (fromOrder) return fromOrder;
  }
  const nodes = flow.nodes ?? [];
  if (nodes.length === 0) return undefined;
  const edges = flow.edges ?? [];
  const incoming = new Set(edges.map((edge) => edge.to));
  const root = nodes.find((node) => !incoming.has(node.id));
  return (root ?? nodes[0])?.id;
}

function getNextNodeId(
  flow: RouterFlow,
  state: RouterState,
  currentId: string,
): string | undefined {
  const completed = new Set(state.completedNodeIds ?? []);
  const order = state.resolvedNodeOrder;
  if (Array.isArray(order) && order.length > 0) {
    const index = order.indexOf(currentId);
    if (index >= 0) {
      for (let i = index + 1; i < order.length; i++) {
        const candidate = order[i]!;
        if (!completed.has(candidate)) return candidate;
      }
    }
    const firstUncompleted = order.find(
      (candidate) => !completed.has(candidate),
    );
    if (firstUncompleted) return firstUncompleted;
  }
  const edges = flow.edges ?? [];
  const fromCurrent = edges.find(
    (edge) => edge.from === currentId && !completed.has(edge.to),
  );
  if (fromCurrent) return fromCurrent.to;
  const anyNext = edges.find((edge) => !completed.has(edge.to));
  if (anyNext) return anyNext.to;
  const nodes = flow.nodes ?? [];
  const index = nodes.findIndex((node) => node.id === currentId);
  if (index >= 0) {
    for (let i = index + 1; i < nodes.length; i++) {
      const candidate = nodes[i]!.id;
      if (!completed.has(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Deterministic next-step router. Never mutates `state` or `flow`.
 *
 * Router modes:
 * - `initial_map`: follows the static `resolvedNodeOrder` / `edges` sequence
 *   strictly and never branches into `extensionQueue` mid-run;
 * - `full_loop` (default): re-evaluates `extensionQueue` `auto_branch` and
 *   dynamic routing on every call/step.
 *
 * Retry semantics: `retryCount` counts retries already consumed after initial
 * attempt 0. A node with `max_retries: N` allows attempt 0 plus retries
 * `1..N`, and halts with `max_retries_exceeded` when `retryCount > N`.
 * Concretely, `max_retries: 2` allows initial attempt 0 + retry 1 + retry 2
 * (escalating at `threshold: 2`) and halts on `retryCount === 3`;
 * `max_retries: 0` allows attempt 0 only and halts on retry 1.
 */
export function routeNextStep(
  state: RouterState,
  flow: RouterFlow,
): RouteDecision {
  if (state.budgetExceeded === true) {
    return {
      action: 'halt_blocked',
      status: '=BLK',
      reason: 'budgetExceeded',
    };
  }
  if (
    typeof state.blockedReason === 'string' &&
    state.blockedReason.trim() !== ''
  ) {
    return {
      action: 'halt_blocked',
      status: '=BLK',
      reason: state.blockedReason.trim(),
    };
  }

  const routerMode =
    flow.router?.mode === 'initial_map' ? 'initial_map' : 'full_loop';
  const policy = flow.extension_policy;
  if (
    routerMode === 'full_loop' &&
    policy?.intra_cluster_compatible === 'auto_branch'
  ) {
    const queue =
      state.extensionQueue ?? state.pendingExtensions ?? [];
    const activeCluster =
      state.activeCluster ??
      (typeof queue[0]?.cluster === 'string' ? queue[0].cluster : undefined);
    const item = queue.find((candidate) => {
      if (candidate.status !== 'pending_router') return false;
      if (candidate.breaking_risk !== 'compatible') return false;
      if (!activeCluster) return true;
      if (
        typeof candidate.target_symbol === 'string' &&
        candidate.target_symbol.startsWith(`${activeCluster}.`)
      ) {
        return true;
      }
      return candidate.cluster === activeCluster;
    });
    if (item) {
      const cluster =
        activeCluster ??
        item.cluster ??
        (typeof item.target_symbol === 'string'
          ? item.target_symbol.slice(0, item.target_symbol.indexOf('.'))
          : undefined);
      if (cluster) {
        return {
          action: 'branch_extension',
          cluster,
          requestId: item.id,
        };
      }
    }
  }

  const currentId =
    state.currentNodeId ??
    state.currentNode ??
    (typeof state.nodeId === 'string' ? state.nodeId : undefined);
  const completed = new Set(state.completedNodeIds ?? []);
  let targetId: string | undefined;
  let isRetry = false;

  if (currentId) {
    const current = getNode(flow, currentId);
    if (!current) {
      return {
        action: 'halt_blocked',
        status: '=BLK',
        reason: 'unknown_node',
      };
    }
    const shouldAdvance =
      state.advance === true ||
      state.lastGatePassed === true ||
      completed.has(currentId);
    if (shouldAdvance) {
      targetId = getNextNodeId(flow, state, currentId);
      if (!targetId) {
        return {
          action: 'halt_blocked',
          status: '=BLK',
          reason: 'no_next_node',
        };
      }
    } else {
      targetId = currentId;
      isRetry = true;
    }
  } else {
    targetId = getEntryNodeId(flow, state);
  }

  if (!targetId) {
    return {
      action: 'halt_blocked',
      status: '=BLK',
      reason: 'no_entry_node',
    };
  }
  const target = getNode(flow, targetId);
  if (!target) {
    return {
      action: 'halt_blocked',
      status: '=BLK',
      reason: 'unknown_node',
    };
  }

  const retryCount = isRetry
    ? state.retryCount ?? state.attempt ?? 0
    : 0;
  const consecutiveFailures = isRetry
    ? state.consecutiveFailures ?? retryCount
    : 0;
  if (
    typeof target.max_retries === 'number' &&
    retryCount > target.max_retries
  ) {
    return {
      action: 'halt_blocked',
      status: '=BLK',
      reason: 'max_retries_exceeded',
    };
  }

  const threshold =
    target.escalation_threshold ??
    flow.router?.default_escalation_threshold ??
    2;
  const pinnedModel = target.pinned_model ?? null;
  const escalationModel = target.escalation_model ?? null;
  const escalated =
    escalationModel !== null && consecutiveFailures >= threshold;
  return {
    action: 'run_node',
    nodeId: target.id,
    model: escalated ? escalationModel : pinnedModel,
    escalated,
  };
}
