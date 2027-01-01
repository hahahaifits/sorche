/**
 * Merge queue (Stage 4C Lane 1, v1.8).
 *
 * Serial 1-by-1 integration through a dedicated `_integration` worktree.
 * `git merge-tree --write-tree` provides a zero-write conflict dry-run;
 * accepted commits are rebased onto the integration head, re-gated, and then
 * fast-forwarded. Priority is `unblocks_count DESC`, FIFO on `enqueued_at`.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { GateResult } from './gate';
import { areRwPathsDisjoint } from './scope-scheduler';
import type { ScopeRecord, ScopeStore } from './scope-store';

export type MergeQueueStatus =
  | 'queued'
  | 'dry_run'
  | 'rebasing'
  | 'gating'
  | 'merged'
  | 'conflict'
  | 'aborted';

export interface MergeQueueItem {
  queue_id: number;
  scope_id: string;
  lease_epoch: number;
  commit_sha: string;
  base_sha: string;
  unblocks_count: number;
  status: MergeQueueStatus;
  enqueued_at: string;
}

interface MergeQueueDbRow {
  queue_id: number;
  scope_id: string;
  lease_epoch: number;
  commit_sha: string;
  base_sha: string;
  unblocks_count: number;
  status: string;
  enqueued_at: string;
}

interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runGit(args: string[], cwd: string): Promise<GitResult> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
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

function resolveWorktreePath(repoRoot: string, worktree: string): string {
  return isAbsolute(worktree) ? resolve(worktree) : resolve(repoRoot, worktree);
}

function toItem(row: MergeQueueDbRow): MergeQueueItem {
  return {
    queue_id: Number(row.queue_id),
    scope_id: row.scope_id,
    lease_epoch: Number(row.lease_epoch),
    commit_sha: row.commit_sha,
    base_sha: row.base_sha,
    unblocks_count: Number(row.unblocks_count),
    status: row.status as MergeQueueStatus,
    enqueued_at: row.enqueued_at,
  };
}

function setQueueStatus(
  store: ScopeStore,
  queueId: number,
  status: MergeQueueStatus,
): void {
  store.db.run('UPDATE merge_queue SET status = ? WHERE queue_id = ?', [
    status,
    queueId,
  ]);
}

export interface RecoverIntegrationResult {
  aborted: boolean;
  resetCount: number;
}

/**
 * Startup recovery: abort a half-finished rebase in the dedicated integration
 * worktree and requeue interrupted `rebasing` / `gating` entries.
 */
export async function recoverIntegrationWorktree(
  repoRoot: string,
  integrationWorktree: string,
  store: ScopeStore,
): Promise<RecoverIntegrationResult> {
  const worktree = resolveWorktreePath(repoRoot, integrationWorktree);
  let aborted = false;

  if (existsSync(worktree)) {
    const gitDirResult = await runGit(['rev-parse', '--git-dir'], worktree);
    if (gitDirResult.exitCode === 0) {
      const rawGitDir = gitDirResult.stdout.trim();
      const gitDir = isAbsolute(rawGitDir)
        ? rawGitDir
        : resolve(worktree, rawGitDir);
      const rebaseDir =
        existsSync(resolve(gitDir, 'rebase-merge')) ||
        existsSync(resolve(gitDir, 'rebase-apply'));
      if (rebaseDir) {
        await runGit(['rebase', '--abort'], worktree);
        aborted = true;
      }
    }
  }

  const result = store.db.run(
    `UPDATE merge_queue
        SET status = 'queued'
      WHERE status IN ('rebasing', 'gating')`,
  );
  return { aborted, resetCount: Number(result.changes) };
}

export interface EnqueueMergeInput {
  scopeId: string;
  leaseEpoch: number;
  commitSha: string;
  baseSha?: string;
  now?: Date;
}

