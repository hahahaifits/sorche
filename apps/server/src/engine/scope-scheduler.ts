/**
 * Scope scheduler (Stage 4C Lane 1, v1.8).
 *
 * Canonical RW prefix-trie collision checks, static DAG validation, dynamic
 * wait-for-graph deadlock breaking, read-set (`stale_base`) propagation,
 * exclusive maintenance barriers, a FIFO gate semaphore, and deterministic
 * per-lane port/TMPDIR allocation.
 */

import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import type { ScopeRecord, ScopeStore } from './scope-store';

export const LANE_PORT_BASE = 41_000;

/** Normalize a scope path: POSIX separators, no trailing glob, no symlinks. */
export function canonicalScopePath(rawPath: string, repoRoot?: string): string {
  let value = String(rawPath ?? '').trim().replace(/\\/g, '/');
  while (value.startsWith('./')) value = value.slice(2);
  value = value.replace(/\/+/g, '/');

  let stripped = true;
  while (stripped) {
    stripped = false;
    if (value.endsWith('/**')) {
      value = value.slice(0, -3);
      stripped = true;
    } else if (value.endsWith('/*')) {
      value = value.slice(0, -2);
      stripped = true;
    }
    value = value.replace(/\/+$/, '');
  }

  if (value === '' || value === '.') return '';

  // Any remaining wildcard segment collapses to its literal prefix so nested
  // paths still collide conservatively.
  const wildcard = value.search(/[*?[\]]/);
  if (wildcard >= 0) value = value.slice(0, wildcard).replace(/\/+$/, '');
  if (value === '' || value === '.') return '';

  if (repoRoot && existsSync(repoRoot)) {
    return realpathRelative(repoRoot, value);
  }
  return value;
}

function realpathRelative(repoRoot: string, relativePath: string): string {
  const rootReal = realpathSync(resolve(repoRoot));
  let candidate = resolve(rootReal, relativePath);
  const suffix: string[] = [];
  while (!existsSync(candidate)) {
    const parent = dirname(candidate);
    if (parent === candidate) break;
    suffix.unshift(basename(candidate));
    candidate = parent;
  }
  if (!existsSync(candidate)) return relativePath;
  const real = realpathSync(candidate);
  const relReal = relative(rootReal, real).replace(/\\/g, '/');
  if (relReal === '') return suffix.join('/');
  if (relReal === '..' || relReal.startsWith('../') || isAbsolute(relReal)) {
    throw new Error(
      `Scope path escapes repository root via symlink: ${relativePath}`,
    );
  }
  return [relReal, ...suffix].filter(Boolean).join('/');
}

/** True when two canonical paths are equal or one contains the other. */
export function pathsOverlap(a: string, b: string): boolean {
  const left = canonicalScopePath(a);
  const right = canonicalScopePath(b);
  if (!left || !right) return false;
  return (
    left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
  );
}

/**
 * Pairwise RW disjointness using canonical, symlink-resolved prefix matching.
 * `src/auth/**` and `src/auth/authn.ts` (or a symlink to that folder) collide.
 */
export function areRwPathsDisjoint(
  leftPaths: string[],
  rightPaths: string[],
  repoRoot: string,
): boolean {
  for (const left of leftPaths) {
    const canonicalLeft = canonicalScopePath(left, repoRoot);
    if (!canonicalLeft) continue;
    for (const right of rightPaths) {
      const canonicalRight = canonicalScopePath(right, repoRoot);
      if (!canonicalRight) continue;
      if (
        canonicalLeft === canonicalRight ||
        canonicalLeft.startsWith(`${canonicalRight}/`) ||
        canonicalRight.startsWith(`${canonicalLeft}/`)
      ) {
        return false;
      }
    }
  }
  return true;
}

export type StaticDagResult =
  | { ok: true; order: string[] }
  | { ok: false; cycle: string[] };

