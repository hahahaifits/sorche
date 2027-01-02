/**
 * Scope store (Stage 4C Lane 1, v1.8).
 *
 * Single-writer SQLite (`bun:sqlite`, WAL + busy_timeout + NORMAL sync) that
 * owns the canonical scope board, leases, merge queue, and board event log.
 * Every mutation runs inside `BEGIN IMMEDIATE`; board projections are fenced
 * and live workers are fenced by a monotonically increasing `active_epoch`.
 */

import { Database } from 'bun:sqlite';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  projectBoardToProgress,
  type BoardProjectionRow,
} from '../governance/progress-sync';
import { resolveContainedPath } from '../shared/safe-path';

export type ScopeStatus = '=TODO' | '=WAIT' | '=ACT' | '=DONE' | '=BLK';

export interface ScopeRecord {
  scope_id: string;
  cluster: string;
  status: ScopeStatus;
  phase: string;
  sub_reason: string;
  paths_rw: string[];
  paths_ro: string[];
  depends_on: string[];
  blocked_by: string[];
  exclusive_lock: boolean;
  contract_change: boolean;
  active_epoch: number;
  rebase_attempts: number;
  updated_at: string;
}

export interface ScopeUpsertInput {
  scope_id: string;
  cluster?: string;
  status?: ScopeStatus;
  phase?: string;
  sub_reason?: string;
  paths_rw?: string[];
  paths_ro?: string[];
  depends_on?: string[];
  blocked_by?: string[];
  exclusive_lock?: boolean;
  contract_change?: boolean;
  rebase_attempts?: number;
}

export interface ScopeTransitionPatch
  extends Omit<ScopeUpsertInput, 'scope_id'> {
  /** Extra metadata recorded on the emitted board event (never persisted). */
  metadata?: Record<string, unknown>;
}

export interface LeaseInput {
  worker_id?: string;
  node_id?: string;
  run_id?: string;
  worktree_path?: string;
  pgid?: number;
  proc_start_time?: number;
  ttl_ms?: number;
  /** Injectable clock for deterministic tests. */
  now?: Date;
  /** Override an unexpired lease (fencing breaks the previous epoch). */
  force?: boolean;
}

export class LeaseAlreadyHeldError extends Error {
  readonly scopeId: string;
  readonly expiresAt: string;

  constructor(scopeId: string, expiresAt: string) {
    super(`Active lease already held for scope: ${scopeId} (expires ${expiresAt})`);
    this.name = 'LeaseAlreadyHeldError';
    this.scopeId = scopeId;
    this.expiresAt = expiresAt;
  }
}

export interface ScopeLease {
  scope_id: string;
  lease_epoch: number;
  worker_id: string;
  node_id: string;
  run_id: string;
  worktree_path: string;
  pgid: number;
  proc_start_time: number;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
}

