/**
 * Stage 4C Lane 1 (v1.8) deterministic parallel control plane checks.
 *
 * Every SQLite database, git repository, worktree, and state file lives under
 * a `mkdtempSync` directory in the system temp dir and is removed in `finally`.
 */

import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateResult } from '../apps/server/src/engine/gate';
import {
  dequeueNextMerge,
  dryRunMergeTree,
  enqueueMerge,
  processNextMerge,
  recoverIntegrationWorktree,
} from '../apps/server/src/engine/merge-queue';
import {
  addDynamicBlocker,
  allocateLaneResources,
  areRwPathsDisjoint,
  GateSemaphore,
  parkScopesRequiringDependencyApproval,
  propagateContractChange,
  requiresDependencyApproval,
  selectNextRunnableScopes,
  validateStaticDag,
} from '../apps/server/src/engine/scope-scheduler';
import {
  defaultProcessChecker,
  LeaseAlreadyHeldError,
  ScopeStore,
  type BoardEvent,
  type ScopeStatus,
} from '../apps/server/src/engine/scope-store';

const BOARD_START = '<!-- SORCHE:BOARD:START -->';
const BOARD_END = '<!-- SORCHE:BOARD:END -->';

function makeTempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'sorche-parallel-'));
}

function runGit(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(['git', ...args], {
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
  if (proc.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed: ${proc.stderr.toString().trim()}`,
    );
  }
  return proc.stdout.toString();
}

function runGitExpectFailure(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(proc.exitCode).not.toBe(0);
}

function revParse(cwd: string, ref: string): string {
  return runGit(cwd, ['rev-parse', ref]).trim();
}

function initRepo(repo: string): void {
  mkdirSync(repo, { recursive: true });
  runGit(repo, ['init', '-q', '-b', 'main']);
  runGit(repo, ['config', 'user.email', 'test@example.com']);
  runGit(repo, ['config', 'user.name', 'Test']);
}

function passedGate(): GateResult {
  return {
    passed: true,
    exitCode: 0,
    command: 'bun test',
    stdout: '',
    stderr: '',
    violatedPaths: [],
    docRefIssues: [],
    apiBreakingChanges: [],
    durationMs: 1,
  };
}

function outsideBoard(text: string): string {
  const start = text.indexOf(BOARD_START);
  const end = text.indexOf(BOARD_END);
  if (start < 0 || end < 0) throw new Error('board markers missing');
  return `${text.slice(0, start)}|${text.slice(end + BOARD_END.length)}`;
}

describe('Stage 4C Lane 1 parallel control plane', () => {
  test('Check 1: canonical RW collisions, exclusive drain barrier, dependency approval', () => {
    const root = makeTempRoot();
    const store = new ScopeStore({
      dbPath: join(root, 'scope.db'),
      stateDir: join(root, 'state'),
    });
    try {
      mkdirSync(join(root, 'src', 'auth'), { recursive: true });
      writeFileSync(join(root, 'src', 'auth', 'authn.ts'), 'export {};\n');
      symlinkSync(join(root, 'src', 'auth'), join(root, 'link-auth'), 'dir');

      // Nested glob vs file and symlink vs real folder must both collide.
      expect(
        areRwPathsDisjoint(['src/auth/**'], ['src/auth/authn.ts'], root),
      ).toBe(false);
      expect(
        areRwPathsDisjoint(['link-auth/**'], ['src/auth/authn.ts'], root),
      ).toBe(false);
      expect(
        areRwPathsDisjoint(['src/auth/**'], ['src/billing/**'], root),
      ).toBe(true);

      store.upsertScope({
        scope_id: 'active-lane',
        status: '=ACT',
        paths_rw: ['src/active'],
      });
      store.upsertScope({
        scope_id: 'exclusive-migration',
        exclusive_lock: true,
        paths_rw: ['src/out'],
      });
      store.upsertScope({
        scope_id: 'normal-lane',
        paths_rw: ['src/normal'],
      });

      let selection = selectNextRunnableScopes(
        store.listScopes(),
        { max_parallel_lanes: 2 },
        root,
      );
      expect(selection.mode).toBe('drain');
      expect(selection.exclusiveScopeId).toBe('exclusive-migration');
      expect(selection.admitted).toEqual([]);

      const active = store.getScope('active-lane');
      expect(active).not.toBeNull();
      store.transitionScope('active-lane', active!.active_epoch, {
        status: '=DONE',
        phase: 'merged',
      });

      selection = selectNextRunnableScopes(
        store.listScopes(),
        { max_parallel_lanes: 2 },
        root,
      );
      expect(selection.mode).toBe('drain');
      expect(selection.admitted).toEqual(['exclusive-migration']);
      expect(selection.admitted).not.toContain('normal-lane');

      store.upsertScope({
        scope_id: 'dependency-edit',
        paths_rw: ['package.json'],
      });
      expect(requiresDependencyApproval(['package.json'])).toBe(true);
      expect(requiresDependencyApproval(['bun.lockb'])).toBe(true);
      expect(requiresDependencyApproval(['src/app.ts'])).toBe(false);

      selection = selectNextRunnableScopes(
        store.listScopes(),
        { max_parallel_lanes: 2 },
        root,
      );
      expect(
        selection.blocked.some(
          (entry) =>
            entry.scopeId === 'dependency-edit' &&
            entry.reason === 'human_queue',
        ),
      ).toBe(true);

      const parked = parkScopesRequiringDependencyApproval(store);
      expect(parked).toEqual(['dependency-edit']);
      const dependencyScope = store.getScope('dependency-edit');
      expect(dependencyScope?.status).toBe('=BLK');
      expect(dependencyScope?.sub_reason).toBe('human_queue');
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Check 2: static DAG cycle preflight and dynamic WFG deadlock breaker', () => {
    const root = makeTempRoot();
    const store = new ScopeStore({ dbPath: join(root, 'scope.db') });
    try {
      const staticScopes = [
        { scope_id: 'A', depends_on: ['B'] },
        { scope_id: 'B', depends_on: ['C'] },
        { scope_id: 'C', depends_on: ['A'] },
      ];
      const invalid = validateStaticDag(staticScopes);
      expect(invalid.ok).toBe(false);
      if (!invalid.ok) {
        expect(invalid.cycle).toContain('A');
        expect(invalid.cycle).toContain('B');
        expect(invalid.cycle).toContain('C');
      }

      const valid = validateStaticDag([
        { scope_id: 'A', depends_on: ['B'] },
        { scope_id: 'B', depends_on: ['C'] },
        { scope_id: 'C', depends_on: [] },
      ]);
      expect(valid).toEqual({ ok: true, order: ['C', 'B', 'A'] });

      store.upsertScope({ scope_id: 'A', paths_rw: ['src/a'] });
      store.upsertScope({ scope_id: 'B', paths_rw: ['src/b'] });

      const first = addDynamicBlocker(store, 'A', 'B');
      expect(first.ok).toBe(true);
      expect(store.getScope('A')?.blocked_by).toEqual(['B']);
      expect(store.getScope('A')?.status).toBe('=WAIT');

      // B -> A would close A -> B -> A: rejected and B parked at =BLK.
      const second = addDynamicBlocker(store, 'B', 'A');
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.deadlockCycle[0]).toBe('B');
        expect(second.deadlockCycle).toContain('A');
        expect(second.digestTrigger).toBe('stage_transition');
      }
      const breaker = store.getScope('B');
      expect(breaker?.status).toBe('=BLK');
      expect(breaker?.sub_reason).toBe('deadlock_detected');
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Check 3: epoch fencing, PID-reuse-safe reclaim, clean reset, dirty quarantine', async () => {
    const root = makeTempRoot();
    const store = new ScopeStore({
      dbPath: join(root, 'scope.db'),
      stateDir: join(root, 'state'),
      runsRoot: join(root, 'runs'),
    });
    try {
      const past = new Date(Date.now() - 60_000);
      store.upsertScope({ scope_id: 'fenced', status: '=ACT' });
      const first = store.acquireLease('fenced', {
        pgid: 12_345,
        proc_start_time: 111,
        run_id: 'run-fenced',
        worktree_path: join(root, 'wt-fenced'),
        ttl_ms: 1_000,
        now: past,
      });
      const second = store.acquireLease('fenced', {
        pgid: 12_345,
        proc_start_time: 111,
        run_id: 'run-fenced',
        worktree_path: join(root, 'wt-fenced'),
        ttl_ms: 1_000,
        now: past,
        force: true,
      });
      expect(second.leaseEpoch).toBe(first.leaseEpoch + 1);

      const staleTransition = store.transitionScope(
        'fenced',
        first.leaseEpoch,
        { phase: 'zombie' },
      );
      expect(staleTransition.ok).toBe(false);
      if (!staleTransition.ok && staleTransition.reason === 'stale_epoch') {
        expect(staleTransition.currentEpoch).toBe(second.leaseEpoch);
      }

      const staleEnqueue = enqueueMerge(store, {
        scopeId: 'fenced',
        leaseEpoch: first.leaseEpoch,
        commitSha: 'deadbeef',
      });
      expect(staleEnqueue.ok).toBe(false);
      if (!staleEnqueue.ok && staleEnqueue.reason === 'stale_epoch') {
        expect(staleEnqueue.currentEpoch).toBe(second.leaseEpoch);
      }
      // Remove the fenced lease so this sub-check only observes `clean-lease`.
      expect(store.releaseLease('fenced', second.leaseEpoch).ok).toBe(true);

      // Clean expired lease: process is gone, worktree is clean -> =TODO.
      const removed: string[] = [];
      store.upsertScope({ scope_id: 'clean-lease', status: '=ACT' });
      const cleanLease = store.acquireLease('clean-lease', {
        pgid: 7_777,
        proc_start_time: 42,
        run_id: 'run-clean',
        worktree_path: join(root, 'wt-clean'),
        ttl_ms: 1_000,
        now: past,
      });
      const killed: Array<{ pgid: number; signal?: string }> = [];
      const cleanResults = await store.reclaimStaleLeases({
        now: Date.now(),
        processChecker: () => false,
        processKiller: (pgid, signal) => killed.push({ pgid, signal }),
        gitStatus: () => ({ dirty: false, diff: '', untracked: [] }),
        removeWorktree: (worktreePath) => {
          removed.push(worktreePath);
        },
        includeOrphanedActiveScopes: false,
      });
      expect(cleanResults).toHaveLength(1);
      expect(cleanResults[0]?.reclaimed).toBe('todo');
      expect(cleanResults[0]?.signaled).toBe(false);
      expect(killed).toEqual([]);
      expect(removed).toEqual([join(root, 'wt-clean')]);
      expect(store.getLease('clean-lease')).toBeNull();
      expect(store.getScope('clean-lease')?.status).toBe('=TODO');
      expect(store.getScope('clean-lease')?.sub_reason).toBe('ready');
      expect(store.getScope('clean-lease')?.active_epoch).toBeGreaterThan(
        cleanLease.leaseEpoch,
      );
      const zombie = store.transitionScope(
        'clean-lease',
        cleanLease.leaseEpoch,
        { phase: 'zombie' },
      );
      expect(zombie.ok).toBe(false);

      // Live (pgid, starttime) match signals exactly once with positive pgid.
      store.upsertScope({ scope_id: 'live-lease', status: '=ACT' });
      const liveLease = store.acquireLease('live-lease', {
        pgid: 8_888,
        proc_start_time: 99,
        run_id: 'run-live',
        worktree_path: join(root, 'wt-live'),
        ttl_ms: 1_000,
        now: past,
      });
      let probes = 0;
      const liveKilled: Array<{ pgid: number; signal?: string }> = [];
      const liveResults = await store.reclaimStaleLeases({
        now: Date.now(),
        processChecker: (pgid, startTime) => {
          probes += 1;
          return pgid === 8_888 && startTime === 99;
        },
        processKiller: (pgid, signal) => liveKilled.push({ pgid, signal }),
        gitStatus: () => ({ dirty: false, diff: '', untracked: [] }),
        removeWorktree: () => {},
        includeOrphanedActiveScopes: false,
      });
      expect(probes).toBe(1);
      expect(liveResults[0]?.signaled).toBe(true);
      expect(liveKilled).toEqual([{ pgid: 8_888, signal: 'SIGKILL' }]);
      expect(store.getScope('live-lease')?.active_epoch).toBe(
        liveLease.leaseEpoch + 1,
      );

      // Dirty expired lease: keep worktree, quarantine diff, park =BLK.
      store.upsertScope({ scope_id: 'dirty-lease', status: '=ACT' });
      store.acquireLease('dirty-lease', {
        pgid: 9_999,
        proc_start_time: 7,
        run_id: 'run-dirty',
        worktree_path: join(root, 'wt-dirty'),
        ttl_ms: 1_000,
        now: past,
      });
      const dirtyResults = await store.reclaimStaleLeases({
        now: Date.now(),
        processChecker: () => false,
        gitStatus: () => ({
          dirty: true,
          diff: 'diff --git a/src/app.ts b/src/app.ts\n+uncommitted change\n',
          untracked: ['scratch.txt'],
        }),
        removeWorktree: () => {
          throw new Error('dirty worktree must be kept for inspection');
        },
        includeOrphanedActiveScopes: false,
      });
      expect(dirtyResults[0]?.reclaimed).toBe('blocked');
      const quarantinePath = dirtyResults[0]?.quarantinePath;
      expect(quarantinePath).toBe(
        join(root, 'runs', 'run-dirty', 'quarantine-dirty-lease.patch'),
      );
      expect(existsSync(quarantinePath!)).toBe(true);
      const patch = readFileSync(quarantinePath!, 'utf8');
      expect(patch).toContain('+uncommitted change');
      expect(patch).toContain('scratch.txt');
      const dirtyScope = store.getScope('dirty-lease');
      expect(dirtyScope?.status).toBe('=BLK');
      expect(dirtyScope?.sub_reason).toBe('stale_lease');
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Check 4: stale_base, merge-tree dry-run, rebase/re-gate, priority queue, crash recovery', async () => {
    const root = makeTempRoot();
    const repo = join(root, 'repo');
    const integrationWorktree = join(root, 'integration-wt');
    const store = new ScopeStore({
      dbPath: join(root, 'scope.db'),
      stateDir: join(root, 'state'),
    });
    try {
      initRepo(repo);
      writeFileSync(join(repo, 'base.txt'), 'base\n');
      writeFileSync(join(repo, 'shared.txt'), 'base\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c0']);
      const c0 = revParse(repo, 'HEAD');

      runGit(repo, ['checkout', '-q', '-b', 'lane-clean', c0]);
      writeFileSync(join(repo, 'clean.txt'), 'clean\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c1']);
      const c1 = revParse(repo, 'HEAD');

      runGit(repo, ['checkout', '-q', 'main']);
      runGit(repo, ['checkout', '-q', '-b', 'lane-conflict', c0]);
      writeFileSync(join(repo, 'shared.txt'), 'lane\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c2']);
      const c2 = revParse(repo, 'HEAD');

      runGit(repo, ['checkout', '-q', 'main']);
      writeFileSync(join(repo, 'shared.txt'), 'integration\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c3']);
      const c3 = revParse(repo, 'HEAD');
      runGit(repo, ['branch', 'integration/run', c3]);

      // Semantic read-set: contract-change Lane A marks active Lane B stale.
      store.upsertScope({
        scope_id: 'lane-a-contract',
        status: '=ACT',
        contract_change: true,
        paths_rw: ['shared.txt'],
      });
      store.upsertScope({
        scope_id: 'lane-b-reader',
        status: '=ACT',
        paths_ro: ['shared.txt'],
      });
      const staleBase = propagateContractChange(
        store,
        'lane-a-contract',
        ['shared.txt'],
        repo,
      );
      expect(staleBase).toEqual(['lane-b-reader']);
      expect(store.getScope('lane-b-reader')?.sub_reason).toBe('stale_base');
      expect(store.getScope('lane-b-reader')?.status).toBe('=ACT');

      // Dry-run: clean vs conflicting commits, zero disk mutations.
      const headBefore = revParse(repo, 'HEAD');
      const statusBefore = runGit(repo, ['status', '--porcelain']);
      const cleanDryRun = await dryRunMergeTree(
        repo,
        'integration/run',
        c1,
      );
      expect(cleanDryRun.clean).toBe(true);
      const conflictDryRun = await dryRunMergeTree(
        repo,
        'integration/run',
        c2,
      );
      expect(conflictDryRun.clean).toBe(false);
      if (!conflictDryRun.clean) {
        expect(conflictDryRun.conflictedFiles).toContain('shared.txt');
        expect(conflictDryRun.rawOutput).toContain('CONFLICT');
      }
      expect(revParse(repo, 'HEAD')).toBe(headBefore);
      expect(runGit(repo, ['status', '--porcelain'])).toBe(statusBefore);
      expect(existsSync(integrationWorktree)).toBe(false);

      // stale_base forces rebase onto integration head + re-gate before =DONE.
      store.upsertScope({
        scope_id: 'merge-clean',
        status: '=ACT',
        phase: 'executed',
        sub_reason: 'stale_base',
        paths_rw: ['clean.txt'],
      });
      const mergeLease = store.acquireLease('merge-clean', {
        pgid: 4_242,
        proc_start_time: 5,
        run_id: 'run-merge',
        worktree_path: join(root, 'lane-worktree'),
        ttl_ms: 60_000,
      });
      const enqueued = enqueueMerge(store, {
        scopeId: 'merge-clean',
        leaseEpoch: mergeLease.leaseEpoch,
        commitSha: c1,
        baseSha: c0,
      });
      expect(enqueued.ok).toBe(true);

      const gateRuns: string[] = [];
      const merged = await processNextMerge({
        store,
        repoRoot: repo,
        integrationBranch: 'integration/run',
        integrationWorktree,
        maxRebaseAttempts: 3,
        runIntegrationGate: (worktreePath) => {
          gateRuns.push(worktreePath);
          return passedGate();
        },
      });
      expect(merged.outcome).toBe('merged');
      if (merged.outcome === 'merged') {
        expect(merged.newIntegrationSha).not.toBe(c1);
        expect(merged.newIntegrationSha).toBe(
          revParse(repo, 'integration/run'),
        );
      }
      expect(gateRuns).toEqual([integrationWorktree]);
      expect(revParse(repo, 'integration/run^')).toBe(c3);
      expect(runGit(repo, ['show', 'integration/run:clean.txt'])).toBe(
        'clean\n',
      );
      const doneScope = store.getScope('merge-clean');
      expect(doneScope?.status).toBe('=DONE');
      expect(doneScope?.phase).toBe('merged');
      expect(doneScope?.sub_reason).toBe('');
      expect(store.getLease('merge-clean')).toBeNull();

      // Priority queue: unblocks_count DESC, FIFO tie-break.
      const priorityEpochs = new Map<string, number>();
      for (const scopeId of ['p0', 'p1', 'p2', 'p3']) {
        store.upsertScope({
          scope_id: scopeId,
          status: '=ACT',
          paths_rw: [`src/${scopeId}.ts`],
        });
        const lease = store.acquireLease(scopeId, {
          run_id: `run-${scopeId}`,
          ttl_ms: 60_000,
        });
        priorityEpochs.set(scopeId, lease.leaseEpoch);
      }
      store.upsertScope({
        scope_id: 'w1',
        status: '=WAIT',
        depends_on: ['p1'],
      });
      store.upsertScope({
        scope_id: 'w2',
        status: '=WAIT',
        blocked_by: ['p1'],
      });
      store.upsertScope({
        scope_id: 'w3',
        status: '=WAIT',
        depends_on: ['p2'],
      });
      store.upsertScope({
        scope_id: 'w4',
        status: '=WAIT',
        depends_on: ['p3'],
      });

      for (const scopeId of ['p0', 'p1', 'p2', 'p3']) {
        const result = enqueueMerge(store, {
          scopeId,
          leaseEpoch: priorityEpochs.get(scopeId)!,
          commitSha: c1,
          baseSha: c0,
          now: new Date(2027, 0, 1, 0, 0, Number(scopeId.slice(1))),
        });
        expect(result.ok).toBe(true);
        if (result.ok) {
          const expected =
            scopeId === 'p1' ? 2 : scopeId === 'p2' || scopeId === 'p3' ? 1 : 0;
          expect(result.unblocksCount).toBe(expected);
        }
      }

      const order: string[] = [];
      for (let index = 0; index < 4; index += 1) {
        const next = dequeueNextMerge(store);
        expect(next).not.toBeNull();
        order.push(next!.scope_id);
        store.db.run('UPDATE merge_queue SET status = ? WHERE queue_id = ?', [
          'aborted',
          next!.queue_id,
        ]);
      }
      expect(order).toEqual(['p1', 'p2', 'p3', 'p0']);

      // Crash recovery: leftover rebase state aborts and interrupted rows requeue.
      runGit(integrationWorktree, ['checkout', '--detach', '--force', c2]);
      runGitExpectFailure(integrationWorktree, ['rebase', c3]);
      const gitDirRaw = runGit(
        integrationWorktree,
        ['rev-parse', '--git-dir'],
      ).trim();
      const gitDir = gitDirRaw.startsWith('/')
        ? gitDirRaw
        : join(integrationWorktree, gitDirRaw);
      expect(
        existsSync(join(gitDir, 'rebase-merge')) ||
          existsSync(join(gitDir, 'rebase-apply')),
      ).toBe(true);

      store.db.run(
        `INSERT INTO merge_queue (
           scope_id, lease_epoch, commit_sha, base_sha, unblocks_count, status,
           enqueued_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['recover-a', 1, c1, c0, 0, 'rebasing', new Date().toISOString()],
      );
      store.db.run(
        `INSERT INTO merge_queue (
           scope_id, lease_epoch, commit_sha, base_sha, unblocks_count, status,
           enqueued_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['recover-b', 1, c1, c0, 0, 'gating', new Date().toISOString()],
      );
      const recovery = await recoverIntegrationWorktree(
        repo,
        integrationWorktree,
        store,
      );
      expect(recovery.aborted).toBe(true);
      expect(recovery.resetCount).toBe(2);
      expect(
        existsSync(join(gitDir, 'rebase-merge')) ||
          existsSync(join(gitDir, 'rebase-apply')),
      ).toBe(false);
      const resetRows = store.db
        .query(
          `SELECT status FROM merge_queue
            WHERE scope_id IN ('recover-a', 'recover-b')
            ORDER BY scope_id ASC`,
        )
        .all() as Array<{ status: string }>;
      expect(resetRows.map((row) => row.status)).toEqual(['queued', 'queued']);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('Check 5: gate semaphore serializes callers and lane resources are isolated', async () => {
    const root = makeTempRoot();
    try {
      const semaphore = new GateSemaphore(1);
      let active = 0;
      let maxActive = 0;
      const task = async (): Promise<void> => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
      };
      await Promise.all([semaphore.run(task), semaphore.run(task)]);
      expect(maxActive).toBe(1);
      expect(semaphore.activeCount).toBe(0);
      expect(semaphore.pendingCount).toBe(0);

      const lane0 = allocateLaneResources(
        0,
        'scope-a',
        'run-1',
        join(root, 'lane-tmp'),
      );
      const lane1 = allocateLaneResources(
        1,
        'scope-b',
        'run-1',
        join(root, 'lane-tmp'),
      );
      expect(lane0.lanePort).toBe(41_000);
      expect(lane1.lanePort).toBe(41_001);
      expect(lane0.env.SORCHE_LANE_PORT).toBe('41000');
      expect(lane1.env.SORCHE_LANE_PORT).toBe('41001');
      expect(lane0.tmpdir).toBe(
        join(root, 'lane-tmp', 'scope-a--run-1'),
      );
      expect(lane1.tmpdir).toBe(
        join(root, 'lane-tmp', 'scope-b--run-1'),
      );
      expect(lane0.tmpdir).not.toBe(lane1.tmpdir);
      expect(lane0.env.TMPDIR).toBe(lane0.tmpdir);
      expect(lane1.env.TMPDIR).toBe(lane1.tmpdir);
      expect(existsSync(lane0.tmpdir)).toBe(true);
      expect(existsSync(lane1.tmpdir)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('Check 6: surgical PROGRESS board projection and board_seq gap resync', () => {
    const root = makeTempRoot();
    const progressPath = join(root, 'PROGRESS.md');
    const original = [
      '# PROGRESS: test',
      '',
      '## Ringkasan',
      '',
      '- Bagian aktif: demo =ACT',
      '',
      '## Resume Pointer',
      '',
      BOARD_START,
      '| Scope | Status | Phase / Reason | Lane | Last Gate |',
      '| --- | --- | --- | --- | --- |',
      BOARD_END,
      '',
      'tail text must stay byte-identical',
      '',
    ].join('\n');
    writeFileSync(progressPath, original);

    const events: BoardEvent[] = [];
    const store = new ScopeStore({
      dbPath: join(root, 'scope.db'),
      stateDir: join(root, 'state'),
      progressPath,
      onBoardEvent: (event) => events.push(event),
    });
    try {
      store.upsertScope({
        scope_id: 'surgical',
        paths_rw: ['src/surgical.ts'],
      });

      const changed: number[] = [];
      for (let index = 0; index < 50; index += 1) {
        const scope = store.getScope('surgical');
        expect(scope).not.toBeNull();
        const status: ScopeStatus = index % 2 === 0 ? '=ACT' : '=TODO';
        const result = store.transitionScope(
          'surgical',
          scope!.active_epoch,
          {
            status,
            phase: `step-${index}`,
            sub_reason: index % 5 === 0 ? 'checkpoint' : '',
          },
        );
        expect(result.ok).toBe(true);
        if (result.ok) changed.push(result.seq);
      }

      const finalText = readFileSync(progressPath, 'utf8');
      expect(outsideBoard(finalText)).toBe(outsideBoard(original));
      expect(finalText).toContain('| surgical | =TODO | step-49 |');

      const checkpoint = changed[10]!;
      const page = store.getBoardEventsSince(checkpoint);
      expect(page.events.map((event) => event.seq)).toEqual(
        changed.slice(11),
      );
      for (let index = 1; index < page.events.length; index += 1) {
        expect(page.events[index]!.seq).toBeGreaterThan(
          page.events[index - 1]!.seq,
        );
      }
      expect(page.latestSeq).toBe(changed[changed.length - 1]!);
      expect(events.map((event) => event.seq)).toEqual(
        Array.from({ length: events.length }, (_, index) => index + 1),
      );

      const gapPage = store.getBoardEventsSince(0, { maxEvents: 5 });
      expect(gapPage.events).toEqual([]);
      expect(gapPage.snapshot?.scopes.map((scope) => scope.scope_id)).toEqual([
        'surgical',
      ]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Stage 4C Lane 1 regression fixes', () => {
  test('scope-store: positive PGID, fail-closed checker, live lease guard', async () => {
    const root = makeTempRoot();
    const store = new ScopeStore({
      dbPath: join(root, 'scope.db'),
      stateDir: join(root, 'state'),
      runsRoot: join(root, 'runs'),
    });
    try {
      expect(defaultProcessChecker(process.pid, 0)).toBe(false);
      expect(defaultProcessChecker(1, 123)).toBe(false);

      store.upsertScope({ scope_id: 'lease-guard', status: '=ACT' });
      const wallNow = Date.now();
      const t0 = new Date(wallNow);
      const first = store.acquireLease('lease-guard', {
        ttl_ms: 60_000,
        now: t0,
      });
      expect(() =>
        store.acquireLease('lease-guard', {
          ttl_ms: 60_000,
          now: new Date(t0.getTime() + 30_000),
        }),
      ).toThrow(LeaseAlreadyHeldError);
      const expired = store.acquireLease('lease-guard', {
        ttl_ms: 60_000,
        now: new Date(t0.getTime() + 61_000),
      });
      expect(expired.leaseEpoch).toBe(first.leaseEpoch + 1);
      const forced = store.acquireLease('lease-guard', {
        ttl_ms: 60_000,
        now: new Date(t0.getTime() + 62_000),
        force: true,
      });
      expect(forced.leaseEpoch).toBe(expired.leaseEpoch + 1);

      store.upsertScope({ scope_id: 'pgid-check', status: '=ACT' });
      store.acquireLease('pgid-check', {
        pgid: 4_321,
        proc_start_time: 55,
        run_id: 'run-pgid',
        ttl_ms: 1_000,
        now: new Date(wallNow - 60_000),
      });
      const killed: Array<{ pgid: number; signal?: string }> = [];
      const results = await store.reclaimStaleLeases({
        now: wallNow,
        processChecker: () => true,
        processKiller: (pgid, signal) => killed.push({ pgid, signal }),
        gitStatus: () => ({ dirty: false, diff: '', untracked: [] }),
        removeWorktree: () => {},
        includeOrphanedActiveScopes: false,
      });
      expect(results[0]?.signaled).toBe(true);
      expect(killed).toEqual([{ pgid: 4_321, signal: 'SIGKILL' }]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('scope-scheduler: active exclusive drain, same-tick contract, symlink escape', () => {
    const root = makeTempRoot();
    const outside = makeTempRoot();
    const store = new ScopeStore({ dbPath: join(root, 'scope.db') });
    try {
      store.upsertScope({
        scope_id: 'active-exclusive',
        status: '=ACT',
        exclusive_lock: true,
        paths_rw: ['src/exclusive'],
      });
      store.upsertScope({
        scope_id: 'waiting-normal',
        status: '=TODO',
        paths_rw: ['src/normal'],
      });
      const drain = selectNextRunnableScopes(
        store.listScopes(),
        { max_parallel_lanes: 2 },
        root,
      );
      expect(drain.mode).toBe('drain');
      expect(drain.admitted).toEqual([]);
      expect(drain.exclusiveScopeId).toBe('active-exclusive');

      const contractStore = new ScopeStore({
        dbPath: join(root, 'contract.db'),
      });
      try {
        contractStore.upsertScope({
          scope_id: 'a1-contract',
          status: '=TODO',
          contract_change: true,
          paths_rw: ['src/shared1.ts'],
        });
        contractStore.upsertScope({
          scope_id: 'a2-reader',
          status: '=TODO',
          paths_ro: ['src/shared2.ts'],
        });
        contractStore.upsertScope({
          scope_id: 'b1-reader',
          status: '=TODO',
          paths_ro: ['src/shared1.ts'],
        });
        contractStore.upsertScope({
          scope_id: 'b2-contract',
          status: '=TODO',
          contract_change: true,
          paths_rw: ['src/shared2.ts'],
        });
        const selection = selectNextRunnableScopes(
          contractStore.listScopes(),
          { max_parallel_lanes: 4 },
          root,
        );
        expect(selection.admitted).toEqual(['a1-contract', 'a2-reader']);
        expect(selection.admitted).not.toContain('b1-reader');
        expect(selection.admitted).not.toContain('b2-contract');
        expect(
          selection.blocked.filter((entry) => entry.reason === 'stale_base'),
        ).toEqual(
          expect.arrayContaining([
            { scopeId: 'b1-reader', reason: 'stale_base' },
            { scopeId: 'b2-contract', reason: 'stale_base' },
          ]),
        );

        contractStore.upsertScope({
          scope_id: 'active-blocker',
          status: '=ACT',
          paths_rw: ['src/active-blocker.ts'],
        });
        contractStore.upsertScope({
          scope_id: 'blocker-target',
          status: '=TODO',
          paths_rw: ['src/blocker-target.ts'],
        });
        const blockedActive = addDynamicBlocker(
          contractStore,
          'active-blocker',
          'blocker-target',
        );
        expect(blockedActive.ok).toBe(true);
        expect(contractStore.getScope('active-blocker')?.status).toBe('=ACT');
      } finally {
        contractStore.close();
      }

      mkdirSync(join(outside, 'secret'), { recursive: true });
      writeFileSync(join(outside, 'secret', 'file.ts'), 'export const x = 1;\n');
      symlinkSync(join(outside, 'secret'), join(root, 'escape-link'), 'dir');
      expect(() =>
        areRwPathsDisjoint(['escape-link/file.ts'], ['src/a.ts'], root),
      ).toThrow(/escapes repository root/i);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('merge-queue: stale epoch mid-gate aborts before fast-forward', async () => {
    const root = makeTempRoot();
    const repo = join(root, 'repo');
    const integrationWorktree = join(root, 'integration-wt');
    const store = new ScopeStore({ dbPath: join(root, 'scope.db') });
    try {
      initRepo(repo);
      writeFileSync(join(repo, 'base.txt'), 'base\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c0']);
      const c0 = revParse(repo, 'HEAD');
      runGit(repo, ['checkout', '-q', '-b', 'lane-stale', c0]);
      writeFileSync(join(repo, 'stale.txt'), 'stale\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c1']);
      const c1 = revParse(repo, 'HEAD');
      runGit(repo, ['checkout', '-q', 'main']);
      runGit(repo, ['branch', 'integration/run', c0]);

      store.upsertScope({
        scope_id: 'lane-stale',
        status: '=ACT',
        paths_rw: ['stale.txt'],
      });
      const lease = store.acquireLease('lane-stale', {
        run_id: 'run-stale',
        ttl_ms: 60_000,
      });
      expect(
        enqueueMerge(store, {
          scopeId: 'lane-stale',
          leaseEpoch: lease.leaseEpoch,
          commitSha: c1,
          baseSha: c0,
        }).ok,
      ).toBe(true);

      const outcome = await processNextMerge({
        store,
        repoRoot: repo,
        integrationBranch: 'integration/run',
        integrationWorktree,
        maxRebaseAttempts: 2,
        runIntegrationGate: () => {
          store.acquireLease('lane-stale', { force: true, ttl_ms: 60_000 });
          return passedGate();
        },
      });
      expect(outcome).toMatchObject({
        outcome: 'aborted',
        reason: 'stale_epoch',
      });
      expect(revParse(repo, 'refs/heads/integration/run')).toBe(c0);
      expect(
        runGit(integrationWorktree, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
      ).toBe('integration/run');
      expect(runGit(integrationWorktree, ['status', '--porcelain'])).toBe('');
      const queueRow = store.db
        .query('SELECT status FROM merge_queue WHERE scope_id = ?')
        .get('lane-stale') as { status: string };
      expect(queueRow.status).toBe('aborted');
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('merge-queue: throwing gate restores integration and increments rebase_attempts', async () => {
    const root = makeTempRoot();
    const repo = join(root, 'repo');
    const integrationWorktree = join(root, 'integration-wt');
    const store = new ScopeStore({ dbPath: join(root, 'scope.db') });
    try {
      initRepo(repo);
      writeFileSync(join(repo, 'base.txt'), 'base\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c0']);
      const c0 = revParse(repo, 'HEAD');
      runGit(repo, ['checkout', '-q', '-b', 'lane-throw', c0]);
      writeFileSync(join(repo, 'throw.txt'), 'throw\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c1']);
      const c1 = revParse(repo, 'HEAD');
      runGit(repo, ['checkout', '-q', 'main']);
      runGit(repo, ['branch', 'integration/run', c0]);

      store.upsertScope({
        scope_id: 'lane-throw',
        status: '=ACT',
        paths_rw: ['throw.txt'],
      });
      const lease = store.acquireLease('lane-throw', {
        run_id: 'run-throw',
        ttl_ms: 60_000,
      });
      expect(
        enqueueMerge(store, {
          scopeId: 'lane-throw',
          leaseEpoch: lease.leaseEpoch,
          commitSha: c1,
          baseSha: c0,
        }).ok,
      ).toBe(true);

      const outcome = await processNextMerge({
        store,
        repoRoot: repo,
        integrationBranch: 'integration/run',
        integrationWorktree,
        maxRebaseAttempts: 2,
        runIntegrationGate: () => {
          throw new Error('gate exploded');
        },
      });
      expect(outcome.outcome).toBe('retry_recovery');
      expect(store.getScope('lane-throw')?.rebase_attempts).toBe(1);
      expect(revParse(repo, 'refs/heads/integration/run')).toBe(c0);
      expect(
        runGit(integrationWorktree, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
      ).toBe('integration/run');
      expect(runGit(integrationWorktree, ['status', '--porcelain'])).toBe('');
      const queueRow = store.db
        .query('SELECT status FROM merge_queue WHERE scope_id = ?')
        .get('lane-throw') as { status: string };
      expect(queueRow.status).toBe('queued');
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('merge-queue: repeated dry-run conflict increments attempts and parks =BLK', async () => {
    const root = makeTempRoot();
    const repo = join(root, 'repo');
    const integrationWorktree = join(root, 'integration-wt');
    const store = new ScopeStore({ dbPath: join(root, 'scope.db') });
    try {
      initRepo(repo);
      writeFileSync(join(repo, 'shared.txt'), 'base\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c0']);
      const c0 = revParse(repo, 'HEAD');
      runGit(repo, ['checkout', '-q', '-b', 'lane-conflict', c0]);
      writeFileSync(join(repo, 'shared.txt'), 'lane\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c2']);
      const c2 = revParse(repo, 'HEAD');
      runGit(repo, ['checkout', '-q', 'main']);
      writeFileSync(join(repo, 'shared.txt'), 'integration\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c3']);
      const c3 = revParse(repo, 'HEAD');
      runGit(repo, ['branch', 'integration/run', c3]);

      store.upsertScope({
        scope_id: 'lane-conflict',
        status: '=ACT',
        paths_rw: ['shared.txt'],
      });
      const lease = store.acquireLease('lane-conflict', {
        run_id: 'run-conflict',
        ttl_ms: 60_000,
      });
      expect(
        enqueueMerge(store, {
          scopeId: 'lane-conflict',
          leaseEpoch: lease.leaseEpoch,
          commitSha: c2,
          baseSha: c0,
        }).ok,
      ).toBe(true);

      const first = await processNextMerge({
        store,
        repoRoot: repo,
        integrationBranch: 'integration/run',
        integrationWorktree,
        maxRebaseAttempts: 2,
      });
      expect(first.outcome).toBe('retry_recovery');
      expect(store.getScope('lane-conflict')?.rebase_attempts).toBe(1);
      expect(store.getScope('lane-conflict')?.status).toBe('=ACT');

      const second = await processNextMerge({
        store,
        repoRoot: repo,
        integrationBranch: 'integration/run',
        integrationWorktree,
        maxRebaseAttempts: 2,
      });
      expect(second.outcome).toBe('conflict');
      const parked = store.getScope('lane-conflict');
      expect(parked?.rebase_attempts).toBe(2);
      expect(parked?.status).toBe('=BLK');
      expect(parked?.sub_reason).toBe('merge_conflict');
      const queueRow = store.db
        .query('SELECT status FROM merge_queue WHERE scope_id = ?')
        .get('lane-conflict') as { status: string };
      expect(queueRow.status).toBe('conflict');
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('merge-queue: fatal dry-run error aborts instead of retrying', async () => {
    const root = makeTempRoot();
    const repo = join(root, 'repo');
    const integrationWorktree = join(root, 'integration-wt');
    const store = new ScopeStore({ dbPath: join(root, 'scope.db') });
    try {
      initRepo(repo);
      writeFileSync(join(repo, 'base.txt'), 'base\n');
      runGit(repo, ['add', '-A']);
      runGit(repo, ['commit', '-qm', 'c0']);
      const c0 = revParse(repo, 'HEAD');
      runGit(repo, ['branch', 'integration/run', c0]);

      const badSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
      const fatalDryRun = await dryRunMergeTree(
        repo,
        'integration/run',
        badSha,
      );
      expect(fatalDryRun.clean).toBe(false);
      if (!fatalDryRun.clean) {
        expect(fatalDryRun.fatal).toBe(true);
        expect(fatalDryRun.conflictedFiles).toEqual([]);
      }

      store.upsertScope({
        scope_id: 'lane-fatal',
        status: '=ACT',
        paths_rw: ['fatal.txt'],
      });
      const lease = store.acquireLease('lane-fatal', {
        run_id: 'run-fatal',
        ttl_ms: 60_000,
      });
      expect(
        enqueueMerge(store, {
          scopeId: 'lane-fatal',
          leaseEpoch: lease.leaseEpoch,
          commitSha: badSha,
          baseSha: c0,
        }).ok,
      ).toBe(true);

      const outcome = await processNextMerge({
        store,
        repoRoot: repo,
        integrationBranch: 'integration/run',
        integrationWorktree,
        maxRebaseAttempts: 2,
      });
      expect(outcome.outcome).toBe('aborted');
      expect(store.getScope('lane-fatal')?.rebase_attempts).toBe(0);
      const queueRow = store.db
        .query('SELECT status FROM merge_queue WHERE scope_id = ?')
        .get('lane-fatal') as { status: string };
      expect(queueRow.status).toBe('aborted');
      expect(dequeueNextMerge(store)).toBeNull();
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