function findCycle(
  nodes: string[],
  deps: Map<string, string[]>,
  idSet: Set<string>,
): string[] {
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];

  const visit = (node: string): string[] | null => {
    const current = state.get(node);
    if (current === 1) {
      const index = stack.indexOf(node);
      return [...stack.slice(index), node];
    }
    if (current === 2) return null;
    state.set(node, 1);
    stack.push(node);
    for (const dep of deps.get(node) ?? []) {
      if (!idSet.has(dep)) continue;
      const found = visit(dep);
      if (found) return found;
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const node of nodes) {
    const found = visit(node);
    if (found) return found;
  }
  return [];
}

/**
 * Kahn topological sort over `depends_on`. Dependencies come before dependents;
 * a cycle returns the offending chain and costs zero tokens (no model call).
 */
export function validateStaticDag(
  scopes: Array<Pick<ScopeRecord, 'scope_id' | 'depends_on'>>,
): StaticDagResult {
  const ids: string[] = [];
  const idSet = new Set<string>();
  const deps = new Map<string, string[]>();
  for (const scope of scopes) {
    if (idSet.has(scope.scope_id)) continue;
    idSet.add(scope.scope_id);
    ids.push(scope.scope_id);
    deps.set(
      scope.scope_id,
      scope.depends_on.filter((dep) => dep !== scope.scope_id),
    );
  }

  const indegree = new Map<string, number>();
  const reverse = new Map<string, string[]>();
  for (const id of ids) indegree.set(id, 0);
  for (const id of ids) {
    for (const dep of deps.get(id) ?? []) {
      if (!idSet.has(dep)) continue;
      indegree.set(id, (indegree.get(id) ?? 0) + 1);
      const dependents = reverse.get(dep) ?? [];
      dependents.push(id);
      reverse.set(dep, dependents);
    }
  }

  const queue = ids
    .filter((id) => (indegree.get(id) ?? 0) === 0)
    .sort((a, b) => a.localeCompare(b));
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) break;
    order.push(id);
    for (const next of reverse.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) {
        queue.push(next);
        queue.sort((a, b) => a.localeCompare(b));
      }
    }
  }

  if (order.length !== ids.length) {
    return { ok: false, cycle: findCycle(ids, deps, idSet) };
  }
  return { ok: true, order };
}

export type AddDynamicBlockerResult =
  | { ok: true; blockedBy: string[]; seq: number }
  | { ok: false; deadlockCycle: string[]; digestTrigger: 'stage_transition' };

/**
 * Add a dynamic blocker edge. If `blockedByScopeId` can already reach
 * `fromScopeId` across `depends_on ∪ blocked_by`, the edge is rejected and the
 * triggering scope is flipped to `=BLK` (`deadlock_detected`).
 */
export function addDynamicBlocker(
  store: ScopeStore,
  fromScopeId: string,
  blockedByScopeId: string,
): AddDynamicBlockerResult {
  const byId = new Map(store.listScopes().map((scope) => [scope.scope_id, scope]));
  const from = byId.get(fromScopeId);
  if (!from) throw new Error(`Unknown scope: ${fromScopeId}`);
  if (!byId.has(blockedByScopeId)) {
    throw new Error(`Unknown blocked-by scope: ${blockedByScopeId}`);
  }

  const visited = new Set<string>();
  const path: string[] = [blockedByScopeId];
  const reachesFrom = (current: string): boolean => {
    if (current === fromScopeId) return true;
    if (visited.has(current)) return false;
    visited.add(current);
    const scope = byId.get(current);
    if (!scope) return false;
    for (const next of [...scope.depends_on, ...scope.blocked_by]) {
      if (!byId.has(next)) continue;
      path.push(next);
      if (reachesFrom(next)) return true;
      path.pop();
    }
    return false;
  };

  if (blockedByScopeId === fromScopeId || reachesFrom(blockedByScopeId)) {
    const deadlockCycle =
      blockedByScopeId === fromScopeId
        ? [fromScopeId, fromScopeId]
        : [fromScopeId, ...path];
    const deadlockTransition = store.transitionScope(
      fromScopeId,
      from.active_epoch,
      {
        status: '=BLK',
        sub_reason: 'deadlock_detected',
        phase: 'deadlock',
        metadata: { deadlockCycle, blockedByScopeId },
      },
    );
    if (!deadlockTransition.ok) {
      return {
        ok: false,
        deadlockCycle,
        digestTrigger: 'stage_transition',
      };
    }
    return {
      ok: false,
      deadlockCycle,
      digestTrigger: 'stage_transition',
    };
  }

  const blockedBy = Array.from(
    new Set([...from.blocked_by, blockedByScopeId]),
  );
  const result = store.transitionScope(fromScopeId, from.active_epoch, {
    blocked_by: blockedBy,
    ...(from.status === '=TODO' ? { status: '=WAIT' as const } : {}),
  });
  if (!result.ok) {
    return {
      ok: false,
      deadlockCycle: [],
      digestTrigger: 'stage_transition',
    };
  }
  return { ok: true, blockedBy, seq: result.seq };
}

