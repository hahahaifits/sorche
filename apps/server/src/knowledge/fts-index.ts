/**
 * SQLite FTS5 mirror over `knowledge/errors/**` JSON files.
 *
 * Disposable search index: JSON files remain the source of truth. The DB uses
 * WAL, busy_timeout=5000, synchronous=NORMAL. Search results are re-read from
 * canonical JSON and filtered strictly by `error_type`; stale entries are
 * never returned. `gate_cmd` matches are preferred in ordering.
 */

import { Database } from 'bun:sqlite';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { dirname, posix } from 'node:path';
import { resolveContainedPath } from '../shared/safe-path';
import type {
  ErrorPlaybookEntry,
  FtsQuery,
  FtsSearch,
  ResolvedPlaybookHit,
} from './error-playbook';

const FTS_TABLE = 'error_fts';

function ensureDatabasePragmas(db: Database): void {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA synchronous = NORMAL;');
}

function ensureFtsSchema(db: Database): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS ${FTS_TABLE} USING fts5(
      signature_hash UNINDEXED,
      error_type,
      normalized_message,
      gate_cmd,
      origin_file UNINDEXED
    );
  `);
}

function createSchema(db: Database): void {
  db.exec(`DROP TABLE IF EXISTS ${FTS_TABLE};`);
  ensureFtsSchema(db);
}

function isPlaybookEntry(value: unknown): value is ErrorPlaybookEntry {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ErrorPlaybookEntry>;
  return (
    typeof candidate.signature_hash === 'string' &&
    typeof candidate.origin_file === 'string' &&
    typeof candidate.error_type === 'string' &&
    typeof candidate.normalized_message === 'string' &&
    typeof candidate.gate_cmd === 'string'
  );
}

function moduleStem(repoRelativeFile: string): string {
  const normalized = repoRelativeFile.replace(/\\/g, '/');
  const slashIndex = normalized.lastIndexOf('/');
  const directory = slashIndex >= 0 ? normalized.slice(0, slashIndex) : '';
  const base = slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
  const dotIndex = base.lastIndexOf('.');
  const stem = dotIndex > 0 ? base.slice(0, dotIndex) : base;
  return directory ? `${directory}/${stem}` : stem;
}

function walkErrorFiles(
  workspaceRoot: string,
  absoluteDir: string,
  relativeDir: string,
): string[] {
  const results: string[] = [];
  let entries;
  try {
    entries = readdirSync(absoluteDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const relativePath = relativeDir
      ? `${relativeDir}/${entry.name}`
      : entry.name;
    const absolutePath = `${absoluteDir}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(
        ...walkErrorFiles(workspaceRoot, absolutePath, relativePath),
      );
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.json') &&
      entry.name !== '_refs.json'
    ) {
      try {
        resolveContainedPath(workspaceRoot, relativePath);
      } catch {
        continue;
      }
      results.push(relativePath);
    }
  }
  return results;
}

function loadEntriesFromDisk(workspaceRoot: string): ErrorPlaybookEntry[] {
  const errorsRelative = posix.join('knowledge', 'errors');
  let errorsDir: string;
  try {
    errorsDir = resolveContainedPath(workspaceRoot, errorsRelative);
  } catch {
    return [];
  }
  if (!existsSync(errorsDir)) return [];
  const files = walkErrorFiles(workspaceRoot, errorsDir, errorsRelative);
  const entries: ErrorPlaybookEntry[] = [];
  for (const relativePath of files) {
    try {
      const absolutePath = resolveContainedPath(
        workspaceRoot,
        relativePath,
        { mustExist: true },
      );
      const parsed = JSON.parse(
        readFileSync(absolutePath, 'utf8'),
      ) as unknown;
      if (isPlaybookEntry(parsed)) entries.push(parsed);
    } catch {
      // skip malformed or unsafe files
    }
  }
  return entries;
}

function prepareDatabase(dbPath: string): Database {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath, { create: true });
  ensureDatabasePragmas(db);
  ensureFtsSchema(db);
  return db;
}