export type EnqueueMergeResult =
  | { ok: true; queueId: number; unblocksCount: number }
  | { ok: false; reason: 'stale_epoch'; currentEpoch: number }
  | { ok: false; reason: 'not_found' };

/**
 * Fence-check the lease epoch, count `=WAIT` scopes waiting on this scope, and
 * enqueue a `queued` merge item atomically.
 */
export function enqueueMerge(
  store: ScopeStore,
  input: EnqueueMergeInput,
): EnqueueMergeResult {
  if (!input.scopeId || !input.commitSha) {
    throw new Error('scopeId and commitSha are required');
  }
  store.db.exec('BEGIN IMMEDIATE');
  let queueId: number;
  let unblocksCount: number;
  try {
    const scope = store.getScope(input.scopeId);
    if (!scope) {
      store.db.exec('ROLLBACK');
      return { ok: false, reason: 'not_found' };
    }
    if (input.leaseEpoch !== scope.active_epoch) {
      const currentEpoch = scope.active_epoch;
      store.db.exec('ROLLBACK');
      return { ok: false, reason: 'stale_epoch', currentEpoch };
    }
    unblocksCount = store
      .listScopes()
      .filter(
        (candidate) =>
          candidate.status === '=WAIT' &&
          (candidate.depends_on.includes(input.scopeId) ||
            candidate.blocked_by.includes(input.scopeId)),
      ).length;
    const enqueuedAt = (input.now ?? new Date()).toISOString();
    const insert = store.db.run(
      `INSERT INTO merge_queue (
         scope_id, lease_epoch, commit_sha, base_sha, unblocks_count, status,
         enqueued_at
       ) VALUES (?, ?, ?, ?, ?, 'queued', ?)`,
      [
        input.scopeId,
        input.leaseEpoch,
        input.commitSha,
        input.baseSha ?? '',
        unblocksCount,
        enqueuedAt,
      ],
    );
    queueId = Number(insert.lastInsertRowid);
    store.db.exec('COMMIT');
  } catch (error) {
    try {
      store.db.exec('ROLLBACK');
    } catch {
      // Ignore missing transaction.
    }
    throw error;
  }

  store.emitBoardEvent(input.scopeId, 'merge_enqueued', {
    queue_id: queueId,
    unblocks_count: unblocksCount,
    commit_sha: input.commitSha,
  });
  return { ok: true, queueId, unblocksCount };
}

/** Highest `unblocks_count`, then FIFO by `enqueued_at`, then `queue_id`. */
export function dequeueNextMerge(store: ScopeStore): MergeQueueItem | null {
  const row = store.db
    .query(
      `SELECT * FROM merge_queue
        WHERE status = 'queued'
        ORDER BY unblocks_count DESC, enqueued_at ASC, queue_id ASC
        LIMIT 1`,
    )
    .get() as MergeQueueDbRow | null;
  return row ? toItem(row) : null;
}

export type DryRunMergeResult =
  | { clean: true; treeSha: string }
  | {
      clean: false;
      fatal: boolean;
      conflictedFiles: string[];
      rawOutput: string;
    };

/**
 * `git merge-tree --write-tree --name-only` performs a real merge in memory and
 * writes nothing to disk. Conflict names are emitted after the tree OID.
 */
