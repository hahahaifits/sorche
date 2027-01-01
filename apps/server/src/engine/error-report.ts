/**
 * Error Report Contract (v1.7 §6.1)
 *
 * Structured error report emitted by worker nodes when a failure needs host
 * routing (read slice, fix outside scope, or contract change). Runtime zod
 * schema is the contract definition; helper functions remain stubs.
 */

import { z } from 'zod';
import type { FallbackStep } from './fallback-router';

export type ErrorAccessNeeded = 'read_slice' | 'write_fix' | 'contract_change';

export type ErrorReportReason =
  | 'sandbox_ro_blocked'
  | 'unmapped_origin'
  | 'cross_gate_dependency'
  | 'outside_repo_error';

export interface ErrorReport {
  /** Stable playbook signature hash when already computed (optional). */
  signature_hash?: string;
  error_type: string;
  message: string;
  stack_trace?: string;
  /** Repo-root-relative file where the worker observed the error. */
  worker_file?: string;
  /** Repo-root-relative origin file resolved from the stack trace, if known. */
  origin_file?: string;
  line?: number;
  /** Gate command that failed, e.g. `bun test`. */
  gate_cmd: string;
  access_needed: ErrorAccessNeeded;
  reason: ErrorReportReason;
  /** Repo-root-relative paths the worker needs for recovery. */
  requested_paths: string[];
}

export const ErrorReportSchema: z.ZodType<ErrorReport> = z.object({
  signature_hash: z.string().min(1).optional(),
  error_type: z.string().min(1),
  message: z.string(),
  stack_trace: z.string().optional(),
  worker_file: z.string().min(1).optional(),
  origin_file: z.string().min(1).optional(),
  line: z.number().int().positive().optional(),
  gate_cmd: z.string().min(1),
  access_needed: z.enum(['read_slice', 'write_fix', 'contract_change']),
  reason: z.enum([
    'sandbox_ro_blocked',
    'unmapped_origin',
    'cross_gate_dependency',
    'outside_repo_error',
  ]),
  requested_paths: z.array(z.string()),
});

export interface ErrorRecoveryContextFetchConfig {
  include_linked_docs: boolean;
  include_error_playbook: boolean;
  source_slice_lines_radius: number;
  exclude_files: string[];
}

export interface ErrorRecoveryFallbackRouterConfig {
  enabled: boolean;
  steps: FallbackStep[];
  allow_cross_cluster_auto_write: boolean;
}

export interface ErrorRecoveryConfig {
  /** Entry node for focused recovery, e.g. `planner-1`; null disables auto dispatch. */
  entry_node: string | null;
  respect_graph_edges: boolean;
  max_scope_redirects: number;
  context_fetch: ErrorRecoveryContextFetchConfig;
  fallback_router: ErrorRecoveryFallbackRouterConfig;
}

/** Parse and validate a raw worker error report (object or JSON string). */
export function parseErrorReport(_raw: unknown): ErrorReport {
  throw new Error('error-report: not implemented');
}

/**
 * Host-owned redirect limit check per `(run_id, signature_hash)`; returns
 * false once redirectCount exceeds `config.max_scope_redirects`.
 */
export function checkRedirectLimit(
  _redirectCount: number,
  _config: ErrorRecoveryConfig,
): boolean {
  throw new Error('error-report: not implemented');
}