/**
 * Mark active lanes whose read-set overlaps a passed contract change as
 * `stale_base` without killing them mid-flight.
 */
export function propagateContractChange(
  store: ScopeStore,
  changedScopeId: string,
  changedPaths: string[],
  repoRoot: string,
): string[] {
  const changedScope = store.getScope(changedScopeId);
  if (!changedScope || !changedScope.contract_change) return [];
  const effectivePaths =
    changedPaths.length > 0 ? changedPaths : changedScope.paths_rw;
  if (effectivePaths.length === 0) return [];

  const affected: string[] = [];
  for (const lane of store.listScopes()) {
    if (lane.scope_id === changedScopeId) continue;
    if (lane.status !== '=ACT') continue;
    if (lane.paths_ro.length === 0) continue;
    if (lane.sub_reason === 'stale_base') continue;
    if (areRwPathsDisjoint(lane.paths_ro, effectivePaths, repoRoot)) continue;
    const result = store.transitionScope(lane.scope_id, lane.active_epoch, {
      sub_reason: 'stale_base',
    });
    if (result.ok) affected.push(lane.scope_id);
  }
  return affected;
}

/** True when an RW set collides with a globally serialized path. */
export function isExclusivePath(
  pathsRw: string[],
  globalSerializedPaths: string[],
): boolean {
  if (globalSerializedPaths.length === 0) return false;
  for (const rwPath of pathsRw) {
    const canonicalRw = canonicalScopePath(rwPath);
    if (!canonicalRw) continue;
    for (const serializedPath of globalSerializedPaths) {
      const canonicalSerialized = canonicalScopePath(serializedPath);
      if (!canonicalSerialized) continue;
      if (
        canonicalRw === canonicalSerialized ||
        canonicalRw.startsWith(`${canonicalSerialized}/`) ||
        canonicalSerialized.startsWith(`${canonicalRw}/`)
      ) {
        return true;
      }
    }
  }
  return false;
}

/** `package.json` / `bun.lock*` edits require explicit human approval. */
export function requiresDependencyApproval(pathsRw: string[]): boolean {
  return pathsRw.some((rawPath) => {
    const canonical = canonicalScopePath(rawPath);
    const base = canonical.split('/').pop() ?? canonical;
    return base === 'package.json' || base.startsWith('bun.lock');
  });
}

export interface SchedulerConfig {
  max_parallel_lanes: number;
  global_serialized_paths?: string[];
  detect_semantic_stale_base?: boolean;
}

export interface SelectionBlocked {
  scopeId: string;
  reason: string;
}

export interface SelectionResult {
  mode: 'parallel' | 'drain' | 'idle';
  admitted: string[];
  exclusiveScopeId?: string;
  blocked: SelectionBlocked[];
}

/**
 * Admit up to `max_parallel_lanes - active` pairwise RW-disjoint `=TODO`
 * scopes. An exclusive scope drains first: zero admissions until all active
 * lanes finish, then only the exclusive scope runs.
 */
