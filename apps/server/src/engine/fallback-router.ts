/**
 * Fallback Router (Stage 4B Lane 1, v1.7/v1.8)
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
 *    beyond `max_scope_redirects` into `human_queue` (`=BLK`).
 */

import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  lookupIndexRefs,
  type DocRef,
  type DocsConfig,
} from '../bootstrap/doc-ref-validator';
import {
  lookupPlaybook,
  type FtsSearch,
  type ResolvedPlaybookHit,
} from '../knowledge/error-playbook';
import {
  findCrossClusterImports,
  type CrossClusterImport,
  type ModuleGroupConfig,
} from '../knowledge/symbol-registry';
import { isPathDenied } from '../sandbox/path-policy';
import { resolveContainedPath } from '../shared/safe-path';
import {
  checkRedirectLimit,
  type ErrorRecoveryConfig,
  type ErrorReport,
} from './error-report';

export type FallbackStep =
  | 'docs_ref_lookup'
  | 'ast_import_trace'
  | 'fts5_error_search'
  | 'human_queue';

export interface ParsedOriginPath {
  filePath: string;
  line?: number;
}

export interface AstTraceEdge extends CrossClusterImport {
  depth: number;
}

export type RecoveryRouteDecision =
  | {
      kind: 'dispatch_entry_node';
      entryNode: string;
      report: ErrorReport;
      sourceSlice: string | null;
      docRefs: DocRef[];
      playbookHits: ResolvedPlaybookHit[];
      astTrace: AstTraceEdge[];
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
  /** Alias accepted by some callers for `config`. */
  errorRecovery?: ErrorRecoveryConfig;
  /** Host-owned redirect count for `(run_id, signature_hash)`, if known. */
  redirectCount?: number;
  /** Pre-fetched, already-filtered doc refs (no `[human-only]` entries). */
  docRefs?: DocRef[];
  /** Pre-fetched playbook hits (active entries only). */
  playbookHits?: ResolvedPlaybookHit[];
  docsConfig?: DocsConfig;
  docs?: DocsConfig;
  flow?: {
    docs?: DocsConfig;
    module_groups?: ModuleGroupConfig[];
    knowledge_limits?: { max_error_matches_injected?: number };
  };
  workspaceRoot?: string;
  groups?: ModuleGroupConfig[];
  searchFts?: FtsSearch;
  ftsSearch?: FtsSearch;
  maxErrorMatches?: number;
  gateCmd?: string;
  currentFile?: string;
  originFile?: string;
  sourceLine?: number;
  line?: number;
  targetCluster?: { cluster?: string; frozen_public_api?: boolean };
  frozenPublicApi?: boolean;
}

function humanQueue(
  report: ErrorReport,
  reason: string,
): RecoveryRouteDecision {
  return {
    kind: 'human_queue',
    status: '=BLK',
    reason,
    report,
  };
}

/**
 * Parse a repo-relative origin path, stripping optional trailing `:line` or
 * `:line:column` suffixes. Returns `null` for empty paths or `..` traversal.
 */
export function parseOriginPathWithLine(raw: string): ParsedOriginPath | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim().replace(/\\/g, '/');
  if (value === '') return null;
  let line: number | undefined;
  const suffixMatch =
    value.match(/^(.*):(\d+):\d+$/) ?? value.match(/^(.*):(\d+)$/);
  if (suffixMatch && suffixMatch[1]) {
    const candidateLine = Number(suffixMatch[2]);
    if (Number.isInteger(candidateLine) && candidateLine >= 1) {
      value = suffixMatch[1];
      line = candidateLine;
    }
  }
  while (value.startsWith('./')) value = value.slice(2);
  value = value.replace(/\/+$/, '');
  if (value === '' || value === '.') return null;
  if (value.split('/').includes('..')) return null;
  const normalized = posix.normalize(value);
  if (
    normalized === '' ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.split('/').includes('..')
  ) {
    return null;
  }
  return line !== undefined
    ? { filePath: normalized, line }
    : { filePath: normalized };
}

function normalizeModuleGroupPath(modulePath: string): string | null {
  return parseOriginPathWithLine(modulePath)?.filePath ?? null;
}

function reportTouchesFrozenCluster(
  report: ErrorReport,
  context: ErrorRecoveryRuntimeContext,
): boolean {
  const groups = context.groups ?? context.flow?.module_groups;
  if (context.targetCluster?.frozen_public_api === true) return true;
  if (context.frozenPublicApi === true) return true;
  const parsedOrigin = parseOriginPathWithLine(report.blocked_or_origin_path);
  if (!parsedOrigin) return false;
  const targetPath = parsedOrigin.filePath;
  if (!groups) return false;
  for (const group of groups) {
    if (group.frozen_public_api !== true) continue;
    for (const modulePath of group.modules) {
      const normalizedModule = normalizeModuleGroupPath(modulePath);
      if (!normalizedModule) continue;
      if (
        normalizedModule === targetPath ||
        targetPath.startsWith(`${normalizedModule}/`)
      ) {
        return true;
      }
    }
  }
  return false;
}

