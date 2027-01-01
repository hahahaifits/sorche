/**
 * Path Policy (v1.7 / v1.8)
 *
 * Access matrix enforced by path policy / `bwrap` mounts:
 *  - outside repo, secrets (`.env*`), `ROADMAP.md`, `runs/`, database files:
 *    `DENY` (masked in shell);
 *  - `active_scope`: `RW` for Executor; `RO` for Tester/Planner (except
 *    Planner draft docs during bootstrap);
 *  - `tests/**`: `RW` for Tester, `RO` for Executor;
 *  - `docs/brief/`: `RO` for Planner during bootstrap, `DENY` for Executor;
 *  - `docs/PROGRESS.md` and `workspace/governance/docs/PROGRESS.md`: always
 *    `RO` in worker shells (host `progress-sync.ts` is the only writer).
 *
 * Paths are resolved relative to `worktreeRoot`, never hardcoded to
 * `.sorche/` or `workspace/`, and active-scope targets are validated through
 * `resolveContainedPath` to reject absolute paths, traversal, and symlink
 * escapes. Returned policy paths are concrete absolute host paths under
 * `worktreeRoot` so `bwrap` can bind/mask them directly.
 */

import { existsSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { resolveContainedPath } from '../shared/safe-path';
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

const DEFAULT_DENIED_PATTERNS = [
  '.env*',
  'ROADMAP.md',
  'runs/**',
  'workspace/runs/**',
  '.sorche/runs/**',
  'sorche.db*',
];

function normalizePathValue(value: string): string {
  let normalized = value.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  normalized = normalized.replace(/\/+/g, '/');
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function globBodyToRegex(pattern: string): string {
  let body = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        body += '.*';
        index++;
      } else {
        body += '[^/]*';
      }
    } else if (char === '?') {
      body += '[^/]';
    } else {
      body += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return body;
}

function matchesPattern(targetPath: string, rawPattern: string): boolean {
  const pattern = normalizePathValue(rawPattern);
  if (!pattern) return false;
  const target = normalizePathValue(targetPath);
  if (!target) return false;
  const regex = new RegExp(`^${globBodyToRegex(pattern)}$`);
  if (regex.test(target)) return true;
  if (pattern.endsWith('/**')) {
    const base = pattern.slice(0, -3);
    if (target === base || target.startsWith(`${base}/`)) return true;
  }
  if (!pattern.includes('*') && !pattern.includes('?')) {
    if (target.startsWith(`${pattern}/`)) return true;
  }
  if (!pattern.includes('/')) {
    const basename = target.split('/').pop() ?? target;
    if (regex.test(basename)) return true;
    if (!pattern.includes('*') && !pattern.includes('?')) {
      const segments = target.split('/');
      if (segments.includes(pattern)) return true;
    }
  }
  return false;
}

/** True when `targetPath` matches any denied pattern in `deniedPatterns`. */
export function isPathDenied(
  targetPath: string,
  deniedPatterns: string[],
): boolean {
  if (typeof targetPath !== 'string') return true;
  const normalized = normalizePathValue(targetPath);
  if (!normalized) return true;
  if (normalized.split('/').includes('..')) return true;
  if (normalized.includes('\0')) return true;
  return deniedPatterns.some((pattern) => matchesPattern(normalized, pattern));
}

function isProgressRelativePath(relativePath: string): boolean {
  const normalized = normalizePathValue(relativePath);
  if (normalized === 'docs/PROGRESS.md') return true;
  if (normalized === 'workspace/governance/docs/PROGRESS.md') return true;
  return normalized.split('/').pop() === 'PROGRESS.md';
}

function walkRelativePaths(
  worktreeRoot: string,
  callback: (relativePath: string, absolutePath: string, isDir: boolean) => boolean | void,
): void {
  const rootAbs = resolve(worktreeRoot);
  if (!existsSync(rootAbs)) return;
  const skipDirs = new Set(['.git', 'node_modules']);
  const walk = (absoluteDir: string, relativeDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relativePath = relativeDir
        ? `${relativeDir}/${entry.name}`
        : entry.name;
      const absolutePath = `${absoluteDir}/${entry.name}`;
      const isDir = entry.isDirectory();
      const shouldSkipChildren = callback(relativePath, absolutePath, isDir);
      if (
        isDir &&
        !entry.isSymbolicLink() &&
        !skipDirs.has(entry.name) &&
        shouldSkipChildren !== true
      ) {
        walk(absolutePath, relativePath);
      }
    }
  };
  walk(rootAbs, '');
}

