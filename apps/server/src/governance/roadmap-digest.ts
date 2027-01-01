/**
 * ROADMAP.md Digest (v1.6)
 *
 * Maintains the append-only `§11 Log Penting & Evaluasi Rencana` table in the
 * user-owned ROADMAP.md. ROADMAP.md itself is never injected into routine AI
 * context; only this append-only log is written, and only on configured digest
 * triggers (`flow.json` → `governance.roadmap.digest_triggers`):
 *  - stage transition (`=DONE`, gate drift, `=BLK`);
 *  - model escalation reaching N attempts / repeated failure;
 *  - cross-gate extension request or breaking request on frozen public API;
 *  - error entry marked `stale` or `fail_after_reuse_count` rising;
 *  - cost/token budget drift or sharp cache-hit-ratio drop
 *    (`governance.roadmap.cache_drop_floor`, default 0.85);
 *  - bootstrap signoff needed (`bootstrap_signoff_needed`) or per-error
 *    scope redirect limit reached (`scope_redirect_limit`).
 *
 * Section targeting: match the heading by prefix against
 * `## 11. Log Penting & Evaluasi Rencana` (allowing a trailing suffix such as
 * `(append-only, otomatis)`), never by hardcoded line number.
 */

import type { DigestTrigger } from './governance-loader';

export type RoadmapStageStatus = 'ON_TRACK' | 'DRIFT' | '=DONE' | '=BLK';

export interface DigestRow {
  /** ISO date, e.g. `2027-01-02`. */
  date: string;
  /** Run/ref identifier, e.g. `run-042`. */
  ref: string;
  /** Stage id, e.g. `T1`. */
  stage: string;
  status: RoadmapStageStatus;
  planVsActual: string;
  blocker: string;
  handling: string;
  improvement: string;
}

export interface DigestEvent {
  trigger: DigestTrigger;
  row: DigestRow;
}

export interface DigestWatermark {
  /** Last processed line/digest marker, used by the FTS5 watermark index. */
  lastRef?: string;
  lastDate?: string;
}

const DIGEST_HEADING = '## 11. Log Penting & Evaluasi Rencana';

/**
 * Append one markdown table row to §11 without modifying earlier content.
 * Locates the table by heading prefix match against `DIGEST_HEADING` (a
 * trailing suffix in the document heading is allowed). Synchronous; returns
 * the updated markdown.
 */
export function appendDigestRow(
  _markdown: string,
  _row: DigestRow,
): string {
  throw new Error('roadmap-digest: not implemented');
}

/**
 * Format a row as a GFM table row matching the 6-column §11 header. Escapes
 * `|` as `\|` and collapses newlines to spaces so the table stays intact.
 */
export function formatDigestRow(_row: DigestRow): string {
  throw new Error('roadmap-digest: not implemented');
}

/** Decide whether an engine event should trigger a digest append. */
export function shouldAppendDigest(
  _trigger: DigestTrigger,
  _enabledTriggers: DigestTrigger[],
): boolean {
  throw new Error('roadmap-digest: not implemented');
}

/**
 * Heuristic, deterministic improvement suggestions (no LLM): e.g. promote a
 * recurring error to a rule when cache hit drops, split a registry on
 * `split_recommended`, audit a frozen contract on cross-gate requests.
 */
export function suggestImprovement(_event: DigestEvent): string | null {
  throw new Error('roadmap-digest: not implemented');
}

/** Read the persisted watermark so duplicate rows are never appended. */
export function readWatermark(_projectRoot: string): Promise<DigestWatermark> {
  throw new Error('roadmap-digest: not implemented');
}

/** Persist the digest watermark (async, consistent with readWatermark). */
export function writeWatermark(
  _projectRoot: string,
  _watermark: DigestWatermark,
): Promise<void> {
  throw new Error('roadmap-digest: not implemented');
}

export { DIGEST_HEADING };