export function selectNextRunnableScopes(
  scopes: ScopeRecord[],
  config: SchedulerConfig,
  repoRoot: string,
): SelectionResult {
  const maxParallel = Math.max(0, Math.trunc(config.max_parallel_lanes));
  const globalSerialized = config.global_serialized_paths ?? [];
  const done = new Set(
    scopes.filter((scope) => scope.status === '=DONE').map((scope) => scope.scope_id),
  );
  const active = scopes.filter((scope) => scope.status === '=ACT');
  const blocked: SelectionBlocked[] = [];

  const activeExclusive = active.find(
    (scope) =>
      scope.exclusive_lock === true ||
      isExclusivePath(scope.paths_rw, globalSerialized),
  );
  if (activeExclusive) {
    return {
      mode: 'drain',
      admitted: [],
      exclusiveScopeId: activeExclusive.scope_id,
      blocked,
    };
  }

  const isReady = (scope: ScopeRecord): boolean =>
    scope.status === '=TODO' &&
    scope.blocked_by.length === 0 &&
    scope.depends_on.every((dep) => done.has(dep));

  const contractScopes =
    config.detect_semantic_stale_base === false
      ? []
      : scopes.filter(
          (scope) =>
            scope.contract_change &&
            (scope.status === '=ACT' || scope.status === '=WAIT'),
        );

  const holdsForStaleBase = (scope: ScopeRecord): boolean => {
    if (scope.paths_ro.length === 0) return false;
    return contractScopes.some((contract) => {
      if (contract.scope_id === scope.scope_id) return false;
      const contractPaths =
        contract.paths_rw.length > 0 ? contract.paths_rw : contract.paths_ro;
      return !areRwPathsDisjoint(scope.paths_ro, contractPaths, repoRoot);
    });
  };

  for (const scope of scopes) {
    if (scope.status !== '=TODO' && scope.status !== '=WAIT') continue;
    if (requiresDependencyApproval(scope.paths_rw)) {
      blocked.push({ scopeId: scope.scope_id, reason: 'human_queue' });
    }
  }

  const exclusiveCandidates = scopes.filter(
    (scope) =>
      isReady(scope) &&
      (scope.exclusive_lock ||
        isExclusivePath(scope.paths_rw, globalSerialized)) &&
      !requiresDependencyApproval(scope.paths_rw),
  );

  if (exclusiveCandidates.length > 0) {
    const exclusive = exclusiveCandidates[0]!;
    if (active.length > 0) {
      return {
        mode: 'drain',
        admitted: [],
        exclusiveScopeId: exclusive.scope_id,
        blocked,
      };
    }
    return {
      mode: 'drain',
      admitted: [exclusive.scope_id],
      exclusiveScopeId: exclusive.scope_id,
      blocked,
    };
  }

  if (active.length >= maxParallel) {
    return {
      mode: maxParallel === 0 ? 'idle' : 'parallel',
      admitted: [],
      blocked,
    };
  }

  const capacity = maxParallel - active.length;
  const admitted: string[] = [];
  const admittedScopes: ScopeRecord[] = [];
  const taken = active.map((scope) => scope.paths_rw);
  const candidates = scopes
    .filter((scope) => isReady(scope))
    .sort((a, b) => a.scope_id.localeCompare(b.scope_id));

  for (const candidate of candidates) {
    if (admitted.length >= capacity) break;
    if (requiresDependencyApproval(candidate.paths_rw)) continue;
    if (candidate.exclusive_lock) continue;
    if (holdsForStaleBase(candidate)) {
      blocked.push({ scopeId: candidate.scope_id, reason: 'stale_base' });
      continue;
    }
    const conflictsWithAdmittedContract =
      candidate.contract_change === true &&
      admittedScopes.some(
        (admittedScope) =>
          admittedScope.paths_ro.length > 0 &&
          candidate.paths_rw.length > 0 &&
          !areRwPathsDisjoint(
            candidate.paths_rw,
            admittedScope.paths_ro,
            repoRoot,
          ),
      );
    if (conflictsWithAdmittedContract) {
      blocked.push({ scopeId: candidate.scope_id, reason: 'stale_base' });
      continue;
    }
    const collides = taken.some(
      (rwPaths) => !areRwPathsDisjoint(rwPaths, candidate.paths_rw, repoRoot),
    );
    if (collides) {
      blocked.push({ scopeId: candidate.scope_id, reason: 'rw_conflict' });
      continue;
    }
    admitted.push(candidate.scope_id);
    admittedScopes.push(candidate);
    if (candidate.contract_change === true) {
      contractScopes.push(candidate);
    }
    taken.push(candidate.paths_rw);
  }

  return {
    mode: admitted.length === 0 && maxParallel === 0 ? 'idle' : 'parallel',
    admitted,
    blocked,
  };
}

