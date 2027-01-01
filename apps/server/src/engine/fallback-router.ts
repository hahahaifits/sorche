/**
 * Fallback Router Contract (v1.7)
 *
 * Resolves an `ErrorReport` into a focused recovery sub-task or human queue.
 * Rules:
 *  - NEVER bypasses `flow.json` and NEVER grants RW to Executor on out-of-scope
 *    modules;
 *  - always routes to `error_recovery.entry_node` (e.g. `planner-1`) so the
 *    focused sub-task gets its own separate RW mount;
 *  - excludes `context_fetch.exclude_files` and `[human-only]` links from
 *    returned source slices/doc refs;
 *  - parks outside-repo errors, `frozen_public_api` targets, or redirects
 *    beyond `> max_scope_redirects` into `human_queue` (`=BLK`) plus a ROADMAP
 *    §11 digest entry.
 */

import type { DocRef } from '../bootstrap/doc-ref-validator';
import type { ResolvedPlaybookHit } from '../knowledge/error-playbook';
import type { ErrorRecoveryConfig, ErrorReport } from './error-report';

export type FallbackStep =
  | 'docs_ref_lookup'
  | 'ast_import_trace'
  | 'fts5_error_search'
  | 'human_queue';

export type RecoveryRouteDecision =
  | {
      kind: 'dispatch_entry_node';
      entryNode: string;
      report: ErrorReport;
      sourceSlice?: string;
      docRefs: DocRef[];
      playbookHits: ResolvedPlaybookHit[];
    }
  | {
      kind: 'human_queue';
      status: '=BLK';
      reason: string;
      report: ErrorReport;
    };

export interface ErrorRecoveryRuntimeContext {
  projectRoot: string;
  /** `flow.json` → `error_recovery`. */
  config: ErrorRecoveryConfig;
  /** Host-owned redirect count for `(run_id, signature_hash)`, if known. */
  redirectCount?: number;
  /** Pre-fetched, already-filtered doc refs (no `[human-only]` entries). */
  docRefs?: DocRef[];
  /** Pre-fetched playbook hits (active entries only). */
  playbookHits?: ResolvedPlaybookHit[];
}

/** Resolve recovery for a report, or park it in `human_queue` (`=BLK`). */
export function resolveErrorRecovery(
  _report: ErrorReport,
  _context: ErrorRecoveryRuntimeContext,
): Promise<RecoveryRouteDecision> {
  throw new Error('fallback-router: not implemented');
}

/**
 * Extract a bounded source slice around `line` in `targetPath`, returning null
 * when the path is excluded, missing, or outside the repo.
 */
export function extractSourceSlice(
  _projectRoot: string,
  _targetPath: string,
  _line: number,
  _radius: number,
  _excludeFiles: string[],
): Promise<string | null> {
  throw new Error('fallback-router: not implemented');
}
