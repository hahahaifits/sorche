/**
 * Error-Fix Playbook (v1.5 / v1.8)
 *
 * Stores verified fixes for gate failures as one JSON file per error under
 * `<workspaceRoot>/knowledge/errors/<repo-relative-origin-path-without-ext>/<signature_hash>.json`.
 * The mirror is from the REPO ROOT (no implicit `/src` prefix); it works for
 * both `default_v1.7` targets (`.sorche/`) and `custom_layout` dogfooding
 * (`workspace/`). Cross-module errors are canonically stored in the origin
 * module's folder, with lightweight pointers in the caller's `_refs.json`.
 *
 * Lookup order:
 *   1. local folder for the failing module (plus its `_refs.json`);
 *   2. origin folder from `originFile` when it points elsewhere;
 *   3. optional sync SQLite FTS5 fallback across the repo, filtered by
 *      `error_type` / `gate_cmd`.
 *
 * Stale entries (`status === 'stale'`) are always filtered out, including
 * results returned by `searchFts`. Writes are serialized per workspace and use
 * atomic `.tmp` -> rename replacement.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { resolveContainedPath } from '../shared/safe-path';
import { atomicWriteJson, withWorkspaceLock } from './io-lock';

export const ERROR_PLAYBOOK_PREFIX = 'knowledge/errors';

export type PlaybookStatus = 'active' | 'stale';

export interface ErrorPlaybookEntry {
  signature_hash: string;
  /** Repo-root-relative path, e.g. `apps/server/src/...`. */
  origin_file: string;
  gate_cmd: string;
  error_type: string;
  normalized_message: string;
  root_cause: string;
  verified_fix_summary: string;
  fix_diff_ref: string;
  verified_count: number;
  fail_after_reuse_count: number;
  status: PlaybookStatus;
  seen_from: string[];
  /** Non-null only when the deepest origin frame came from outside the repo. */
  external_source: string | null;
}

export interface ErrorRef {
  signature_hash: string;
  /** `${error_type}:${normalized_message}` */
  match_key: string;
  origin_file: string;
  /** Path relative to workspace root, e.g.
   * `knowledge/errors/apps/server/src/.../<hash>.json`. */
  ref_path: string;
}

export interface ResolvedPlaybookHit {
  entry: ErrorPlaybookEntry;
  /** True when reached through `_refs.json` from a different module. */
  via_ref: boolean;
}

export interface FtsQuery {
  errorType: string;
  /** `${error_type}:${normalized_message}` */
  matchKey: string;
  gateCmd: string;
  limit: number;
}

/**
 * Scoped SQLite FTS5 fallback over the whole repo, filtered by `error_type` /
 * `gate_cmd`. Synchronous to match `bun:sqlite` and sync `lookupPlaybook`.
 */
export type FtsSearch = (query: FtsQuery) => ResolvedPlaybookHit[];

export interface LookupOptions {
  /** SOrche state root containing `knowledge/` (e.g. `.sorche` or `workspace`). */
  workspaceRoot: string;
  /** Module where the failure was observed, e.g. `apps/server/src/auth/authn.ts`. */
  currentFile: string;
  /** Origin module resolved from the stack trace (lookup step 2), if known. */
  originFile?: string;
  gateCmd: string;
  errorType: string;
  message: string;
  /** Injected channel; capped by `knowledge_limits.max_error_matches_injected`. */
  limit: number;
  /** Optional FTS5 fallback for errors originating in another module. */
  searchFts?: FtsSearch;
}