/** Rebuild the disposable FTS5 index from canonical error JSON files. */
export function rebuildErrorFtsIndex(
  workspaceRoot: string,
  dbPath: string,
): number {
  const entries = loadEntriesFromDisk(workspaceRoot);
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath, { create: true });
  try {
    ensureDatabasePragmas(db);
    createSchema(db);
    const insert = db.prepare(`
      INSERT INTO ${FTS_TABLE}
        (signature_hash, error_type, normalized_message, gate_cmd, origin_file)
      VALUES (?, ?, ?, ?, ?)
    `);
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const entry of entries) {
        insert.run(
          entry.signature_hash,
          entry.error_type,
          entry.normalized_message,
          entry.gate_cmd,
          entry.origin_file,
        );
      }
      db.exec('COMMIT;');
    } catch (error) {
      db.exec('ROLLBACK;');
      throw error;
    }
    return entries.length;
  } finally {
    db.close();
  }
}

/** Upsert one canonical entry row into the disposable index. */
export function upsertErrorFtsEntry(
  entry: ErrorPlaybookEntry,
  dbPath: string,
): void {
  const db = prepareDatabase(dbPath);
  try {
    db.exec('BEGIN;');
    try {
      db.prepare(`DELETE FROM ${FTS_TABLE} WHERE signature_hash = ?`).run(
        entry.signature_hash,
      );
      db.prepare(
        `
        INSERT INTO ${FTS_TABLE}
          (signature_hash, error_type, normalized_message, gate_cmd, origin_file)
        VALUES (?, ?, ?, ?, ?)
      `,
      ).run(
        entry.signature_hash,
        entry.error_type,
        entry.normalized_message,
        entry.gate_cmd,
        entry.origin_file,
      );
      db.exec('COMMIT;');
    } catch (error) {
      db.exec('ROLLBACK;');
      throw error;
    }
  } finally {
    db.close();
  }
}

function queryTokensFromMatchKey(matchKey: string, errorType: string): string[] {
  const prefix = `${errorType}:`;
  const message = matchKey.startsWith(prefix)
    ? matchKey.slice(prefix.length)
    : matchKey;
  return (message.match(/[A-Za-z0-9_]+/g) ?? []).filter(
    (token) => token.length > 0,
  );
}

function entryPathForRow(
  originFile: string,
  signatureHash: string,
): string {
  return posix.join(
    'knowledge',
    'errors',
    moduleStem(originFile),
    `${signatureHash}.json`,
  );
}

/** Create a synchronous FTS5-backed `FtsSearch` bound to a workspace index. */
export function createErrorFtsSearch(
  workspaceRoot: string,
  dbPath: string,
): FtsSearch {
  return (query: FtsQuery): ResolvedPlaybookHit[] => {
    if (query.limit <= 0) return [];
    if (!existsSync(dbPath)) return [];
    const tokens = queryTokensFromMatchKey(query.matchKey, query.errorType);
    if (tokens.length === 0) return [];
    const matchExpression = tokens
      .map((token) => `"${token.replace(/"/g, '')}"`)
      .join(' OR ');
    const rowsLimit = Math.max(query.limit * 10, 20);
    let db: Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true });
      db.exec('PRAGMA busy_timeout = 5000;');
      const rows = db
        .query(
          `
          SELECT signature_hash, origin_file, gate_cmd, bm25(${FTS_TABLE}) AS score
          FROM ${FTS_TABLE}
          WHERE ${FTS_TABLE} MATCH ?
            AND error_type = ?
          ORDER BY (gate_cmd = ?) DESC, score ASC
          LIMIT ?
        `,
        )
        .all(
          matchExpression,
          query.errorType,
          query.gateCmd,
          rowsLimit,
        ) as Array<{
        signature_hash: string;
        origin_file: string;
        gate_cmd: string;
        score: number;
      }>;

      const hits: ResolvedPlaybookHit[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        if (seen.has(row.signature_hash)) continue;
        const relativePath = entryPathForRow(
          row.origin_file,
          row.signature_hash,
        );
        let absolutePath: string;
        try {
          absolutePath = resolveContainedPath(workspaceRoot, relativePath, {
            mustExist: true,
          });
        } catch {
          continue;
        }
        let entry: unknown;
        try {
          entry = JSON.parse(readFileSync(absolutePath, 'utf8'));
        } catch {
          continue;
        }
        if (!isPlaybookEntry(entry)) continue;
        if (entry.status === 'stale') continue;
        if (entry.error_type !== query.errorType) continue;
        if (seen.has(entry.signature_hash)) continue;
        seen.add(entry.signature_hash);
        hits.push({ entry, via_ref: false });
        if (hits.length >= query.limit) break;
      }
      return hits;
    } catch {
      return [];
    } finally {
      db?.close();
    }
  };
}