function findOriginCluster(
  groups: ModuleGroupConfig[],
  originFile: string,
): string | undefined {
  for (const group of groups) {
    for (const modulePath of group.modules) {
      const normalizedModule = normalizeModuleGroupPath(modulePath);
      if (!normalizedModule) continue;
      if (
        normalizedModule === originFile ||
        originFile.startsWith(`${normalizedModule}/`)
      ) {
        return group.cluster;
      }
    }
  }
  return undefined;
}

function collectBoundedAstTrace(
  edges: CrossClusterImport[],
  originFile: string | undefined,
  originCluster: string | undefined,
  maxDepth = 2,
): AstTraceEdge[] {
  const startNodes: string[] = [];
  if (originFile) startNodes.push(`file:${originFile}`);
  if (originCluster) startNodes.push(`cluster:${originCluster}`);
  if (startNodes.length === 0) return [];
  const visitedNodes = new Set<string>(startNodes);
  const visitedEdges = new Set<string>();
  const results: AstTraceEdge[] = [];
  const queue: Array<{ node: string; depth: number }> = startNodes.map(
    (node) => ({ node, depth: 0 }),
  );
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    for (const edge of edges) {
      const endpointTokens = [
        `file:${edge.from}`,
        `cluster:${edge.fromCluster}`,
        `file:${edge.to}`,
        `cluster:${edge.toCluster}`,
      ];
      if (!endpointTokens.includes(current.node)) continue;
      const edgeKey = `${edge.from}|${edge.to}|${edge.fromCluster}|${edge.toCluster}`;
      if (!visitedEdges.has(edgeKey)) {
        visitedEdges.add(edgeKey);
        results.push({ ...edge, depth: current.depth + 1 });
      }
      for (const token of endpointTokens) {
        if (!visitedNodes.has(token)) {
          visitedNodes.add(token);
          queue.push({ node: token, depth: current.depth + 1 });
        }
      }
    }
  }
  return results;
}

/**
 * Extract a bounded numbered source slice around `line`. Validates target
 * containment through `resolveContainedPath`; excluded/missing/unsafe paths
 * return `null` without reading file contents.
 */
export async function extractSourceSlice(
  projectRoot: string,
  targetPath: string,
  line: number,
  radius: number,
  excludeFiles: string[],
): Promise<string | null> {
  if (!targetPath || isPathDenied(targetPath, excludeFiles)) return null;
  let absolutePath: string;
  try {
    absolutePath = resolveContainedPath(projectRoot, targetPath, {
      mustExist: true,
    });
  } catch {
    return null;
  }
  const normalizedTarget = targetPath.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (isPathDenied(normalizedTarget, excludeFiles)) return null;
  if (isPathDenied(absolutePath, excludeFiles)) return null;
  let content: string;
  try {
    content = readFileSync(absolutePath, 'utf8');
  } catch {
    return null;
  }
  const lines = content.split(/\r?\n/);
  const total = lines.length;
  if (total === 0) return null;
  const safeLine = Number.isFinite(line) ? Math.trunc(line) : 1;
  const safeRadius = Number.isFinite(radius) ? Math.max(0, Math.trunc(radius)) : 0;
  const start = Math.max(1, safeLine - safeRadius);
  const end = Math.min(total, safeLine + safeRadius);
  if (start > end) return null;
  const slice: string[] = [];
  for (let index = start; index <= end; index++) {
    slice.push(`${index}: ${lines[index - 1] ?? ''}`);
  }
  return slice.join('\n');
}