export async function dryRunMergeTree(
  repoRoot: string,
  integrationBranch: string,
  commitSha: string,
): Promise<DryRunMergeResult> {
  const result = await runGit(
    [
      '-c',
      'core.quotepath=false',
      'merge-tree',
      '--write-tree',
      '--name-only',
      integrationBranch,
      commitSha,
    ],
    repoRoot,
  );
  const rawOutput = `${result.stdout}${result.stderr}`;
  const lines = result.stdout.split('\n');
  const treeSha = (lines[0] ?? '').trim();

  if (result.exitCode === 0) {
    return { clean: true, treeSha };
  }
  if (result.exitCode !== 1) {
    return {
      clean: false,
      fatal: true,
      conflictedFiles: [],
      rawOutput,
    };
  }

  const conflictedFiles: string[] = [];
  for (const line of lines.slice(1)) {
    if (line.trim() === '') break;
    conflictedFiles.push(line.trim());
  }
  if (conflictedFiles.length === 0) {
    for (const line of lines) {
      const match = line.match(/CONFLICT \([^)]*\): (?:Merge conflict in )?(.+)$/);
      if (match?.[1]) conflictedFiles.push(match[1].trim());
    }
  }
  if (conflictedFiles.length === 0) {
    // Some Git versions exit 1 for invalid revisions/fatal merge-tree errors;
    // treat exit 1 with no conflict file names as fatal, not as an empty conflict.
    return {
      clean: false,
      fatal: true,
      conflictedFiles: [],
      rawOutput,
    };
  }
  return {
    clean: false,
    fatal: false,
    conflictedFiles: Array.from(new Set(conflictedFiles)),
    rawOutput,
  };
}

async function ensureIntegrationWorktree(
  repoRoot: string,
  integrationWorktree: string,
  integrationBranch: string,
): Promise<string> {
  const worktree = resolveWorktreePath(repoRoot, integrationWorktree);
  const branchRef = `refs/heads/${integrationBranch}`;
  const branchCheck = await runGit(
    ['rev-parse', '--verify', '--quiet', branchRef],
    repoRoot,
  );
  if (branchCheck.exitCode !== 0) {
    const head = await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
    if (head.exitCode !== 0) {
      throw new Error('Repository has no HEAD commit to branch from');
    }
    const create = await runGit(
      ['branch', integrationBranch, head.stdout.trim()],
      repoRoot,
    );
    if (create.exitCode !== 0) {
      throw new Error(`git branch failed: ${create.stderr.trim()}`);
    }
  }

  if (!existsSync(worktree)) {
    mkdirSync(dirname(worktree), { recursive: true });
    const add = await runGit(
      ['worktree', 'add', '--force', worktree, integrationBranch],
      repoRoot,
    );
    if (add.exitCode !== 0) {
      throw new Error(`git worktree add failed: ${add.stderr.trim()}`);
    }
  } else {
    const top = await runGit(['rev-parse', '--show-toplevel'], worktree);
    if (top.exitCode !== 0) {
      throw new Error(`Integration path is not a git worktree: ${worktree}`);
    }
  }

  // Abort any stale rebase before trying to restore the branch checkout.
  await runGit(['rebase', '--abort'], worktree);
  const current = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], worktree);
  if (current.exitCode !== 0 || current.stdout.trim() !== integrationBranch) {
    const checkout = await runGit(
      ['checkout', '-f', integrationBranch],
      worktree,
    );
    if (checkout.exitCode !== 0) {
      throw new Error(`git checkout failed: ${checkout.stderr.trim()}`);
    }
  }
  return worktree;
}

async function restoreIntegration(
  worktree: string,
  integrationBranch: string,
  headBefore: string,
): Promise<void> {
  await runGit(['rebase', '--abort'], worktree);
  await runGit(['checkout', '-f', integrationBranch], worktree);
  await runGit(['reset', '--hard', headBefore], worktree);
  await runGit(['clean', '-fd'], worktree);
}

async function getConflictedFiles(worktree: string): Promise<string[]> {
  const result = await runGit(
    ['diff', '--name-only', '--diff-filter=U', '-z'],
    worktree,
  );
  if (result.exitCode !== 0) return [];
  return result.stdout.split('\0').map((entry) => entry.trim()).filter(Boolean);
}

function scopeContainsFiles(
  scope: ScopeRecord,
  files: string[],
  repoRoot: string,
): boolean {
  if (files.length === 0) return true;
  if (scope.paths_rw.length === 0) return false;
  return files.every((file) =>
    scope.paths_rw.some(
      (scopePath) => !areRwPathsDisjoint([scopePath], [file], repoRoot),
    ),
  );
}