export interface BoardEvent {
  seq: number;
  scope_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface BoardEventsPage {
  events: BoardEvent[];
  latestSeq: number;
  snapshot?: { scopes: ScopeRecord[] };
}

export type TransitionScopeResult =
  | { ok: true; scope: ScopeRecord; seq: number }
  | { ok: false; reason: 'stale_epoch'; currentEpoch: number }
  | { ok: false; reason: 'not_found' };

export type DeleteScopeResult =
  | { ok: true; scope: ScopeRecord; seq: number }
  | { ok: false; reason: 'active_scope' | 'not_found' };

export type HeartbeatLeaseResult =
  | { ok: true; expiresAt: string }
  | { ok: false; reason: 'stale_epoch'; currentEpoch: number }
  | { ok: false; reason: 'not_found' };

export type ReleaseLeaseResult =
  | { ok: true; seq: number }
  | { ok: false; reason: 'stale_epoch'; currentEpoch: number }
  | { ok: false; reason: 'not_found' };

export interface WorktreeGitStatus {
  dirty: boolean;
  diff: string;
  untracked: string[];
}

export interface ReclaimStaleLeasesOptions {
  /** Epoch milliseconds used for expiry checks (defaults to `Date.now()`). */
  now?: number;
  /**
   * Returns true when `(pgid, procStartTime)` still identify the same live
   * process. Injectable so tests never signal real host processes.
   */
  processChecker?: (pgid: number, procStartTime: number) => boolean;
  /** Signals the process group; defaults to `process.kill(-pgid, signal)`. */
  processKiller?: (pgid: number, signal?: string) => void;
  /** Defaults to the store constructor option. */
  autoReclaimCleanLease?: boolean;
  /** Root that receives `<run_id>/quarantine-<scope_id>.patch` dumps. */
  runsRoot?: string;
  /** Injectable worktree remover (defaults to `git worktree remove --force`). */
  removeWorktree?: (worktreePath: string) => Promise<void> | void;
  /** Injectable `git status` inspector for deterministic tests. */
  gitStatus?: (
    worktreePath: string,
  ) => Promise<WorktreeGitStatus> | WorktreeGitStatus;
  /** Also reclaim orphaned `=ACT` scopes that have no lease row (default true). */
  includeOrphanedActiveScopes?: boolean;
}

export interface ReclaimResult {
  scopeId: string;
  leaseEpoch: number;
  currentEpoch: number;
  signaled: boolean;
  dirty: boolean;
  reclaimed: 'todo' | 'blocked';
  quarantinePath?: string;
}

export interface ScopeStoreOptions {
  dbPath?: string;
  stateDir?: string;
  repoRoot?: string;
  progressPath?: string;
  runsRoot?: string;
  autoReclaimCleanLease?: boolean;
  onBoardEvent?: (event: BoardEvent) => void;
}

interface ScopeDbRow {
  scope_id: string;
  cluster: string;
  status: string;
  phase: string;
  sub_reason: string;
  paths_rw_json: string;
  paths_ro_json: string;
  depends_on_json: string;
  blocked_by_json: string;
  exclusive_lock: number;
  contract_change: number;
  active_epoch: number;
  rebase_attempts: number;
  updated_at: string;
}

interface LeaseDbRow {
  scope_id: string;
  lease_epoch: number;
  worker_id: string;
  node_id: string;
  run_id: string;
  worktree_path: string;
  pgid: number;
  proc_start_time: number;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
}

interface BoardEventDbRow {
  seq: number;
  scope_id: string;
  event_type: string;
  payload_json: string;
  created_at: string;
}

const SCOPES_DDL = `
CREATE TABLE IF NOT EXISTS scopes (
  scope_id TEXT PRIMARY KEY,
  cluster TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '=TODO'
    CHECK (status IN ('=TODO', '=WAIT', '=ACT', '=DONE', '=BLK')),
  phase TEXT NOT NULL DEFAULT '',
  sub_reason TEXT NOT NULL DEFAULT '',
  paths_rw_json TEXT NOT NULL DEFAULT '[]',
  paths_ro_json TEXT NOT NULL DEFAULT '[]',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  blocked_by_json TEXT NOT NULL DEFAULT '[]',
  exclusive_lock INTEGER NOT NULL DEFAULT 0,
  contract_change INTEGER NOT NULL DEFAULT 0,
  active_epoch INTEGER NOT NULL DEFAULT 0,
  rebase_attempts INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
`;

const SCOPE_LEASES_DDL = `
CREATE TABLE IF NOT EXISTS scope_leases (
  scope_id TEXT PRIMARY KEY REFERENCES scopes(scope_id) ON DELETE CASCADE,
  lease_epoch INTEGER NOT NULL,
  worker_id TEXT NOT NULL DEFAULT '',
  node_id TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL DEFAULT '',
  worktree_path TEXT NOT NULL DEFAULT '',
  pgid INTEGER NOT NULL DEFAULT 0,
  proc_start_time INTEGER NOT NULL DEFAULT 0,
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
`;

const MERGE_QUEUE_DDL = `
CREATE TABLE IF NOT EXISTS merge_queue (
  queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_id TEXT NOT NULL,
  lease_epoch INTEGER NOT NULL,
  commit_sha TEXT NOT NULL DEFAULT '',
  base_sha TEXT NOT NULL DEFAULT '',
  unblocks_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'dry_run', 'rebasing', 'gating', 'merged', 'conflict', 'aborted')),
  enqueued_at TEXT NOT NULL
);
`;

const BOARD_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS board_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
`;

function nowIso(date?: Date): string {
  return (date ?? new Date()).toISOString();
}

function parseJsonArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function sanitizeFileComponent(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]/g, '_');
  return sanitized === '' || sanitized === '.' || sanitized === '..'
    ? '_'
    : sanitized;
}

/** Atomic unique `.tmp` + fsync + rename write used for snapshots/projections. */
export function atomicWriteFileSync(targetPath: string, contents: string): void {
  const directory = dirname(targetPath);
  mkdirSync(directory, { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tempPath, 'w');
    writeFileSync(fd, contents);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tempPath, targetPath);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failures during cleanup
      }
    }
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // ignore cleanup failures
    }
    throw error;
  }
}

function readProcStartTime(pid: number): number | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return undefined;
    // Fields after the comm field start at field 3 (state). starttime is
    // field 22 overall, i.e. index 19 in the remainder.
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    const startTime = Number(fields[19]);
    return Number.isFinite(startTime) ? startTime : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Verifies `(pgid, procStartTime)` against `/proc/<pid>/stat`, defeating PID
 * reuse. Fails closed when `procStartTime` is missing/zero.
 */
export function defaultProcessChecker(
  pgid: number,
  procStartTime: number,
): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  if (!Number.isFinite(procStartTime) || procStartTime <= 0) return false;
  const actual = readProcStartTime(pgid);
  if (actual === undefined) return false;
  return actual === procStartTime;
}

function readSelfPgid(): number | undefined {
  try {
    const raw = readFileSync('/proc/self/stat', 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return undefined;
    // After comm: state(3) ppid(4) pgrp(5) -> index 2 in the remainder.
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    const pgid = Number(fields[2]);
    return Number.isInteger(pgid) && pgid > 1 ? pgid : undefined;
  } catch {
    return undefined;
  }
}

function defaultProcessKiller(pgid: number, signal?: string): void {
  if (!Number.isInteger(pgid) || pgid <= 1) return;
  const selfPgid = readSelfPgid();
  if (selfPgid === undefined || pgid === selfPgid) return;
  try {
    process.kill(-pgid, (signal ?? 'SIGKILL') as NodeJS.Signals);
  } catch {
    // Already gone: nothing else to do.
  }
}

async function runGit(
  args: string[],
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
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

async function defaultGitStatus(
  worktreePath: string,
): Promise<WorktreeGitStatus> {
  if (!worktreePath || !existsSync(worktreePath)) {
    return { dirty: false, diff: '', untracked: [] };
  }
  const quotePathArgs = ['-c', 'core.quotepath=false'];
  const status = await runGit(
    [...quotePathArgs, 'status', '--porcelain', '-z'],
    worktreePath,
  );
  if (status.exitCode !== 0) {
    return { dirty: false, diff: '', untracked: [] };
  }
  if (status.stdout.replace(/\0/g, '').trim() === '') {
    return { dirty: false, diff: '', untracked: [] };
  }
  const diff = await runGit([...quotePathArgs, 'diff', 'HEAD'], worktreePath);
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
  return {
    dirty: true,
    diff: diff.exitCode === 0 ? diff.stdout : '',
    untracked:
      untracked.exitCode === 0
        ? untracked.stdout.split('\0').filter((entry) => entry !== '')
        : [],
  };
}

async function defaultRemoveWorktree(
  repoRoot: string,
  worktreePath: string,
): Promise<void> {
  if (worktreePath && existsSync(worktreePath)) {
    await runGit(['worktree', 'remove', '--force', worktreePath], repoRoot);
  }
  await runGit(['worktree', 'prune'], repoRoot);
}

export class ScopeStore {
  readonly db: Database;
  private readonly stateDirAbs?: string;
  private readonly repoRoot?: string;
  private readonly progressPath?: string;
  private readonly runsRoot?: string;
  private readonly autoReclaimCleanLease: boolean;
  private boardListener?: (event: BoardEvent) => void;

  constructor(options: ScopeStoreOptions = {}) {
    const dbPath = options.dbPath ?? ':memory:';
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(resolve(dbPath)), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(SCOPES_DDL);
    this.db.exec(SCOPE_LEASES_DDL);
    this.db.exec(MERGE_QUEUE_DDL);
    this.db.exec(BOARD_EVENTS_DDL);
    this.stateDirAbs = options.stateDir ? resolve(options.stateDir) : undefined;
    this.repoRoot = options.repoRoot ? resolve(options.repoRoot) : undefined;
    this.progressPath = options.progressPath
      ? resolve(options.progressPath)
      : undefined;
    this.runsRoot = options.runsRoot ? resolve(options.runsRoot) : undefined;
    this.autoReclaimCleanLease = options.autoReclaimCleanLease !== false;
    this.boardListener = options.onBoardEvent;
  }

  setOnBoardEvent(listener: ((event: BoardEvent) => void) | undefined): void {
    this.boardListener = listener;
  }

  close(): void {
    this.db.close();
  }

  getRepoRoot(): string | undefined {
    return this.repoRoot;
  }

  private toRecord(row: ScopeDbRow): ScopeRecord {
    return {
      scope_id: row.scope_id,
      cluster: row.cluster,
      status: row.status as ScopeStatus,
      phase: row.phase,
      sub_reason: row.sub_reason,
      paths_rw: parseJsonArray(row.paths_rw_json),
      paths_ro: parseJsonArray(row.paths_ro_json),
      depends_on: parseJsonArray(row.depends_on_json),
      blocked_by: parseJsonArray(row.blocked_by_json),
      exclusive_lock: row.exclusive_lock === 1,
      contract_change: row.contract_change === 1,
      active_epoch: row.active_epoch,
      rebase_attempts: row.rebase_attempts,
      updated_at: row.updated_at,
    };
  }

  getScope(scopeId: string): ScopeRecord | null {
    const row = this.db
      .query('SELECT * FROM scopes WHERE scope_id = ?')
      .get(scopeId) as ScopeDbRow | null;
    return row ? this.toRecord(row) : null;
  }

  listScopes(): ScopeRecord[] {
    const rows = this.db
      .query('SELECT * FROM scopes ORDER BY scope_id ASC')
      .all() as ScopeDbRow[];
    return rows.map((row) => this.toRecord(row));
  }

  listLeases(): ScopeLease[] {
    const rows = this.db
      .query('SELECT * FROM scope_leases ORDER BY scope_id ASC')
      .all() as LeaseDbRow[];
    return rows.map((row) => ({ ...row }));
  }

  getLease(scopeId: string): ScopeLease | null {
    const row = this.db
      .query('SELECT * FROM scope_leases WHERE scope_id = ?')
      .get(scopeId) as LeaseDbRow | null;
    return row ? { ...row } : null;
  }

  private insertEvent(
    scopeId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): BoardEvent {
    const createdAt = nowIso();
    const result = this.db.run(
      `INSERT INTO board_events (scope_id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?)`,
      [scopeId, eventType, JSON.stringify(payload), createdAt],
    );
    return {
      seq: Number(result.lastInsertRowid),
      scope_id: scopeId,
      event_type: eventType,
      payload,
      created_at: createdAt,
    };
  }

  /** Append a board event outside a scope mutation (used by the merge queue). */
  emitBoardEvent(
    scopeId: string,
    eventType: string,
    payload: Record<string, unknown> = {},
  ): BoardEvent {
    this.db.exec('BEGIN IMMEDIATE');
    let event: BoardEvent;
    try {
      event = this.insertEvent(scopeId, eventType, payload);
      this.db.exec('COMMIT');
    } catch (error) {
      this.safeRollback();
      throw error;
    }
    this.notify(event);
    return event;
  }

  private safeRollback(): void {
    try {
      this.db.exec('ROLLBACK');
    } catch {
      // No active transaction.
    }
  }

  private notify(event: BoardEvent): void {
    if (!this.boardListener) return;
    try {
      this.boardListener(event);
    } catch {
      // A listener must never break the committed mutation.
    }
  }

  private projectProgress(): void {
    if (!this.progressPath || !existsSync(this.progressPath)) return;
    const markdown = readFileSync(this.progressPath, 'utf8');
    const rows: BoardProjectionRow[] = this.listScopes().map((scope) => ({
      scope: scope.scope_id,
      status: scope.status,
      phaseOrReason: scope.phase || scope.sub_reason || '—',
      lane: scope.cluster || '—',
      lastGate: scope.active_epoch > 0 ? `epoch ${scope.active_epoch}` : '—',
    }));
    const projected = projectBoardToProgress(markdown, rows);
    if (projected !== markdown) {
      atomicWriteFileSync(this.progressPath, projected);
    }
  }

  private writeSnapshot(scope: ScopeRecord): void {
    if (!this.stateDirAbs) return;
    mkdirSync(this.stateDirAbs, { recursive: true });
    const fileName = `${sanitizeFileComponent(scope.scope_id)}.json`;
    const target = resolveContainedPath(this.stateDirAbs, fileName);
    atomicWriteFileSync(target, `${JSON.stringify(scope, null, 2)}\n`);
  }

  private removeSnapshot(scopeId: string): void {
    if (!this.stateDirAbs) return;
    try {
      const fileName = `${sanitizeFileComponent(scopeId)}.json`;
      const target = resolveContainedPath(this.stateDirAbs, fileName);
      if (existsSync(target)) rmSync(target, { force: true });
    } catch {
      // Snapshot cleanup is best-effort; the DB is canonical.
    }
  }

  private afterMutation(scope: ScopeRecord, event: BoardEvent): void {
    this.writeSnapshot(scope);
    this.projectProgress();
    this.notify(event);
  }

  private scopeValues(
    input: Omit<ScopeUpsertInput, 'scope_id'>,
    existing?: ScopeRecord,
  ) {
    return {
      cluster: input.cluster ?? existing?.cluster ?? '',
      status: input.status ?? existing?.status ?? '=TODO',
      phase: input.phase ?? existing?.phase ?? '',
      sub_reason: input.sub_reason ?? existing?.sub_reason ?? '',
      paths_rw: input.paths_rw ?? existing?.paths_rw ?? [],
      paths_ro: input.paths_ro ?? existing?.paths_ro ?? [],
      depends_on: input.depends_on ?? existing?.depends_on ?? [],
      blocked_by: input.blocked_by ?? existing?.blocked_by ?? [],
      exclusive_lock:
        input.exclusive_lock ?? existing?.exclusive_lock ?? false,
      contract_change:
        input.contract_change ?? existing?.contract_change ?? false,
      rebase_attempts:
        input.rebase_attempts ?? existing?.rebase_attempts ?? 0,
    };
  }

  upsertScope(input: ScopeUpsertInput): {
    scope: ScopeRecord;
    seq: number;
  } {
    if (!input.scope_id || input.scope_id.trim() === '') {
      throw new Error('scope_id must be non-empty');
    }
    this.db.exec('BEGIN IMMEDIATE');
    let event: BoardEvent;
    try {
      const existing = this.getScope(input.scope_id);
      const values = this.scopeValues(input, existing ?? undefined);
      const updatedAt = nowIso();
      this.db.run(
        `INSERT INTO scopes (
           scope_id, cluster, status, phase, sub_reason,
           paths_rw_json, paths_ro_json, depends_on_json, blocked_by_json,
           exclusive_lock, contract_change, active_epoch, rebase_attempts,
           updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_id) DO UPDATE SET
           cluster = excluded.cluster,
           status = excluded.status,
           phase = excluded.phase,
           sub_reason = excluded.sub_reason,
           paths_rw_json = excluded.paths_rw_json,
           paths_ro_json = excluded.paths_ro_json,
           depends_on_json = excluded.depends_on_json,
           blocked_by_json = excluded.blocked_by_json,
           exclusive_lock = excluded.exclusive_lock,
           contract_change = excluded.contract_change,
           rebase_attempts = excluded.rebase_attempts,
           updated_at = excluded.updated_at`,
        [
          input.scope_id,
          values.cluster,
          values.status,
          values.phase,
          values.sub_reason,
          JSON.stringify(values.paths_rw),
          JSON.stringify(values.paths_ro),
          JSON.stringify(values.depends_on),
          JSON.stringify(values.blocked_by),
          values.exclusive_lock ? 1 : 0,
          values.contract_change ? 1 : 0,
          existing?.active_epoch ?? 0,
          values.rebase_attempts,
          updatedAt,
        ],
      );
      event = this.insertEvent(input.scope_id, 'scope_upserted', {
        status: values.status,
        phase: values.phase,
        sub_reason: values.sub_reason,
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.safeRollback();
      throw error;
    }
    const scope = this.getScope(input.scope_id);
    if (!scope) throw new Error(`Scope vanished after upsert: ${input.scope_id}`);
    this.afterMutation(scope, event);
    return { scope, seq: event.seq };
  }

  /**
   * Delete a non-active scope and its lease, emitting a `scope_deleted` board
   * event. Active scopes must finish/abort before they can be removed.
   */
  deleteScope(scopeId: string): DeleteScopeResult {
    this.db.exec('BEGIN IMMEDIATE');
    let existing: ScopeRecord | null;
    let event: BoardEvent;
    try {
      existing = this.getScope(scopeId);
      if (!existing) {
        this.safeRollback();
        return { ok: false, reason: 'not_found' };
      }
      if (existing.status === '=ACT') {
        this.safeRollback();
        return { ok: false, reason: 'active_scope' };
      }
      this.db.run('DELETE FROM scope_leases WHERE scope_id = ?', [scopeId]);
      this.db.run('DELETE FROM scopes WHERE scope_id = ?', [scopeId]);
      event = this.insertEvent(scopeId, 'scope_deleted', {
        scope_id: scopeId,
        previous_status: existing.status,
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.safeRollback();
      throw error;
    }
    this.removeSnapshot(scopeId);
    this.projectProgress();
    this.notify(event);
    return { ok: true, scope: existing, seq: event.seq };
  }

  /** Acquire a lease, bump `active_epoch`, and emit a board event atomically. */
  acquireLease(
    scopeId: string,
    leaseInput: LeaseInput = {},
  ): { leaseEpoch: number; seq: number } {
    this.db.exec('BEGIN IMMEDIATE');
    let event: BoardEvent;
    let newEpoch: number;
    try {
      const scope = this.getScope(scopeId);
      if (!scope) {
        throw new Error(`Cannot acquire lease for unknown scope: ${scopeId}`);
      }
      const now = leaseInput.now ?? new Date();
      const existingLease = this.db
        .query('SELECT expires_at FROM scope_leases WHERE scope_id = ?')
        .get(scopeId) as { expires_at: string } | null;
      if (existingLease && leaseInput.force !== true) {
        const existingExpiresAt = Date.parse(existingLease.expires_at);
        if (
          Number.isFinite(existingExpiresAt) &&
          existingExpiresAt > now.getTime()
        ) {
          throw new LeaseAlreadyHeldError(scopeId, existingLease.expires_at);
        }
      }
      newEpoch = scope.active_epoch + 1;
      const ttlMs = Math.max(1, leaseInput.ttl_ms ?? 30_000);
      const acquiredAt = nowIso(now);
      const expiresAt = nowIso(new Date(now.getTime() + ttlMs));
      this.db.run(
        'UPDATE scopes SET active_epoch = ?, updated_at = ? WHERE scope_id = ?',
        [newEpoch, acquiredAt, scopeId],
      );
      this.db.run(
        `INSERT INTO scope_leases (
           scope_id, lease_epoch, worker_id, node_id, run_id, worktree_path,
           pgid, proc_start_time, acquired_at, heartbeat_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_id) DO UPDATE SET
           lease_epoch = excluded.lease_epoch,
           worker_id = excluded.worker_id,
           node_id = excluded.node_id,
           run_id = excluded.run_id,
           worktree_path = excluded.worktree_path,
           pgid = excluded.pgid,
           proc_start_time = excluded.proc_start_time,
           acquired_at = excluded.acquired_at,
           heartbeat_at = excluded.heartbeat_at,
           expires_at = excluded.expires_at`,
        [
          scopeId,
          newEpoch,
          leaseInput.worker_id ?? '',
          leaseInput.node_id ?? '',
          leaseInput.run_id ?? '',
          leaseInput.worktree_path ?? '',
          Math.trunc(leaseInput.pgid ?? 0),
          Math.trunc(leaseInput.proc_start_time ?? 0),
          acquiredAt,
          acquiredAt,
          expiresAt,
        ],
      );
      event = this.insertEvent(scopeId, 'lease_acquired', {
        lease_epoch: newEpoch,
        worker_id: leaseInput.worker_id ?? '',
        run_id: leaseInput.run_id ?? '',
        expires_at: expiresAt,
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.safeRollback();
      throw error;
    }
    const scope = this.getScope(scopeId);
    if (scope) this.afterMutation(scope, event);
    return { leaseEpoch: newEpoch, seq: event.seq };
  }

  transitionScope(
    scopeId: string,
    incomingEpoch: number,
    patch: ScopeTransitionPatch,
  ): TransitionScopeResult {
    this.db.exec('BEGIN IMMEDIATE');
    let event: BoardEvent;
    try {
      const existing = this.getScope(scopeId);
      if (!existing) {
        this.safeRollback();
        return { ok: false, reason: 'not_found' };
      }
      if (incomingEpoch !== existing.active_epoch) {
        const currentEpoch = existing.active_epoch;
        this.safeRollback();
        return { ok: false, reason: 'stale_epoch', currentEpoch };
      }
      const values = this.scopeValues(patch, existing);
      const updatedAt = nowIso();
      this.db.run(
        `UPDATE scopes SET
           cluster = ?, status = ?, phase = ?, sub_reason = ?,
           paths_rw_json = ?, paths_ro_json = ?, depends_on_json = ?,
           blocked_by_json = ?, exclusive_lock = ?, contract_change = ?,
           rebase_attempts = ?, updated_at = ?
         WHERE scope_id = ?`,
        [
          values.cluster,
          values.status,
          values.phase,
          values.sub_reason,
          JSON.stringify(values.paths_rw),
          JSON.stringify(values.paths_ro),
          JSON.stringify(values.depends_on),
          JSON.stringify(values.blocked_by),
          values.exclusive_lock ? 1 : 0,
          values.contract_change ? 1 : 0,
          values.rebase_attempts,
          updatedAt,
          scopeId,
        ],
      );
      event = this.insertEvent(scopeId, 'scope_transition', {
        status: values.status,
        phase: values.phase,
        sub_reason: values.sub_reason,
        ...(patch.metadata ?? {}),
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.safeRollback();
      throw error;
    }
    const scope = this.getScope(scopeId);
    if (!scope) throw new Error(`Scope vanished after transition: ${scopeId}`);
    this.afterMutation(scope, event);
    return { ok: true, scope, seq: event.seq };
  }

  heartbeatLease(
    scopeId: string,
    incomingEpoch: number,
    ttlMs: number,
    now: Date = new Date(),
  ): HeartbeatLeaseResult {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const scope = this.getScope(scopeId);
      const lease = this.getLease(scopeId);
      if (!scope || !lease) {
        this.safeRollback();
        return { ok: false, reason: 'not_found' };
      }
      if (
        incomingEpoch !== scope.active_epoch ||
        incomingEpoch !== lease.lease_epoch
      ) {
        const currentEpoch = scope.active_epoch;
        this.safeRollback();
        return { ok: false, reason: 'stale_epoch', currentEpoch };
      }
      const heartbeatAt = nowIso(now);
      const expiresAt = nowIso(
        new Date(now.getTime() + Math.max(1, ttlMs)),
      );
      this.db.run(
        `UPDATE scope_leases
           SET heartbeat_at = ?, expires_at = ?
         WHERE scope_id = ? AND lease_epoch = ?`,
        [heartbeatAt, expiresAt, scopeId, incomingEpoch],
      );
      this.db.exec('COMMIT');
      return { ok: true, expiresAt };
    } catch (error) {
      this.safeRollback();
      throw error;
    }
  }

  releaseLease(
    scopeId: string,
    incomingEpoch: number,
  ): ReleaseLeaseResult {
    this.db.exec('BEGIN IMMEDIATE');
    let event: BoardEvent;
    try {
      const scope = this.getScope(scopeId);
      const lease = this.getLease(scopeId);
      if (!scope || !lease) {
        this.safeRollback();
        return { ok: false, reason: 'not_found' };
      }
      if (
        incomingEpoch !== scope.active_epoch ||
        incomingEpoch !== lease.lease_epoch
      ) {
        const currentEpoch = scope.active_epoch;
        this.safeRollback();
        return { ok: false, reason: 'stale_epoch', currentEpoch };
      }
      this.db.run(
        'DELETE FROM scope_leases WHERE scope_id = ? AND lease_epoch = ?',
        [scopeId, incomingEpoch],
      );
      event = this.insertEvent(scopeId, 'lease_released', {
        lease_epoch: incomingEpoch,
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.safeRollback();
      throw error;
    }
    const scope = this.getScope(scopeId);
    if (scope) this.afterMutation(scope, event);
    return { ok: true, seq: event.seq };
  }

  getBoardEventsSince(
    sinceSeq: number,
    options: { maxEvents?: number; includeSnapshot?: boolean } = {},
  ): BoardEventsPage {
    const maxEvents = Math.max(1, options.maxEvents ?? 500);
    const latestRow = this.db
      .query('SELECT COALESCE(MAX(seq), 0) AS seq FROM board_events')
      .get() as { seq: number } | null;
    const latestSeq = Number(latestRow?.seq ?? 0);
    const rows = this.db
      .query(
        'SELECT * FROM board_events WHERE seq > ? ORDER BY seq ASC LIMIT ?',
      )
      .all(sinceSeq, maxEvents + 1) as BoardEventDbRow[];
    const events = rows.map((row) => ({
      seq: Number(row.seq),
      scope_id: row.scope_id,
      event_type: row.event_type,
      payload: parseJsonObject(row.payload_json),
      created_at: row.created_at,
    }));
    if (events.length > maxEvents) {
      return {
        events: [],
        latestSeq,
        snapshot: { scopes: this.listScopes() },
      };
    }
    if (options.includeSnapshot === true) {
      return {
        events,
        latestSeq,
        snapshot: { scopes: this.listScopes() },
      };
    }
    return { events, latestSeq };
  }

  private fenceScope(scopeId: string): number | null {
    this.db.exec('BEGIN IMMEDIATE');
    let event: BoardEvent;
    let nextEpoch: number;
    try {
      const scope = this.getScope(scopeId);
      if (!scope) {
        this.safeRollback();
        return null;
      }
      nextEpoch = scope.active_epoch + 1;
      this.db.run(
        'UPDATE scopes SET active_epoch = ?, updated_at = ? WHERE scope_id = ?',
        [nextEpoch, nowIso(), scopeId],
      );
      this.db.run('DELETE FROM scope_leases WHERE scope_id = ?', [scopeId]);
      event = this.insertEvent(scopeId, 'lease_reclaimed', {
        previous_epoch: scope.active_epoch,
        lease_epoch: nextEpoch,
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.safeRollback();
      throw error;
    }
    const scope = this.getScope(scopeId);
    if (scope) this.afterMutation(scope, event);
    return nextEpoch;
  }

  private quarantinePath(
    runsRoot: string,
    runId: string,
    scopeId: string,
  ): string {
    mkdirSync(runsRoot, { recursive: true });
    const runDir = sanitizeFileComponent(runId || 'run');
    const relative = `${runDir}/quarantine-${sanitizeFileComponent(scopeId)}.patch`;
    return resolveContainedPath(runsRoot, relative);
  }

  /**
   * Reclaim expired leases and orphaned `=ACT` scopes. Live `(pgid,
   * proc_start_time)` pairs are verified before signaling `-pgid`; dirty
   * worktrees are quarantined, clean ones optionally removed.
   */
  async reclaimStaleLeases(
    options: ReclaimStaleLeasesOptions = {},
  ): Promise<ReclaimResult[]> {
    const nowMs = options.now ?? Date.now();
    const checker = options.processChecker ?? defaultProcessChecker;
    const killer = options.processKiller ?? defaultProcessKiller;
    const autoReclaim =
      options.autoReclaimCleanLease ?? this.autoReclaimCleanLease;
    const inspect = options.gitStatus ?? defaultGitStatus;
    const runsRoot = options.runsRoot
      ? resolve(options.runsRoot)
      : this.runsRoot;

    const leasedScopes = new Set<string>();
    const stale: ScopeLease[] = [];
    for (const lease of this.listLeases()) {
      leasedScopes.add(lease.scope_id);
      const expiresAt = Date.parse(lease.expires_at);
      if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
        stale.push(lease);
      }
    }

    if (options.includeOrphanedActiveScopes !== false) {
      for (const scope of this.listScopes()) {
        if (scope.status !== '=ACT' || leasedScopes.has(scope.scope_id)) {
          continue;
        }
        stale.push({
          scope_id: scope.scope_id,
          lease_epoch: scope.active_epoch,
          worker_id: '',
          node_id: '',
          run_id: '',
          worktree_path: '',
          pgid: 0,
          proc_start_time: 0,
          acquired_at: '',
          heartbeat_at: '',
          expires_at: '',
        });
      }
    }

    const results: ReclaimResult[] = [];
    for (const lease of stale) {
      const scope = this.getScope(lease.scope_id);
      if (!scope) continue;

      let signaled = false;
      if (
        lease.pgid > 0 &&
        checker(lease.pgid, lease.proc_start_time)
      ) {
        killer(lease.pgid, 'SIGKILL');
        signaled = true;
      }

      const currentEpoch = this.fenceScope(lease.scope_id);
      if (currentEpoch === null) continue;

      const status =
        lease.worktree_path === ''
          ? { dirty: false, diff: '', untracked: [] }
          : await inspect(lease.worktree_path);

      if (status.dirty) {
        let quarantinePath: string | undefined;
        if (runsRoot) {
          const target = this.quarantinePath(
            runsRoot,
            lease.run_id,
            lease.scope_id,
          );
          const untrackedBlock =
            status.untracked.length > 0
              ? `\n# untracked files\n${status.untracked.join('\n')}\n`
              : '';
          atomicWriteFileSync(
            target,
            `${status.diff}${untrackedBlock}`,
          );
          quarantinePath = target;
        }
        this.transitionScope(lease.scope_id, currentEpoch, {
          status: '=BLK',
          sub_reason: 'stale_lease',
          phase: 'quarantine',
        });
        results.push({
          scopeId: lease.scope_id,
          leaseEpoch: lease.lease_epoch,
          currentEpoch,
          signaled,
          dirty: true,
          reclaimed: 'blocked',
          ...(quarantinePath !== undefined ? { quarantinePath } : {}),
        });
        continue;
      }

      if (autoReclaim && lease.worktree_path !== '') {
        if (options.removeWorktree) {
          await options.removeWorktree(lease.worktree_path);
        } else if (this.repoRoot) {
          await defaultRemoveWorktree(this.repoRoot, lease.worktree_path);
        }
      }
      this.transitionScope(lease.scope_id, currentEpoch, {
        status: '=TODO',
        sub_reason: 'ready',
        phase: '',
      });
      results.push({
        scopeId: lease.scope_id,
        leaseEpoch: lease.lease_epoch,
        currentEpoch,
        signaled,
        dirty: false,
        reclaimed: 'todo',
      });
    }
    return results;
  }
}

export function openScopeStore(options: ScopeStoreOptions = {}): ScopeStore {
  return new ScopeStore(options);
}
