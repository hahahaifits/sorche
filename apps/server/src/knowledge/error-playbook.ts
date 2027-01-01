/**
 * Error-Fix Playbook (v1.5 / v1.6)
 *
 * Stores verified fixes for gate failures as one JSON file per error under
 * `<sorche_dir>/knowledge/errors/<repo-relative-origin-path>/<signature_hash>.json`.
 * The mirror is from the REPO ROOT (no implicit `/src` prefix); it works for
 * both `default_v1.7` targets (`.sorche/`) and `custom_layout` dogfooding
 * (`workspace/`), e.g.
 * `<sorche_dir>/knowledge/errors/apps/server/src/governance/governance-loader/<hash>.json`.
 * Cross-module errors are canonically stored in the origin module's folder,
 * with lightweight pointers in the caller's `_refs.json`.
 *
 * Lookup order:
 *   1. local folder for the failing module (plus its `_refs.json`);
 *   2. origin folder from `origin_file` when it points elsewhere;
 *   3. if provided, scoped SQLite FTS5 fallback across the entire repo,
 *      filtered by `error_type` / `gate_cmd`.
 *
 * Scope: normalization, origin resolution from stack traces, lookup (local
 * folder + `_refs.json`, then origin folder, then FTS5 fallback), reuse
 * verification counters, and staleness transitions. Never reads raw telemetry
 * (`events.jsonl`).
 */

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
 * Supplied by the caller/telemetry index; optional so lookup can still work
 * file-only.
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

/**
 * Normalize away timestamps, worktree paths, and dynamic line numbers; the
 * signature hash combines error type + normalized message + gate command.
 */
export function normalizeSignature(
  _errorType: string,
  _message: string,
  _gateCmd: string,
): { signatureHash: string; matchKey: string } {
  throw new Error('error-playbook: not implemented');
}

/**
 * Pick the deepest in-repo frame as repo-root-relative `originFile`. If the
 * deepest frame is external (e.g. `node_modules`), fall back to the deepest
 * in-repo caller from the REPO ROOT (no implicit `src/` prefix) and report the
 * external module via `externalSource` (otherwise `null`).
 */
export function resolveOriginFile(
  _stack: string,
  _projectRoot: string,
): { originFile: string; externalSource: string | null } {
  throw new Error('error-playbook: not implemented');
}

/**
 * Lookup order: local mirror folder + `_refs.json`, then origin folder (from
 * `originFile`, else stack trace), then optional `searchFts` fallback (filtered
 * FTS5 across repo). Returns up to `limit` active entries ordered for tail
 * injection. Entries with `status === 'stale'` are always filtered out,
 * including results returned by `searchFts`.
 */
export function lookupPlaybook(
  _options: LookupOptions,
): ResolvedPlaybookHit[] {
  throw new Error('error-playbook: not implemented');
}

/** Persist a verified fix after a gate transitions fail -> pass. */
export function recordVerifiedFix(
  _input: Omit<
    ErrorPlaybookEntry,
    'verified_count' | 'fail_after_reuse_count' | 'status'
  >,
  _workspaceRoot: string,
): Promise<ErrorPlaybookEntry> {
  throw new Error('error-playbook: not implemented');
}

/**
 * Increment `fail_after_reuse_count` after a reused fix fails the gate.
 * Stale rule: when the incremented count `>= maxFailAfterReuse`, set `status`
 * to `'stale'` so the entry is no longer injected.
 */
export function recordReuseFailure(
  _signatureHash: string,
  _originFile: string,
  _workspaceRoot: string,
  _maxFailAfterReuse: number,
): Promise<ErrorPlaybookEntry> {
  throw new Error('error-playbook: not implemented');
}