function expandMatchingPaths(
  worktreeRoot: string,
  patterns: string[],
): string[] {
  const results = new Set<string>();
  walkRelativePaths(worktreeRoot, (relativePath, absolutePath) => {
    if (isPathDenied(relativePath, patterns)) {
      results.add(absolutePath);
      return true;
    }
    return false;
  });
  return Array.from(results).sort();
}

function expandExistingTopLevel(worktreeRoot: string): string[] {
  const rootAbs = resolve(worktreeRoot);
  if (!existsSync(rootAbs)) return [];
  let entries;
  try {
    entries = readdirSync(rootAbs, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.map((entry) => `${rootAbs}/${entry.name}`).sort();
}

function relativeToRoot(worktreeRoot: string, absolutePath: string): string {
  return relative(resolve(worktreeRoot), absolutePath).replace(/\\/g, '/');
}

function uniqueSorted(paths: Iterable<string>): string[] {
  return Array.from(new Set(paths)).sort();
}

function normalizeActiveScopeTarget(rawScope: string): string {
  let value = rawScope.trim().replace(/\\/g, '/');
  while (value.startsWith('./')) value = value.slice(2);
  value = value.replace(/\/+/g, '/').replace(/\/+$/, '');
  if (
    value === '' ||
    value === '.' ||
    value === '/' ||
    value === '*' ||
    value === '**'
  ) {
    throw new Error(
      `Root-wide or empty activeScope is not allowed: ${rawScope}`,
    );
  }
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
  if (
    value === '' ||
    value === '.' ||
    value === '/' ||
    value === '*' ||
    value === '**'
  ) {
    throw new Error(
      `Root-wide or empty activeScope is not allowed: ${rawScope}`,
    );
  }
  return value;
}

/** Resolve mount policy for a worker role and active scope. */
export function resolveMountPolicy(
  role: SandboxRole,
  activeScope: string | string[],
  sandboxConfig: SandboxConfig,
  _projectRoot: string,
  worktreeRoot: string,
): ResolvedMountPolicy {
  const wtRootAbs = resolve(worktreeRoot);
  const baseDeniedPatterns = Array.from(
    new Set([
      ...DEFAULT_DENIED_PATTERNS,
      ...(sandboxConfig.hard_denied_in_shell ?? []),
    ]),
  );
  const effectiveDeniedPatterns =
    role === 'executor'
      ? Array.from(
          new Set([...baseDeniedPatterns, 'docs/brief', 'docs/brief/**']),
        )
      : baseDeniedPatterns;

  const deniedAbsolute = new Set(
    expandMatchingPaths(wtRootAbs, effectiveDeniedPatterns),
  );
  const maskedAbsolute = new Set(deniedAbsolute);

  // Resolve every activeScope target safely inside the worktree (throws on
  // absolute paths, traversal, root-wide globs, or symlink escapes). Tester
  // ignores activeScope for writes but still validates it for policy safety.
  // Non-existent activeScope base paths are validated lexically/real-ancestor
  // safe and intentionally skipped for rwPaths below (a missing --bind source
  // would make bwrap fail to start).
  const scopeValues = Array.isArray(activeScope)
    ? activeScope
    : [activeScope];
  const resolvedScopes = scopeValues.map((scopeValue) => {
    const normalizedScope = normalizeActiveScopeTarget(scopeValue);
    const absolutePath = resolveContainedPath(wtRootAbs, normalizedScope);
    return {
      absolutePath,
      relativePath: relativeToRoot(wtRootAbs, absolutePath),
    };
  });

  const roPaths = new Set<string>([wtRootAbs]);
  const rwPaths = new Set<string>();

  const progressMatches = expandMatchingPaths(wtRootAbs, ['PROGRESS.md']);
  for (const progressPath of progressMatches) {
    roPaths.add(progressPath);
  }

  const testsMatches = expandMatchingPaths(wtRootAbs, ['tests', 'tests/**']);
  const briefMatches = expandMatchingPaths(wtRootAbs, [
    'docs/brief',
    'docs/brief/**',
  ]);

  if (role === 'executor') {
    for (const testPath of testsMatches) roPaths.add(testPath);
  } else if (role === 'tester') {
    for (const testPath of testsMatches) rwPaths.add(testPath);
    for (const topLevelPath of expandExistingTopLevel(wtRootAbs)) {
      const rel = relativeToRoot(wtRootAbs, topLevelPath);
      if (isPathDenied(rel, effectiveDeniedPatterns)) continue;
      if (rel === 'tests' || rel.startsWith('tests/')) continue;
      roPaths.add(topLevelPath);
    }
  } else if (role === 'planner') {
    for (const briefPath of briefMatches) roPaths.add(briefPath);
    for (const topLevelPath of expandExistingTopLevel(wtRootAbs)) {
      const rel = relativeToRoot(wtRootAbs, topLevelPath);
      if (isPathDenied(rel, effectiveDeniedPatterns)) continue;
      roPaths.add(topLevelPath);
    }
  }

  const protectedRelativePaths = new Set<string>();
  for (const maskedPath of maskedAbsolute) {
    protectedRelativePaths.add(relativeToRoot(wtRootAbs, maskedPath));
  }
  for (const matches of [progressMatches, testsMatches, briefMatches]) {
    for (const matchedPath of matches) {
      protectedRelativePaths.add(relativeToRoot(wtRootAbs, matchedPath));
    }
  }

  const staticProtectedPrefixes = [
    'tests',
    'docs/brief',
    'docs/PROGRESS.md',
    'workspace/governance/docs/PROGRESS.md',
  ];

  const overlapsProtected = (relativePath: string): boolean => {
    if (isPathDenied(relativePath, effectiveDeniedPatterns)) return true;
    if (isProgressRelativePath(relativePath)) return true;
    for (const protectedPrefix of staticProtectedPrefixes) {
      if (
        relativePath === protectedPrefix ||
        relativePath.startsWith(`${protectedPrefix}/`) ||
        protectedPrefix.startsWith(`${relativePath}/`)
      ) {
        return true;
      }
    }
    if (
      role === 'executor' &&
      isPathDenied(relativePath, [
        'tests',
        'tests/**',
        'docs/brief',
        'docs/brief/**',
      ])
    ) {
      return true;
    }
    if (
      role === 'planner' &&
      isPathDenied(relativePath, [
        'src',
        'src/**',
        'tests',
        'tests/**',
        'docs/brief',
        'docs/brief/**',
      ])
    ) {
      return true;
    }
    for (const protectedRel of protectedRelativePaths) {
      if (
        relativePath === protectedRel ||
        relativePath.startsWith(`${protectedRel}/`) ||
        protectedRel.startsWith(`${relativePath}/`)
      ) {
        return true;
      }
    }
    return false;
  };

  if (role === 'executor' || role === 'planner') {
    for (const scope of resolvedScopes) {
      if (overlapsProtected(scope.relativePath)) continue;
      if (!existsSync(scope.absolutePath)) continue;
      const rootRelative = relative(wtRootAbs, scope.absolutePath);
      if (rootRelative === '' || rootRelative.startsWith('..')) continue;
      rwPaths.add(scope.absolutePath);
    }
  }

  for (const rwPath of Array.from(rwPaths)) {
    if (!existsSync(rwPath)) {
      rwPaths.delete(rwPath);
      continue;
    }
    if (maskedAbsolute.has(rwPath)) rwPaths.delete(rwPath);
    if (deniedAbsolute.has(rwPath)) rwPaths.delete(rwPath);
  }

  const maskedPaths = uniqueSorted(maskedAbsolute);
  return {
    roPaths: uniqueSortedWithFirstRoot(wtRootAbs, roPaths),
    rwPaths: uniqueSorted(rwPaths),
    maskedPaths,
    deniedPaths: maskedPaths,
  };
}

function uniqueSortedWithFirstRoot(
  root: string,
  paths: Set<string>,
): string[] {
  const rest = Array.from(paths)
    .filter((candidate) => candidate !== root)
    .sort();
  return [root, ...rest];
}