function normalizeDocFilterKey(ref: DocRef): string {
  return `${ref.targetPath.replace(/\\/g, '/').replace(/^\.\/+/, '')}${
    ref.anchor ? `#${ref.anchor}` : ref.section !== undefined ? `#§${ref.section}` : ''
  }`;
}

function filterDocRefs(
  refs: DocRef[],
  excludeFiles: string[],
  humanOnlyTag: string,
): DocRef[] {
  const seen = new Set<string>();
  const result: DocRef[] = [];
  for (const ref of refs) {
    if (ref.humanOnly) continue;
    if (humanOnlyTag && ref.raw.includes(humanOnlyTag)) continue;
    const target = ref.targetPath.replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (isPathDenied(target, excludeFiles)) continue;
    const key = normalizeDocFilterKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
  }
  return result;
}

/** Resolve recovery for a report, or park it in `human_queue` (`=BLK`). */
export async function resolveErrorRecovery(
  report: ErrorReport,
  context: ErrorRecoveryRuntimeContext,
): Promise<RecoveryRouteDecision> {
  const config = context.config ?? context.errorRecovery;
  if (!config) {
    return humanQueue(report, 'missing_error_recovery_config');
  }
  if (report.reason === 'outside_repo_error') {
    return humanQueue(report, 'outside_repo_error');
  }
  if (checkRedirectLimit(context.redirectCount ?? 0, config)) {
    return humanQueue(report, 'redirect_limit_reached');
  }
  const parsedOrigin = parseOriginPathWithLine(
    report.blocked_or_origin_path,
  );
  const originFilePath = parsedOrigin?.filePath;
  if (
    (report.access_needed === 'write_fix' ||
      report.access_needed === 'contract_change') &&
    reportTouchesFrozenCluster(report, context)
  ) {
    return humanQueue(report, 'frozen_public_api');
  }
  const entryNode = config.entry_node;
  if (typeof entryNode !== 'string' || entryNode.trim() === '') {
    return humanQueue(report, 'missing_entry_node');
  }

  const excludeFiles = config.context_fetch.exclude_files ?? [];
  const steps = config.fallback_router.steps ?? [];
  const docsConfig =
    context.docsConfig ?? context.docs ?? context.flow?.docs;
  const humanOnlyTag = docsConfig?.human_only_tag ?? '[human-only]';

  const docRefs: DocRef[] = [];
  if (context.docRefs) docRefs.push(...context.docRefs);

  const maxMatches =
    context.maxErrorMatches ??
    context.flow?.knowledge_limits?.max_error_matches_injected ??
    2;
  const playbookHits: ResolvedPlaybookHit[] = [];
  const seenHashes = new Set<string>();
  const addPlaybookHit = (hit: ResolvedPlaybookHit): void => {
    if (hit.entry.status === 'stale') return;
    if (playbookHits.length >= maxMatches) return;
    if (seenHashes.has(hit.entry.signature_hash)) return;
    seenHashes.add(hit.entry.signature_hash);
    playbookHits.push(hit);
  };
  if (context.playbookHits) {
    for (const hit of context.playbookHits) addPlaybookHit(hit);
  }

  // Execute configured deterministic fallback steps strictly in order.
  let astTrace: AstTraceEdge[] = [];
  for (const step of steps) {
    if (step === 'docs_ref_lookup') {
      if (
        config.context_fetch.include_linked_docs === false ||
        !docsConfig
      ) {
        continue;
      }
      try {
        const found = await lookupIndexRefs(
          context.projectRoot,
          docsConfig,
          originFilePath || report.error_type,
          excludeFiles,
        );
        docRefs.push(...found);
      } catch {
        // deterministic lookup failure is non-fatal
      }
      continue;
    }
    if (step === 'ast_import_trace') {
      const groups = context.groups ?? context.flow?.module_groups;
      if (groups && groups.length > 0 && originFilePath) {
        try {
          const edges = await findCrossClusterImports(
            context.projectRoot,
            groups,
          );
          const originCluster = findOriginCluster(groups, originFilePath);
          astTrace = collectBoundedAstTrace(
            edges,
            originFilePath,
            originCluster,
            2,
          );
        } catch {
          // trace failure is non-fatal for dispatch
        }
      }
      continue;
    }
    if (step === 'fts5_error_search') {
      if (
        config.context_fetch.include_error_playbook === false ||
        playbookHits.length >= maxMatches
      ) {
        continue;
      }
      try {
        const workspaceRoot =
          context.workspaceRoot ?? join(context.projectRoot, 'workspace');
        const currentFile =
          (context.currentFile
            ? parseOriginPathWithLine(context.currentFile)?.filePath ??
              context.currentFile
            : undefined) ??
          originFilePath ??
          (report.blocked_or_origin_path.includes('..')
            ? report.from_node
            : report.blocked_or_origin_path);
        const hits = lookupPlaybook({
          workspaceRoot,
          currentFile,
          originFile: context.originFile,
          gateCmd: context.gateCmd ?? 'bun test',
          errorType: report.error_type,
          message: report.excerpt,
          limit: maxMatches,
          searchFts: context.searchFts ?? context.ftsSearch,
        });
        for (const hit of hits) addPlaybookHit(hit);
      } catch {
        // lookup failure is non-fatal
      }
      continue;
    }
  }

  const line =
    context.sourceLine ??
    context.line ??
    parsedOrigin?.line ??
    1;
  const sourceSlice = await extractSourceSlice(
    context.projectRoot,
    originFilePath ?? report.blocked_or_origin_path,
    line,
    config.context_fetch.source_slice_lines_radius ?? 25,
    excludeFiles,
  );
  const filteredDocRefs = filterDocRefs(
    docRefs,
    excludeFiles,
    humanOnlyTag,
  );
  return {
    kind: 'dispatch_entry_node',
    entryNode: entryNode.trim(),
    report,
    sourceSlice,
    docRefs: filteredDocRefs,
    playbookHits,
    astTrace,
  };
}
