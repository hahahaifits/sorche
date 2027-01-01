/**
 * Gate runner (Stage 4B Lane 1).
 *
 * Runs host-side OUTSIDE worker `bwrap` shell with full worktree read access.
 * Enforces protected path locks, executes `gateCmd` with an isolated env,
 * validates doc refs when enabled, and guards frozen public API signatures.
 */

import {
  validateDocRefs,
  type DocRefIssue,
  type DocsConfig,
} from '../bootstrap/doc-ref-validator';
import {
  extractPublicSymbols,
  type SymbolEntry,
} from '../knowledge/symbol-registry';
import { isPathDenied } from '../sandbox/path-policy';
import {
  listChangedFiles,
  rollbackWorktree,
} from '../sandbox/worktree';

export interface GateOptions {
  worktreePath: string;
  gateCmd: string;
  projectRoot?: string;
  role?: string;
  deniedPaths?: string[];
  baseRef?: string;
  timeoutMs?: number;
  lanePort?: string | number;
  tmpdir?: string;
  env?: Record<string, string>;
  docsConfig?: DocsConfig;
  docEntryFiles?: string[];
  frozenPublicApiModules?: string[];
  frozenBaselineSymbols?:
    | SymbolEntry[]
    | Record<string, SymbolEntry[]>;
  rollbackOnViolation?: boolean;
}

export interface ApiBreakingChange {
  kind: 'removed' | 'signature_changed';
  module: string;
  symbolId: string;
  baselineSignature?: string;
  currentSignature?: string;
}

export interface GateResult {
  passed: boolean;
  exitCode: number | null;
  command: string;
  stdout: string;
  stderr: string;
  violatedPaths: string[];
  docRefIssues: DocRefIssue[];
  apiBreakingChanges: ApiBreakingChange[];
  durationMs: number;
  reason?: string;
  timedOut?: boolean;
  rolledBack?: boolean;
}

const OUTPUT_CAP_BYTES = 64 * 1024;

async function readStreamCapped(
  stream: ReadableStream<Uint8Array> | null | undefined,
): Promise<string> {
  if (!stream) return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = '';
  let stored = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (stored < OUTPUT_CAP_BYTES) {
        const remaining = OUTPUT_CAP_BYTES - stored;
        const slice = value.subarray(0, remaining);
        output += decoder.decode(slice, { stream: true });
        stored += slice.byteLength;
        if (slice.byteLength < value.byteLength) truncated = true;
      } else {
        truncated = true;
      }
    }
    output += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return truncated ? `${output}\n...[truncated]` : output;
}

function buildGateEnv(options: GateOptions): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    TERM: 'dumb',
    LANG: 'C.UTF-8',
  };
  const lanePort = options.lanePort ?? options.env?.SORCHE_LANE_PORT;
  if (lanePort !== undefined && lanePort !== null) {
    const portText = String(lanePort).trim();
    if (/^\d+$/.test(portText)) {
      const port = Number(portText);
      if (port >= 1024 && port <= 65535) {
        env.SORCHE_LANE_PORT = String(port);
      }
    }
  }
  const tmpdir = options.tmpdir ?? options.env?.TMPDIR;
  if (typeof tmpdir === 'string' && tmpdir.trim() !== '') {
    env.TMPDIR = tmpdir.trim();
  }
  return env;
}

function normalizeSymbolSignature(signature: string): string {
  return signature.replace(/\s+/g, ' ').trim();
}

function symbolNameFromId(id: string): string {
  const dot = id.indexOf('.');
  return dot >= 0 ? id.slice(dot + 1) : id;
}

function normalizeBaseline(
  baseline: GateOptions['frozenBaselineSymbols'],
): Map<string, SymbolEntry[]> {
  const map = new Map<string, SymbolEntry[]>();
  if (!baseline) return map;
  if (Array.isArray(baseline)) {
    for (const symbol of baseline) {
      const list = map.get(symbol.module) ?? [];
      list.push(symbol);
      map.set(symbol.module, list);
    }
    return map;
  }
  for (const [modulePath, symbols] of Object.entries(baseline)) {
    map.set(modulePath, symbols);
  }
  return map;
}

