/**
 * PROGRESS.md Sync (v1.6)
 *
 * Deterministic read/write of the active working state:
 *  - one active section (`=ACT`), with `=DONE`, `=TODO`, `=BLK` markers;
 *  - a machine-synced Resume Pointer (run, worktree, commit, last gate, active
 *    cluster/registry/error refs, extension queue ids, next atomic action,
 *    read budget);
 *  - archive old `=DONE` details down to 1-2 lines when they complete, keeping
 *    full detail in `workspace/runs/<run_id>/events.jsonl` and Git history.
 *
 * Ringkasan matching handles heading prefix normalization: `Bagian N: <title>`
 * and `N: <title>` refer to the same section, so the Ringkasan active label
 * must match the `=ACT` heading after stripping/normalizing the optional
 * `Bagian ` prefix.
 *
 * Write ownership split: this module owns the Resume Pointer, markers, and gate
 * status; the AI only writes session notes and Temuan lines.
 *
 * Under `bwrap`, `docs/PROGRESS.md` is RO inside worker shells. The host
 * applies `Session notes` / `Temuan` from structured worker outputs; workers
 * never write PROGRESS.md directly.
 */

import type { StatusMarker } from './governance-loader';

export interface ProgressSection {
  /** Heading text without the trailing marker, e.g. `Bagian 2: Governance Layer (v1.6)` or `2: ...`. */
  title: string;
  status: StatusMarker;
  /** Raw body lines (checklists, notes, findings). */
  body: string[];
}

/** Sentinels `—` and `tidak ada` in `Gate terakhir` decode to `NOT_RUN`. */
export interface LastGate {
  result: 'PASS' | 'FAIL' | 'NOT_RUN';
  exitCode?: number;
  command?: string;
  retryCount: number;
  maxRetry: number;
}

export interface ResumePointer {
  /**
   * Run identifier, e.g. `run-042` (optional for legacy docs). Sentinels `—`
   * and `tidak ada` in the `Run:` line mean unset; writer emits `—`.
   */
  runId?: string;
  executionMode: 'sequential' | 'branch';
  /** Worktree id or path, e.g. `worktrees/run-042`. */
  worktree: string;
  lastCommit: string;
  /** `—` / `tidak ada` sentinels in `Gate terakhir` decode to `NOT_RUN`. */
  lastGate: LastGate;
  activeCluster?: { name: string; registryRef: string };
  activeErrorRefs: string[];
  extensionQueueIds: string[];
  nextAtomicAction: string;
  readBudget: string[];
}

export interface ProgressDocument {
  title: string;
  /** Raw legend line/block preserved verbatim across parse/write. */
  legend: string;
  summary: {
    activeSection?: string;
    updatedAt: string;
    blocked: string[];
    blockedGates: string[];
  };
  pointer: ResumePointer;
  /** Raw body of `## Keputusan terkunci (taktis)` preserved verbatim. */
  lockedDecisions: string;
  /** Raw body of `## Temuan` preserved verbatim. */
  findings: string;
  /**
   * Section bodies are kept verbatim (including bullet vs table formatting)
   * so parse/write round-trips do not rewrite locked decisions or findings.
   */
  sections: ProgressSection[];
}

export interface ParsedProgress {
  document: ProgressDocument;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  activeCount: number;
}

/** Parse PROGRESS.md into a structured document without losing user notes. */
export function parseProgress(_markdown: string): ParsedProgress {
  throw new Error('progress-sync: not implemented');
}

/**
 * Enforce exactly one `=ACT` and consistency with Ringkasan + Resume Pointer.
 * Heading prefix normalization applies when comparing the Ringkasan active
 * label with section headings (`Bagian 2: ...` ≡ `2: ...`).
 * Also checks structural Resume Pointer invariants, including non-empty
 * `worktree`, `retryCount <= maxRetry`, and sentinel decoding for `Run:` and
 * `Gate terakhir` (`—` / `tidak ada`).
 */
export function validateProgress(
  _document: ProgressDocument,
): ValidationResult {
  throw new Error('progress-sync: not implemented');
}

/** Update the Resume Pointer block deterministically after each engine step. */
export function writeResumePointer(
  _markdown: string,
  _pointer: Partial<ResumePointer>,
): string {
  throw new Error('progress-sync: not implemented');
}

/**
 * Move the single `=ACT` marker (and update Ringkasan accordingly). Synchronous;
 * title prefix normalization treats `Bagian N:` and `N:` as equivalent.
 */
export function setSectionStatus(
  _markdown: string,
  _sectionTitle: string,
  _status: StatusMarker,
): string {
  throw new Error('progress-sync: not implemented');
}

/** Compress completed `=DONE` section details to 1-2 lines when archiving. */
export function archiveDoneDetails(_markdown: string): string {
  throw new Error('progress-sync: not implemented');
}

/** Content injected into the AI context: Ringkasan + `=ACT` section only. */
export function renderActiveContext(_markdown: string): string {
  throw new Error('progress-sync: not implemented');
}
