/**
 * ROADMAP.md Digest (v1.6 / v1.7)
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

import { Database } from 'bun:sqlite';
import {
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import {
  dirname,
  isAbsolute,
  resolve,
} from 'node:path';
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

function sanitizeCell(value: string): string {
  return value
    .replace(/(?:\r?\n)+/g, ' ')
    .trim()
    .replace(/(?<!\\)\|/g, '\\|');
}

/**
 * Append one markdown table row to §11 without modifying earlier content.
 * Locates the table by heading prefix match against `DIGEST_HEADING` (a
 * trailing suffix in the document heading is allowed). Synchronous; returns
 * the updated markdown. Re-appending an identical formatted row is a no-op.
 */
export function appendDigestRow(markdown: string, row: DigestRow): string {
  const lines = markdown.split('\n');
  const headingIndex = lines.findIndex((line) =>
    line.trimStart().startsWith(DIGEST_HEADING),
  );
  if (headingIndex < 0) {
    throw new Error(`Digest heading not found: ${DIGEST_HEADING}`);
  }
  let tableStart = -1;
  for (let i = headingIndex + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().startsWith('|')) {
      tableStart = i;
      break;
    }
    if (/^#{1,2}\s+/.test(line)) break;
  }
  if (tableStart < 0) {
    throw new Error('Digest table not found under §11 heading');
  }
  let lastRow = tableStart;
  for (let i = tableStart + 1; i < lines.length; i++) {
    if (!lines[i]!.trim().startsWith('|')) break;
    lastRow = i;
  }
  const formatted = formatDigestRow(row);
  for (let i = tableStart; i <= lastRow; i++) {
    if (lines[i]!.trim() === formatted) return markdown;
  }
  lines.splice(lastRow + 1, 0, formatted);
  return lines.join('\n');
}

/**
 * Format a row as a GFM table row matching the 6-column §11 header. Escapes
 * `|` as `\|` and collapses newlines to spaces so the table stays intact.
 */
export function formatDigestRow(row: DigestRow): string {
  const cells = [
    `${row.date} (\`${row.ref}\`)`,
    `**${row.stage}** · \`${row.status}\``,
    row.planVsActual,
    row.blocker,
    row.handling,
    row.improvement,
  ].map(sanitizeCell);
  return `| ${cells.join(' | ')} |`;
}

/** Decide whether an engine event should trigger a digest append. */
export function shouldAppendDigest(
  trigger: DigestTrigger,
  enabledTriggers: DigestTrigger[],
): boolean {
  return enabledTriggers.includes(trigger);
}

/**
 * Heuristic, deterministic improvement suggestions (no LLM): e.g. promote a
 * recurring error to a rule when cache hit drops, split a registry on
 * `split_recommended`, audit a frozen contract on cross-gate requests.
 */
export function suggestImprovement(event: DigestEvent): string | null {
  switch (event.trigger) {
    case 'cache_drop_threshold':
      return 'Check for static-prefix mutation (skills/PROGRESS) or excessive model switching to restore prompt cache hits.';
    case 'cross_gate_request':
      return 'Review the contract for a backward-compatible overload or plan a minor/major semver bump.';
    case 'error_marked_stale':
      return 'Audit the stale error playbook entry and update it or promote the invariant into node AGENTS or a skill.';
    case 'scope_redirect_limit':
      return 'Decompose the module boundary or review module_groups and the entry_node recovery plan.';
    case 'bootstrap_signoff_needed':
      return 'Confirm module_groups, path_lock, and frozen_public_api before enabling Executor.';
    case 'model_escalation':
      return 'Inspect retry logs for missing context/registry entries or promote the recurring failure to a rule.';
    case 'budget_breach':
      return 'Tighten read_budget or review model pinning and the step cap to control spend.';
    default:
      return null;
  }
}

function resolveDefaultDbPath(projectRoot: string): string {
  const rootAbs = resolve(projectRoot);
  const candidates = [
    resolve(rootAbs, '.sorche/flow.json'),
    resolve(rootAbs, 'workspace/flows/flow.json'),
  ].filter((candidate) => existsSync(candidate));
  if (candidates.length === 0) {
    throw new Error('flow.json not found for digest watermark DB resolution');
  }
  if (candidates.length > 1) {
    throw new Error(
      'Multiple flow.json files found for digest watermark DB resolution',
    );
  }
  const raw = readFileSync(candidates[0]!, 'utf8');
  const flow = JSON.parse(raw) as {
    bootstrap?: { layout_mode?: unknown; sorche_dir?: unknown };
  };
  const bootstrap = flow.bootstrap;
  if (!bootstrap || typeof bootstrap !== 'object') {
    throw new Error('flow.json is missing bootstrap config');
  }
  if (bootstrap.layout_mode === 'custom_layout') {
    return resolve(rootAbs, 'sorche.db');
  }
  if (
    bootstrap.layout_mode === 'default_v1.7' ||
    bootstrap.layout_mode === 'default_v1.8'
  ) {
    const sorcheDir =
      typeof bootstrap.sorche_dir === 'string' && bootstrap.sorche_dir !== ''
        ? bootstrap.sorche_dir
        : '.sorche';
    return resolve(rootAbs, sorcheDir, 'sorche.db');
  }
  throw new Error(
    `Unsupported bootstrap.layout_mode: ${String(bootstrap.layout_mode)}`,
  );
}

function resolveDbPath(projectRoot: string, dbPath?: string): string {
  if (dbPath !== undefined) {
    return isAbsolute(dbPath) ? dbPath : resolve(projectRoot, dbPath);
  }
  return resolveDefaultDbPath(projectRoot);
}

export function openWatermarkDatabase(
  dbPath: string,
  createIfMissing: boolean,
): Database | null {
  if (!createIfMissing && !existsSync(dbPath)) return null;
  if (createIfMissing) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath, { create: true });
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS digest_watermark (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_ref TEXT,
        last_date TEXT,
        updated_at TEXT
      );
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Read the persisted watermark so duplicate rows are never appended. */
export async function readWatermark(
  projectRoot: string,
  dbPath?: string,
): Promise<DigestWatermark> {
  const resolvedDbPath = resolveDbPath(projectRoot, dbPath);
  const db = openWatermarkDatabase(resolvedDbPath, false);
  if (!db) return {};
  try {
    const row = db
      .query(
        'SELECT last_ref, last_date FROM digest_watermark WHERE id = 1',
      )
      .get() as
      | { last_ref: string | null; last_date: string | null }
      | null
      | undefined;
    if (!row) return {};
    const watermark: DigestWatermark = {};
    if (row.last_ref !== null && row.last_ref !== undefined) {
      watermark.lastRef = row.last_ref;
    }
    if (row.last_date !== null && row.last_date !== undefined) {
      watermark.lastDate = row.last_date;
    }
    return watermark;
  } finally {
    db.close();
  }
}

/** Persist the digest watermark (async, consistent with readWatermark). */
export async function writeWatermark(
  projectRoot: string,
  watermark: DigestWatermark,
  dbPath?: string,
): Promise<void> {
  const resolvedDbPath = resolveDbPath(projectRoot, dbPath);
  const db = openWatermarkDatabase(resolvedDbPath, true);
  if (!db) return;
  try {
    db.prepare(
      `
      INSERT INTO digest_watermark (id, last_ref, last_date, updated_at)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        last_ref = excluded.last_ref,
        last_date = excluded.last_date,
        updated_at = excluded.updated_at
    `,
    ).run(
      watermark.lastRef ?? null,
      watermark.lastDate ?? null,
      new Date().toISOString(),
    );
  } finally {
    db.close();
  }
}

export { DIGEST_HEADING };