const ISO_TIMESTAMP_RE =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const WORKTREE_PREFIX_RE = /(?:^|\/)(?:workspace|\.sorche)\/worktrees\/[^/\s]+\//g;
const ABSOLUTE_HOST_PATH_RE = /(?:[A-Za-z]:)?\/(?:[^\s:'"()]+\/)+/g;
const HEX_ADDRESS_RE = /\b0x[0-9a-fA-F]+\b/g;
const LINE_COLUMN_RE = /:\d+(?::\d+)?\b/g;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/g;

/** Normalize error type + message + gate command into a stable 8-hex signature. */
export function normalizeSignature(
  errorType: string,
  message: string,
  gateCmd: string,
): { signatureHash: string; matchKey: string } {
  const normalizedMessage = message
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(ISO_TIMESTAMP_RE, '')
    .replace(/\\/g, '/')
    .replace(WORKTREE_PREFIX_RE, '')
    .replace(ABSOLUTE_HOST_PATH_RE, '')
    .replace(HEX_ADDRESS_RE, '')
    .replace(LINE_COLUMN_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  const signatureHash = createHash('sha256')
    .update(`${errorType}\n${normalizedMessage}\n${gateCmd}`)
    .digest('hex')
    .slice(0, 8);
  const matchKey = `${errorType}:${normalizedMessage}`;
  return { signatureHash, matchKey };
}

function extractFramePath(line: string): string | null {
  const trimmed = line.trim();

  let match = trimmed.match(/^at\s+(?:async\s+)?(?:.*?\s+\()(.+?):(\d+)(?::(\d+))?\)$/);
  if (match) return match[1]!.trim();
  match = trimmed.match(/^at\s+(?:async\s+)?(.+?):(\d+)(?::(\d+))?$/);
  if (match) return match[1]!.trim();

  match = trimmed.match(/^(.+?)\((\d+),(\d+)\):\s*(?:error|warning)\b/);
  if (match) return match[1]!.trim();
  match = trimmed.match(
    /^((?:file:\/\/)?(?:[A-Za-z]:)?[^\s:]+):(\d+)(?::(\d+))?\s*(?:-\s*)?(?:error|warning)\b/,
  );
  if (match) return match[1]!.trim();
  match = trimmed.match(
    /^((?:file:\/\/)?(?:[A-Za-z]:)?[^\s:]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)):(\d+)(?::(\d+))?/,
  );
  if (match) return match[1]!.trim();
  return null;
}

function stripLeadingDotSlash(value: string): string {
  let result = value;
  while (result.startsWith('./')) result = result.slice(2);
  return result;
}

function normalizeRepoRelativePath(value: string, label: string): string {
  let pathValue = value.trim().replace(/\\/g, '/');
  const worktreeMatch = pathValue.match(
    /(?:^|\/)(?:workspace|\.sorche)\/worktrees\/[^/]+\/(.+)$/,
  );
  if (worktreeMatch) pathValue = worktreeMatch[1]!;
  pathValue = stripLeadingDotSlash(pathValue);
  if (!pathValue) {
    throw new Error(`${label} path must be non-empty`);
  }
  if (pathValue.startsWith('/') || /^[A-Za-z]:\//.test(pathValue)) {
    throw new Error(`${label} must be repo-relative: ${value}`);
  }
  const normalized = posix.normalize(pathValue);
  if (
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    throw new Error(`${label} path traversal rejected: ${value}`);
  }
  return normalized;
}

/**
 * Pick the deepest in-repo frame as repo-root-relative `originFile`. If the
 * deepest frame is external (e.g. `node_modules`), fall back to the deepest
 * in-repo caller from the REPO ROOT (no implicit `src/` prefix) and report the
 * external module via `externalSource` (otherwise `null`).
 */
export function resolveOriginFile(
  stack: string,
  projectRoot: string,
): { originFile: string; externalSource: string | null } {
  const rootNormalized = projectRoot
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  let firstInRepo: string | null = null;
  let firstExternal: string | null = null;
  let firstFrameKind: 'in-repo' | 'external' | null = null;

  for (const line of stack.split(/\r?\n/)) {
    const framePath = extractFramePath(line);
    if (!framePath) continue;
    let normalizedPath = framePath.replace(/^file:\/\//, '').replace(/\\/g, '/');
    if (
      normalizedPath.startsWith('bun:') ||
      normalizedPath.startsWith('node:') ||
      normalizedPath === 'native' ||
      normalizedPath.startsWith('internal/')
    ) {
      continue;
    }

    if (normalizedPath.startsWith(`${rootNormalized}/`)) {
      normalizedPath = normalizedPath.slice(rootNormalized.length + 1);
    } else if (normalizedPath === rootNormalized) {
      continue;
    }

    const worktreeMatch = normalizedPath.match(
      /(?:^|\/)(?:workspace|\.sorche)\/worktrees\/[^/]+\/(.+)$/,
    );
    if (worktreeMatch) {
      normalizedPath = worktreeMatch[1]!;
    }

    const nodeModulesIndex = normalizedPath.indexOf('node_modules/');
    if (nodeModulesIndex >= 0) {
      if (firstExternal === null && firstFrameKind === null) {
        firstFrameKind = 'external';
      }
      if (firstExternal === null) {
        firstExternal = normalizedPath.slice(nodeModulesIndex);
      }
      continue;
    }

    if (
      normalizedPath.startsWith('/') ||
      /^[A-Za-z]:\//.test(normalizedPath)
    ) {
      if (firstFrameKind === null) firstFrameKind = 'external';
      if (firstExternal === null) firstExternal = normalizedPath;
      continue;
    }

    const relativePath = stripLeadingDotSlash(normalizedPath);
    const segments = relativePath.split('/');
    if (segments.includes('..')) {
      throw new Error(`Stack path traversal rejected: ${framePath}`);
    }
    const cleaned = posix.normalize(relativePath);
    if (cleaned === '..' || cleaned.startsWith('../') || cleaned === '.') {
      throw new Error(`Stack path traversal rejected: ${framePath}`);
    }
    if (firstInRepo === null) firstInRepo = cleaned;
    if (firstFrameKind === null) firstFrameKind = 'in-repo';
  }

  if (firstInRepo === null) {
    throw new Error('No in-repo stack frame found');
  }
  return {
    originFile: firstInRepo,
    externalSource: firstFrameKind === 'external' ? firstExternal : null,
  };
}

function moduleStem(repoRelativeFile: string): string {
  const normalized = normalizeRepoRelativePath(repoRelativeFile, 'module');
  const slashIndex = normalized.lastIndexOf('/');
  const directory = slashIndex >= 0 ? normalized.slice(0, slashIndex) : '';
  const base = slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
  const dotIndex = base.lastIndexOf('.');
  const stem = dotIndex > 0 ? base.slice(0, dotIndex) : base;
  return directory ? `${directory}/${stem}` : stem;
}

function entryRelativePath(originFile: string, signatureHash: string): string {
  return posix.join(
    ERROR_PLAYBOOK_PREFIX,
    moduleStem(originFile),
    `${signatureHash}.json`,
  );
}

function refsRelativePath(callerFile: string): string {
  return posix.join(ERROR_PLAYBOOK_PREFIX, moduleStem(callerFile), '_refs.json');
}

function safeWorkspacePath(
  workspaceRoot: string,
  relativePath: string,
  mustExist = false,
): string | null {
  try {
    return resolveContainedPath(workspaceRoot, relativePath, { mustExist });
  } catch {
    return null;
  }
}

function readJsonFile<T>(absolutePath: string): T | null {
  try {
    if (!existsSync(absolutePath)) return null;
    return JSON.parse(readFileSync(absolutePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function isPlaybookEntry(value: unknown): value is ErrorPlaybookEntry {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ErrorPlaybookEntry>;
  return (
    typeof candidate.signature_hash === 'string' &&
    typeof candidate.origin_file === 'string' &&
    typeof candidate.error_type === 'string' &&
    typeof candidate.normalized_message === 'string'
  );
}

function readPlaybookEntry(
  workspaceRoot: string,
  relativePath: string,
): ErrorPlaybookEntry | null {
  const absolutePath = safeWorkspacePath(workspaceRoot, relativePath, false);
  if (!absolutePath) return null;
  const parsed = readJsonFile<unknown>(absolutePath);
  return isPlaybookEntry(parsed) ? parsed : null;
}

/**
 * Lookup order: local mirror folder + `_refs.json`, then origin folder (from
 * `originFile`), then optional `searchFts` fallback (filtered FTS5 across
 * repo). Returns up to `limit` active entries ordered for tail injection.
 * Entries with `status === 'stale'` are always filtered out, including results
 * returned by `searchFts`.
 */
export function lookupPlaybook(options: LookupOptions): ResolvedPlaybookHit[] {
  const { signatureHash, matchKey } = normalizeSignature(
    options.errorType,
    options.message,
    options.gateCmd,
  );
  const currentFile = normalizeRepoRelativePath(
    options.currentFile,
    'currentFile',
  );
  const hits: ResolvedPlaybookHit[] = [];
  const seenHashes = new Set<string>();

  const addHit = (hit: ResolvedPlaybookHit): void => {
    if (hit.entry.status === 'stale') return;
    const hash = hit.entry.signature_hash;
    if (seenHashes.has(hash)) return;
    seenHashes.add(hash);
    hits.push(hit);
  };

  const addEntryFromRelativePath = (
    relativePath: string,
    viaRef: boolean,
  ): void => {
    const entry = readPlaybookEntry(options.workspaceRoot, relativePath);
    if (entry) addHit({ entry, via_ref: viaRef });
  };

  const localEntryPath = entryRelativePath(currentFile, signatureHash);
  addEntryFromRelativePath(localEntryPath, false);

  const localRefsPath = refsRelativePath(currentFile);
  const localRefsAbs = safeWorkspacePath(
    options.workspaceRoot,
    localRefsPath,
    false,
  );
  if (localRefsAbs) {
    const refs = readJsonFile<unknown>(localRefsAbs);
    if (Array.isArray(refs)) {
      for (const candidate of refs) {
        if (!candidate || typeof candidate !== 'object') continue;
        const ref = candidate as Partial<ErrorRef>;
        if (
          ref.signature_hash !== signatureHash &&
          ref.match_key !== matchKey
        ) {
          continue;
        }
        if (typeof ref.ref_path === 'string' && ref.ref_path.trim() !== '') {
          addEntryFromRelativePath(ref.ref_path, true);
        }
      }
    }
  }

  if (options.originFile) {
    const originFile = normalizeRepoRelativePath(
      options.originFile,
      'originFile',
    );
    if (originFile !== currentFile) {
      addEntryFromRelativePath(
        entryRelativePath(originFile, signatureHash),
        false,
      );
    }
  }

  if (options.searchFts) {
    const ftsHits = options.searchFts({
      errorType: options.errorType,
      matchKey,
      gateCmd: options.gateCmd,
      limit: options.limit,
    });
    for (const hit of ftsHits) {
      addHit({ entry: hit.entry, via_ref: hit.via_ref });
    }
  }

  return hits.slice(0, Math.max(0, options.limit));
}

/**
 * Persist a verified fix after a gate transitions fail -> pass. Existing
 * entries are incremented and merged (never duplicated); callers get/update
 * `_refs.json` pointers. Writes are serialized per workspace and atomic.
 */
export function recordVerifiedFix(
  input: Omit<
    ErrorPlaybookEntry,
    'verified_count' | 'fail_after_reuse_count' | 'status'
  >,
  workspaceRoot: string,
): Promise<ErrorPlaybookEntry> {
  return withWorkspaceLock(workspaceRoot, async () => {
    mkdirSync(workspaceRoot, { recursive: true });
    const originFile = normalizeRepoRelativePath(
      input.origin_file,
      'origin_file',
    );
    const signatureHash = input.signature_hash.trim();
    if (!signatureHash) {
      throw new Error('signature_hash must be non-empty');
    }
    const originEntryRel = entryRelativePath(originFile, signatureHash);
    const originEntryAbs = resolveContainedPath(
      workspaceRoot,
      originEntryRel,
    );
    const existing = readJsonFile<ErrorPlaybookEntry>(originEntryAbs);
    const incomingSeenFrom = (input.seen_from ?? []).map((caller) =>
      normalizeRepoRelativePath(caller, 'seen_from'),
    );
    const seenFrom = Array.from(
      new Set([
        ...((isPlaybookEntry(existing) ? existing.seen_from : []) ?? []),
        ...incomingSeenFrom,
      ]),
    );
    const entry: ErrorPlaybookEntry = isPlaybookEntry(existing)
      ? {
          ...existing,
          ...input,
          origin_file: originFile,
          signature_hash: signatureHash,
          seen_from: seenFrom,
          verified_count: (existing.verified_count ?? 0) + 1,
          fail_after_reuse_count: existing.fail_after_reuse_count ?? 0,
          status: existing.status ?? 'active',
        }
      : {
          ...input,
          origin_file: originFile,
          signature_hash: signatureHash,
          seen_from: seenFrom,
          verified_count: 1,
          fail_after_reuse_count: 0,
          status: 'active',
        };

    atomicWriteJson(originEntryAbs, entry);

    const refPath = posix.join(
      ERROR_PLAYBOOK_PREFIX,
      moduleStem(originFile),
      `${signatureHash}.json`,
    );
    for (const caller of seenFrom) {
      if (caller === originFile) continue;
      const callerRefsRel = refsRelativePath(caller);
      const callerRefsAbs = resolveContainedPath(workspaceRoot, callerRefsRel);
      const existingRefsRaw = readJsonFile<unknown>(callerRefsAbs);
      const existingRefs = Array.isArray(existingRefsRaw)
        ? existingRefsRaw.filter(
            (item): item is ErrorRef =>
              !!item &&
              typeof item === 'object' &&
              typeof (item as Partial<ErrorRef>).signature_hash === 'string',
          )
        : [];
      const nextRef: ErrorRef = {
        signature_hash: signatureHash,
        match_key: `${entry.error_type}:${entry.normalized_message}`,
        origin_file: originFile,
        ref_path: refPath,
      };
      const filtered = existingRefs.filter(
        (ref) => ref.signature_hash !== signatureHash,
      );
      filtered.push(nextRef);
      atomicWriteJson(callerRefsAbs, filtered);
    }

    return entry;
  });
}

/**
 * Increment `fail_after_reuse_count` after a reused fix fails the gate.
 * Stale rule: when the incremented count `>= maxFailAfterReuse`, set `status`
 * to `'stale'` so the entry is no longer injected.
 */
export function recordReuseFailure(
  signatureHash: string,
  originFileInput: string,
  workspaceRoot: string,
  maxFailAfterReuse: number,
): Promise<ErrorPlaybookEntry> {
  return withWorkspaceLock(workspaceRoot, async () => {
    const originFile = normalizeRepoRelativePath(
      originFileInput,
      'originFile',
    );
    const originEntryRel = entryRelativePath(originFile, signatureHash);
    const originEntryAbs = safeWorkspacePath(
      workspaceRoot,
      originEntryRel,
      true,
    );
    if (!originEntryAbs) {
      throw new Error(
        `Playbook entry not found: ${originFile} (${signatureHash})`,
      );
    }
    const existing = readJsonFile<ErrorPlaybookEntry>(originEntryAbs);
    if (!isPlaybookEntry(existing)) {
      throw new Error(
        `Playbook entry not found: ${originFile} (${signatureHash})`,
      );
    }
    const failCount = (existing.fail_after_reuse_count ?? 0) + 1;
    const updated: ErrorPlaybookEntry = {
      ...existing,
      fail_after_reuse_count: failCount,
      status:
        failCount >= maxFailAfterReuse || existing.status === 'stale'
          ? 'stale'
          : existing.status,
    };
    atomicWriteJson(originEntryAbs, updated);
    return updated;
  });
}