export interface ProcessNextMergeOptions {
  store: ScopeStore;
  repoRoot: string;
  integrationBranch: string;
  integrationWorktree: string;
  maxRebaseAttempts?: number;
  runIntegrationGate?: (
    worktreePath: string,
  ) => Promise<GateResult> | GateResult;
}

export type ProcessNextMergeOutcome =
  | { outcome: 'idle' }
  | {
      outcome: 'merged';
      newIntegrationSha: string;
      entryNode: MergeQueueItem;
    }
  | {
      outcome: 'retry_recovery';
      entryNode: MergeQueueItem;
      conflictedFiles: string[];
    }
  | {
      outcome: 'conflict';
      entryNode: MergeQueueItem;
      conflictedFiles: string[];
    }
  | { outcome: 'aborted'; entryNode: MergeQueueItem; reason?: string };

function routeFailure(
  store: ScopeStore,
  entry: MergeQueueItem,
  maxAttempts: number,
  conflictedFiles: string[],
  inScope: boolean,
): ProcessNextMergeOutcome {
  const fresh = store.getScope(entry.scope_id);
  const attempts = (fresh?.rebase_attempts ?? 0) + 1;
  store.transitionScope(entry.scope_id, entry.lease_epoch, {
    rebase_attempts: attempts,
  });
  if (attempts < maxAttempts && inScope) {
    setQueueStatus(store, entry.queue_id, 'queued');
    return { outcome: 'retry_recovery', entryNode: entry, conflictedFiles };
  }
  setQueueStatus(store, entry.queue_id, 'conflict');
  store.transitionScope(entry.scope_id, entry.lease_epoch, {
    status: '=BLK',
    sub_reason: 'merge_conflict',
    phase: 'merge',
  });
  return { outcome: 'conflict', entryNode: entry, conflictedFiles };
}

/**
 * Process exactly one queued merge:
 * fence → integration worktree → dry-run → rebase → gate → fast-forward.
 */
