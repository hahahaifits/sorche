/**
 * Isolated git worktree manager for Stage 4B (Lane 1).
 *
 * Uses `Bun.spawn(['git', ...])` arrays only (no shell interpolation). All
 * paths validated through `resolveContainedPath` or strict containment checks
 * against `repoRoot`. `commitStep` enforces denied path locks before creating
 * a commit and rolls back on violation.
 */

import { existsSync } from 'node:fs';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import { resolveContainedPath } from '../shared/safe-path';
import { isPathDenied } from './path-policy';

export interface CommitStepOptions {
  deniedPaths?: string[];
  baseRef?: string;
}

export interface CommitStepResult {
  ok: boolean;
  commitSha?: string;
  violatedPaths?: string[];
}

export interface GitCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runGit(
  args: string[],
  cwd: string,
  input?: string,
): Promise<GitCommandResult> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    stdin: input === undefined ? 'ignore' : new TextEncoder().encode(input),
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      ),
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function assertGitOk(result: GitCommandResult, label: string): void {
  if (result.exitCode !== 0) {
    throw new Error(
      `${label} failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
}

function resolveInsideRepo(
  repoRoot: string,
  candidatePath: string,
): { absolutePath: string; relativePath: string } {
  const rootAbs = resolve(repoRoot);
  if (!existsSync(rootAbs)) {
    throw new Error(`Repository root does not exist: ${repoRoot}`);
  }
  let relativeCandidate: string;
  if (isAbsolute(candidatePath)) {
    const rel = relative(rootAbs, resolve(candidatePath)).replace(/\\/g, '/');
    if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
      throw new Error(`Worktree path escapes repoRoot: ${candidatePath}`);
    }
    relativeCandidate = rel;
  } else {
    relativeCandidate = candidatePath;
  }
  const absolutePath = resolveContainedPath(rootAbs, relativeCandidate);
  const relativePath = relative(rootAbs, absolutePath).replace(/\\/g, '/');
  if (
    relativePath === '' ||
    relativePath === '..' ||
    relativePath.startsWith('../')
  ) {
    throw new Error(`Worktree path escapes repoRoot: ${candidatePath}`);
  }
  return { absolutePath, relativePath };
}

function normalizeChangedPath(entry: string): string | null {
  let normalized = entry.replace(/\\/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (!normalized) return null;
  return posix.normalize(normalized);
}

function hasUnsafeRefWhitespaceOrControl(value: string): boolean {
  return /[\s\u0000-\u001f\u007f]/.test(value);
}

function validateBranchName(branchName: string): void {
  if (
    !branchName ||
    branchName.startsWith('-') ||
    branchName.startsWith('.') ||
    branchName.includes('..') ||
    branchName.includes('//') ||
    branchName.includes('@{') ||
    branchName.endsWith('/') ||
    branchName.endsWith('.') ||
    branchName.endsWith('.lock') ||
    hasUnsafeRefWhitespaceOrControl(branchName) ||
    !/^[A-Za-z0-9._/-]+$/.test(branchName)
  ) {
    throw new Error(`Invalid branch name: ${branchName}`);
  }
}

function validateRefSyntax(ref: string, label: string): void {
  if (
    ref === '' ||
    ref.startsWith('-') ||
    hasUnsafeRefWhitespaceOrControl(ref) ||
    ref.includes('@{') ||
    ref.includes('..')
  ) {
    throw new Error(`Invalid ${label}: ${ref}`);
  }
}

/** Create an isolated git worktree for a branch inside repoRoot. */
export async function createWorktree(
  repoRoot: string,
  worktreePath: string,
  branchName: string,
  baseRef?: string,
): Promise<{ worktreePath: string; branchName: string }> {
  const { absolutePath } = resolveInsideRepo(repoRoot, worktreePath);
  validateBranchName(branchName);
  if (baseRef !== undefined) validateRefSyntax(baseRef, 'baseRef');
  if (existsSync(absolutePath)) {
    throw new Error(`Worktree path already exists: ${worktreePath}`);
  }
  const args = ['worktree', 'add', '-b', branchName, absolutePath];
  if (baseRef !== undefined) args.push(baseRef);
  const result = await runGit(args, repoRoot);
  assertGitOk(result, 'git worktree add');
  return { worktreePath: absolutePath, branchName };
}

/** Remove a worktree cleanly and prune stale metadata. */
export async function removeWorktree(
  repoRoot: string,
  worktreePath: string,
  force = false,
): Promise<void> {
  const { absolutePath } = resolveInsideRepo(repoRoot, worktreePath);
  if (existsSync(absolutePath)) {
    const args = ['worktree', 'remove'];
    if (force) args.push('--force');
    args.push(absolutePath);
    const result = await runGit(args, repoRoot);
    if (result.exitCode !== 0 && existsSync(absolutePath)) {
      assertGitOk(result, 'git worktree remove');
    }
  }
  const prune = await runGit(['worktree', 'prune'], repoRoot);
  assertGitOk(prune, 'git worktree prune');
}

/** List tracked diff names + untracked files as normalized POSIX paths. */
export async function listChangedFiles(
  worktreePath: string,
  baseRef?: string,
): Promise<string[]> {
  if (baseRef !== undefined) validateRefSyntax(baseRef, 'baseRef');
  const changed = new Set<string>();
  const addNulSeparatedPaths = (output: string): void => {
    for (const entry of output.split('\0')) {
      if (!entry) continue;
      const normalized = normalizeChangedPath(entry);
      if (normalized) changed.add(normalized);
    }
  };
  const quotePathArgs = ['-c', 'core.quotepath=false'];
  const headCheck = await runGit(
    ['rev-parse', '--verify', '--quiet', 'HEAD'],
    worktreePath,
  );
  if (headCheck.exitCode === 0) {
    const diff = await runGit(
      [
        ...quotePathArgs,
        'diff',
        '--name-only',
        '-z',
        baseRef ?? 'HEAD',
      ],
      worktreePath,
    );
    assertGitOk(diff, 'git diff --name-only');
    addNulSeparatedPaths(diff.stdout);
  } else {
    const unstaged = await runGit(
      [...quotePathArgs, 'diff', '--name-only', '-z'],
      worktreePath,
    );
    assertGitOk(unstaged, 'git diff --name-only');
    addNulSeparatedPaths(unstaged.stdout);
    const staged = await runGit(
      [...quotePathArgs, 'diff', '--cached', '--name-only', '-z'],
      worktreePath,
    );
    assertGitOk(staged, 'git diff --cached --name-only');
    addNulSeparatedPaths(staged.stdout);
  }
  const untracked = await runGit(
    [
      ...quotePathArgs,
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ],
    worktreePath,
  );
  assertGitOk(untracked, 'git ls-files --others');
  addNulSeparatedPaths(untracked.stdout);
  return Array.from(changed).sort();
}

/** Hard reset + clean untracked files inside the isolated worktree only. */
export async function rollbackWorktree(
  worktreePath: string,
  targetRef: string,
): Promise<void> {
  validateRefSyntax(targetRef, 'targetRef');
  const reset = await runGit(['reset', '--hard', targetRef], worktreePath);
  assertGitOk(reset, 'git reset --hard');
  const clean = await runGit(['clean', '-fd'], worktreePath);
  assertGitOk(clean, 'git clean -fd');
}

/**
 * Stage and commit changes in a worktree. Denied path patterns are checked
 * before staging/committing; violations roll back the worktree and return
 * `{ ok: false, violatedPaths }` without creating a commit.
 */
export async function commitStep(
  worktreePath: string,
  message: string,
  options: CommitStepOptions = {},
): Promise<CommitStepResult> {
  const changedFiles = await listChangedFiles(worktreePath, options.baseRef);
  const deniedPaths = options.deniedPaths ?? [];
  const violatedPaths = changedFiles.filter((file) =>
    isPathDenied(file, deniedPaths),
  );
  if (violatedPaths.length > 0) {
    // Violations only roll back the current uncommitted step; earlier verified
    // step commits must never be discarded even when baseRef is older.
    await rollbackWorktree(worktreePath, 'HEAD');
    return { ok: false, violatedPaths };
  }
  const add = await runGit(['add', '-A'], worktreePath);
  assertGitOk(add, 'git add -A');
  const commit = await runGit(
    ['commit', '-F', '-'],
    worktreePath,
    message.endsWith('\n') ? message : `${message}\n`,
  );
  assertGitOk(commit, 'git commit');
  const sha = await runGit(['rev-parse', 'HEAD'], worktreePath);
  assertGitOk(sha, 'git rev-parse HEAD');
  return { ok: true, commitSha: sha.stdout.trim() };
}

/** Unified diff text for the worktree step, optionally capped by bytes. */
export async function getStepDiff(
  worktreePath: string,
  baseRef?: string,
  maxBytes?: number,
): Promise<string> {
  const args = ['diff', '--no-color'];
  if (baseRef) args.push(baseRef);
  else args.push('HEAD');
  let result = await runGit(args, worktreePath);
  if (result.exitCode !== 0 && !baseRef) {
    result = await runGit(['diff', '--no-color'], worktreePath);
  } else if (result.exitCode !== 0) {
    assertGitOk(result, 'git diff');
  }
  const diff = result.stdout;
  if (maxBytes === undefined || maxBytes < 0) return diff;
  const buffer = Buffer.from(diff, 'utf8');
  if (buffer.byteLength <= maxBytes) return diff;
  return buffer.subarray(0, maxBytes).toString('utf8');
}
