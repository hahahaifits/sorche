/**
 * Path Policy (v1.7)
 *
 * Access matrix enforced by path policy / `bwrap` mounts:
 *  - outside repo, secrets (`.env*`), `ROADMAP.md`, `runs/`, database files:
 *    `DENY`;
 *  - `active_scope`: `RW` for Executor; `RO` for Tester/Planner (except
 *    Planner draft docs during bootstrap);
 *  - `tests/**`: `RW` for Tester, `RO` for Executor;
 *  - `docs/brief/`: `RO` for Planner during bootstrap, `DENY` for Executor;
 *  - `docs/PROGRESS.md`: `RO` in shell (host `progress-sync.ts` is the only
 *    writer).
 *
 * Paths are resolved relative to `projectRoot` / `worktreeRoot`, never
 * hardcoded to `.sorche/` or `workspace/`.
 */

import type { SandboxConfig } from './shell-sandbox';

export type PathAccess = 'DENY' | 'RO' | 'RW';

export type SandboxRole = 'router' | 'planner' | 'tester' | 'executor';

export interface SandboxZoneRule {
  /** Path/glob pattern relative to the project/worktree root. */
  pattern: string;
  access: PathAccess;
}

export interface ResolvedMountPolicy {
  roPaths: string[];
  rwPaths: string[];
  maskedPaths: string[];
  deniedPaths: string[];
}

/** Resolve mount policy for a worker role and active scope. */
export function resolveMountPolicy(
  _role: SandboxRole,
  _activeScope: string | string[],
  _sandboxConfig: SandboxConfig,
  _projectRoot: string,
  _worktreeRoot: string,
): ResolvedMountPolicy {
  throw new Error('path-policy: not implemented');
}

/** True when `targetPath` matches any denied pattern in `deniedPatterns`. */
export function isPathDenied(
  _targetPath: string,
  _deniedPatterns: string[],
): boolean {
  throw new Error('path-policy: not implemented');
}