export async function runGate(options: GateOptions): Promise<GateResult> {
  const startedAt = Date.now();
  const denied = [...(options.deniedPaths ?? [])];
  if (options.role === 'executor') denied.push('tests/**');
  const changed = await listChangedFiles(
    options.worktreePath,
    options.baseRef,
  );
  const violatedPaths = changed.filter((file) =>
    isPathDenied(file, denied),
  );
  if (violatedPaths.length > 0) {
    let rolledBack = false;
    if (options.rollbackOnViolation === true) {
      await rollbackWorktree(options.worktreePath, options.baseRef ?? 'HEAD');
      rolledBack = true;
    }
    return {
      passed: false,
      exitCode: null,
      command: options.gateCmd,
      stdout: '',
      stderr: '',
      violatedPaths,
      docRefIssues: [],
      apiBreakingChanges: [],
      durationMs: Date.now() - startedAt,
      reason: 'protected_path_violation',
      rolledBack,
    };
  }

  if (
    Array.isArray(options.frozenPublicApiModules) &&
    options.frozenPublicApiModules.length > 0 &&
    options.frozenBaselineSymbols == null
  ) {
    return {
      passed: false,
      exitCode: null,
      command: options.gateCmd,
      stdout: '',
      stderr: '',
      violatedPaths: [],
      docRefIssues: [],
      apiBreakingChanges: [],
      durationMs: Date.now() - startedAt,
      reason: 'frozen_baseline_missing',
    };
  }

  const gateEnv = buildGateEnv(options);
  const timeoutMs = options.timeoutMs ?? 30_000;
  let timedOut = false;
  let exitCode: number | null = 0;
  let stdout = '';
  let stderr = '';
  try {
    const proc = Bun.spawn(['/usr/bin/sh', '-c', options.gateCmd], {
      cwd: options.worktreePath,
      env: gateEnv,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: true,
    });
    const pid = proc.pid;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // ignore
        }
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, timeoutMs);
    }
    try {
      const stdoutPromise = readStreamCapped(
        proc.stdout as ReadableStream<Uint8Array> | null | undefined,
      );
      const stderrPromise = readStreamCapped(
        proc.stderr as ReadableStream<Uint8Array> | null | undefined,
      );
      const finalExit = await proc.exited;
      [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
      exitCode = timedOut ? 124 : (proc.exitCode ?? finalExit ?? null);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  } catch (error) {
    return {
      passed: false,
      exitCode: null,
      command: options.gateCmd,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      violatedPaths: [],
      docRefIssues: [],
      apiBreakingChanges: [],
      durationMs: Date.now() - startedAt,
      reason: 'gate_spawn_failed',
    };
  }

  let docRefIssues: DocRefIssue[] = [];
  if (options.docsConfig?.validate_ref_links_in_gate === true) {
    const entries =
      options.docEntryFiles && options.docEntryFiles.length > 0
        ? options.docEntryFiles
        : [options.docsConfig.index_path];
    try {
      const docResult = await validateDocRefs(
        options.projectRoot ?? options.worktreePath,
        options.docsConfig,
        entries,
      );
      docRefIssues = docResult.issues;
    } catch (error) {
      docRefIssues = [
        {
          severity: 'error',
          code: 'doc_validation_error',
          message: error instanceof Error ? error.message : String(error),
          sourceFile: options.docsConfig.index_path,
        },
      ];
    }
  }

  const apiBreakingChanges: ApiBreakingChange[] = [];
  if (options.frozenBaselineSymbols) {
    const baselineMap = normalizeBaseline(options.frozenBaselineSymbols);
    const modules =
      options.frozenPublicApiModules ??
      Array.from(baselineMap.keys());
    for (const modulePath of modules) {
      const baseline = baselineMap.get(modulePath) ?? [];
      let current: SymbolEntry[] = [];
      try {
        current = await extractPublicSymbols(
          options.worktreePath,
          modulePath,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (baseline.length > 0) {
          for (const baselineSymbol of baseline) {
            apiBreakingChanges.push({
              kind: 'removed',
              module: modulePath,
              symbolId: baselineSymbol.id,
              baselineSignature: baselineSymbol.signature,
              currentSignature: message,
            });
          }
        } else {
          apiBreakingChanges.push({
            kind: 'removed',
            module: modulePath,
            symbolId: '<module>',
            baselineSignature: undefined,
            currentSignature: message,
          });
        }
        continue;
      }
      const currentById = new Map(current.map((symbol) => [symbol.id, symbol]));
      const currentByName = new Map(
        current.map((symbol) => [symbolNameFromId(symbol.id), symbol]),
      );
      for (const baselineSymbol of baseline) {
        const match =
          currentById.get(baselineSymbol.id) ??
          currentByName.get(symbolNameFromId(baselineSymbol.id));
        if (!match) {
          apiBreakingChanges.push({
            kind: 'removed',
            module: modulePath,
            symbolId: baselineSymbol.id,
            baselineSignature: baselineSymbol.signature,
          });
          continue;
        }
        if (
          normalizeSymbolSignature(match.signature) !==
          normalizeSymbolSignature(baselineSymbol.signature)
        ) {
          apiBreakingChanges.push({
            kind: 'signature_changed',
            module: modulePath,
            symbolId: baselineSymbol.id,
            baselineSignature: baselineSymbol.signature,
            currentSignature: match.signature,
          });
        }
      }
    }
  }

  const docErrors = docRefIssues.filter(
    (issue) => issue.severity === 'error',
  );
  const passed =
    !timedOut &&
    exitCode === 0 &&
    docErrors.length === 0 &&
    apiBreakingChanges.length === 0;
  let reason: string | undefined;
  if (!passed) {
    if (timedOut) reason = 'gate_timeout';
    else if (exitCode !== 0) reason = 'gate_command_failed';
    else if (docErrors.length > 0) reason = 'doc_ref_validation_failed';
    else if (apiBreakingChanges.length > 0)
      reason = 'frozen_public_api_violation';
  }
  return {
    passed,
    exitCode,
    command: options.gateCmd,
    stdout,
    stderr,
    violatedPaths: [],
    docRefIssues,
    apiBreakingChanges,
    durationMs: Date.now() - startedAt,
    ...(reason !== undefined ? { reason } : {}),
    timedOut,
  };
}