/** Park dependency-affecting scopes at `=BLK` (`human_queue`). */
export function parkScopesRequiringDependencyApproval(
  store: ScopeStore,
): string[] {
  const parked: string[] = [];
  for (const scope of store.listScopes()) {
    if (scope.status !== '=TODO' && scope.status !== '=WAIT') continue;
    if (!requiresDependencyApproval(scope.paths_rw)) continue;
    const result = store.transitionScope(scope.scope_id, scope.active_epoch, {
      status: '=BLK',
      sub_reason: 'human_queue',
      phase: 'dependency_approval',
    });
    if (result.ok) parked.push(scope.scope_id);
  }
  return parked;
}

/**
 * FIFO async permit queue guaranteeing at most `maxConcurrentGates` callers
 * execute at once. Releasing a permit hands it directly to the next waiter.
 */
export class GateSemaphore {
  private readonly limit: number;
  private active = 0;
  private readonly waiters: Array<(release: () => void) => void> = [];

  constructor(maxConcurrentGates: number) {
    if (!Number.isInteger(maxConcurrentGates) || maxConcurrentGates < 1) {
      throw new Error('maxConcurrentGates must be a positive integer');
    }
    this.limit = maxConcurrentGates;
  }

  get activeCount(): number {
    return this.active;
  }

  get pendingCount(): number {
    return this.waiters.length;
  }

  acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(this.createRelease());
    }
    return new Promise((resolveWaiter) => {
      this.waiters.push(resolveWaiter);
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        // Transfer the permit without dropping the active count.
        next(this.createRelease());
      } else {
        this.active -= 1;
      }
    };
  }

  async run<T>(task: () => Promise<T> | T): Promise<T> {
    const release = await this.acquire();
    try {
      return await task();
    } finally {
      release();
    }
  }
}

export interface LaneResources {
  laneIndex: number;
  lanePort: number;
  tmpdir: string;
  env: Record<string, string>;
}

function sanitizeComponent(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]/g, '_');
  return sanitized === '' || sanitized === '.' || sanitized === '..'
    ? '_'
    : sanitized;
}

/**
 * Deterministic lane resources: `SORCHE_LANE_PORT = 41000 + laneIndex` and
 * `TMPDIR = <tmpBaseDir>/<scopeId>--<runId>`.
 */
export function allocateLaneResources(
  laneIndex: number,
  scopeId: string,
  runId: string,
  tmpBaseDir: string,
): LaneResources {
  if (!Number.isInteger(laneIndex) || laneIndex < 0) {
    throw new Error('laneIndex must be a non-negative integer');
  }
  if (!scopeId || !runId) {
    throw new Error('scopeId and runId are required');
  }
  const base = resolve(tmpBaseDir);
  mkdirSync(base, { recursive: true });
  const tmpdir = resolve(
    base,
    `${sanitizeComponent(scopeId)}--${sanitizeComponent(runId)}`,
  );
  mkdirSync(tmpdir, { recursive: true });
  const lanePort = LANE_PORT_BASE + laneIndex;
  return {
    laneIndex,
    lanePort,
    tmpdir,
    env: {
      SORCHE_LANE_PORT: String(lanePort),
      TMPDIR: tmpdir,
    },
  };
}