export async function processNextMerge(
  options: ProcessNextMergeOptions,
): Promise<ProcessNextMergeOutcome> {
  const { store, repoRoot, integrationBranch, integrationWorktree } = options;
  const maxAttempts = Math.max(1, options.maxRebaseAttempts ?? 2);

  const entry = dequeueNextMerge(store);
  if (!entry) return { outcome: 'idle' };

  const scope = store.getScope(entry.scope_id);
  if (!scope) {
    setQueueStatus(store, entry.queue_id, 'aborted');
    return { outcome: 'aborted', entryNode: entry, reason: 'scope_not_found' };
  }
  if (entry.lease_epoch !== scope.active_epoch) {
    setQueueStatus(store, entry.queue_id, 'aborted');
    return { outcome: 'aborted', entryNode: entry, reason: 'stale_epoch' };
  }

  let worktree: string;
  try {
    worktree = await ensureIntegrationWorktree(
      repoRoot,
      integrationWorktree,
      integrationBranch,
    );
  } catch (error) {
    setQueueStatus(store, entry.queue_id, 'aborted');
    return {
      outcome: 'aborted',
      entryNode: entry,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  const headBefore = (
    await runGit(['rev-parse', 'HEAD'], worktree)
  ).stdout.trim();

  setQueueStatus(store, entry.queue_id, 'dry_run');
  const dryRun = await dryRunMergeTree(
    repoRoot,
    integrationBranch,
    entry.commit_sha,
  );

  if (!dryRun.clean) {
    if (dryRun.fatal === true) {
      setQueueStatus(store, entry.queue_id, 'aborted');
      return {
        outcome: 'aborted',
        entryNode: entry,
        reason: dryRun.rawOutput.trim() || 'merge_tree_failed',
      };
    }
    const inScope = scopeContainsFiles(scope, dryRun.conflictedFiles, repoRoot);
    return routeFailure(
      store,
      entry,
      maxAttempts,
      dryRun.conflictedFiles,
      inScope,
    );
  }

  const skipRebase =
    entry.base_sha !== '' &&
    entry.base_sha === headBefore &&
    scope.sub_reason !== 'stale_base';
  let candidateSha = entry.commit_sha;
  let gatePhase = false;

  try {
    if (!skipRebase) {
      setQueueStatus(store, entry.queue_id, 'rebasing');
      const detach = await runGit(
        ['checkout', '--detach', '--force', entry.commit_sha],
        worktree,
      );
      if (detach.exitCode !== 0) {
        await restoreIntegration(worktree, integrationBranch, headBefore);
        return routeFailure(store, entry, maxAttempts, [], false);
      }
      const rebase = await runGit(['rebase', headBefore], worktree);
      if (rebase.exitCode !== 0) {
        const conflictedFiles = await getConflictedFiles(worktree);
        await restoreIntegration(worktree, integrationBranch, headBefore);
        const inScope = scopeContainsFiles(scope, conflictedFiles, repoRoot);
        return routeFailure(
          store,
          entry,
          maxAttempts,
          conflictedFiles,
          inScope,
        );
      }
      candidateSha = (
        await runGit(['rev-parse', 'HEAD'], worktree)
      ).stdout.trim();
    } else {
      const detach = await runGit(
        ['checkout', '--detach', '--force', entry.commit_sha],
        worktree,
      );
      if (detach.exitCode !== 0) {
        await restoreIntegration(worktree, integrationBranch, headBefore);
        return routeFailure(store, entry, maxAttempts, [], false);
      }
    }

    setQueueStatus(store, entry.queue_id, 'gating');
    gatePhase = true;
    let gatePassed = true;
    if (options.runIntegrationGate) {
      const gateResult = await options.runIntegrationGate(worktree);
      gatePassed = gateResult.passed;
    }
    if (!gatePassed) {
      await restoreIntegration(worktree, integrationBranch, headBefore);
      return routeFailure(store, entry, maxAttempts, [], true);
    }
  } catch {
    await restoreIntegration(worktree, integrationBranch, headBefore);
    return routeFailure(store, entry, maxAttempts, [], gatePhase);
  }

  const currentScope = store.getScope(entry.scope_id);
  if (!currentScope || currentScope.active_epoch !== entry.lease_epoch) {
    await restoreIntegration(worktree, integrationBranch, headBefore);
    setQueueStatus(store, entry.queue_id, 'aborted');
    return { outcome: 'aborted', entryNode: entry, reason: 'stale_epoch' };
  }

  const checkout = await runGit(
    ['checkout', '-f', integrationBranch],
    worktree,
  );
  if (checkout.exitCode !== 0) {
    await restoreIntegration(worktree, integrationBranch, headBefore);
    return routeFailure(store, entry, maxAttempts, [], false);
  }
  const fastForward = await runGit(
    ['merge', '--ff-only', candidateSha],
    worktree,
  );
  if (fastForward.exitCode !== 0) {
    await restoreIntegration(worktree, integrationBranch, headBefore);
    return routeFailure(store, entry, maxAttempts, [], false);
  }

  const newIntegrationSha = (
    await runGit(['rev-parse', 'HEAD'], worktree)
  ).stdout.trim();
  const releaseResult = store.releaseLease(entry.scope_id, entry.lease_epoch);
  const transitionResult = store.transitionScope(
    entry.scope_id,
    entry.lease_epoch,
    {
      status: '=DONE',
      phase: 'merged',
      sub_reason: '',
    },
  );
  if (!releaseResult.ok || !transitionResult.ok) {
    setQueueStatus(store, entry.queue_id, 'aborted');
    return { outcome: 'aborted', entryNode: entry, reason: 'stale_epoch' };
  }
  setQueueStatus(store, entry.queue_id, 'merged');
  return { outcome: 'merged', newIntegrationSha, entryNode: entry };
}
