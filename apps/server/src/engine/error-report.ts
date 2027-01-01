/**
 * Error Report Contract (v1.7 §6.1)
 *
 * Structured error report emitted by worker nodes when a failure needs host
 * routing (read slice, fix outside scope, or contract change). Runtime zod
 * schema is the contract definition.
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
  report_id: string;
  run_id: string;
  from_node: string;
  active_scope: string | string[];
  blocked_or_origin_path: string;
  access_needed: ErrorAccessNeeded;
  error_type: string;
  /** Stable playbook signature hash when already computed (optional). */
  signature_hash?: string;
  excerpt: string;
  reason: ErrorReportReason;
}

export const ErrorReportSchema: z.ZodType<ErrorReport> = z
  .object({
    report_id: z.string().min(1),
    run_id: z.string().min(1),
    from_node: z.string().min(1),
    active_scope: z.union([
      z.string().min(1),
      z.array(z.string().min(1)).min(1),
    ]),
    blocked_or_origin_path: z.string().min(1),
    access_needed: z.enum(['read_slice', 'write_fix', 'contract_change']),
    error_type: z.string().min(1),
    signature_hash: z.string().min(1).optional(),
    excerpt: z.string(),
    reason: z.enum([
      'sandbox_ro_blocked',
      'unmapped_origin',
      'cross_gate_dependency',
      'outside_repo_error',
    ]),
  })
  .strict();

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

export interface ErrorReportValidationIssue {
  path: string;
  message: string;
}

export class ErrorReportValidationError extends Error {
  readonly issues: ErrorReportValidationIssue[];

  constructor(message: string, issues: ErrorReportValidationIssue[]) {
    super(message);
    this.name = 'ErrorReportValidationError';
    this.issues = issues;
  }
}

/** Parse and validate a raw worker error report (object or JSON string). */
export function parseErrorReport(raw: unknown): ErrorReport {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    try {
      candidate = JSON.parse(raw);
    } catch (error) {
      throw new ErrorReportValidationError(
        `Invalid error report JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
        [],
      );
    }
  }
  const result = ErrorReportSchema.safeParse(candidate);
  if (!result.success) {
    const issues: ErrorReportValidationIssue[] = result.error.issues.map(
      (issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }),
    );
    throw new ErrorReportValidationError(
      `Invalid error report: ${issues
        .map((issue) => `${issue.path || '(root)'}: ${issue.message}`)
        .join('; ')}`,
      issues,
    );
  }
  return result.data;
}

/**
 * Host-owned redirect limit check per `(run_id, signature_hash)`.
 * Because the function name is easy to invert, explicit contract:
 * `true` means the redirect limit has been REACHED OR EXCEEDED
 * (`redirectCount >= config.max_scope_redirects`) and callers must park the
 * error in `human_queue`; `false` means one more redirect is allowed.
 */
export function checkRedirectLimit(
  redirectCount: number,
  config: ErrorRecoveryConfig,
): boolean {
  return redirectCount >= config.max_scope_redirects;
}
