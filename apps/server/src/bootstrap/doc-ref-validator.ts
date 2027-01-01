/**
 * Doc Reference Validator (v1.7)
 *
 * Validates links/references in Markdown docs without spending AI tokens:
 *  - file existence for referenced paths;
 *  - `#anchor` heading targets;
 *  - `#§N` section refs inside a target doc;
 *  - existence of `[human-only]` targets at 0 tokens WITHOUT reading or
 *    returning their content for AI injection;
 *  - anti-cycle traversal using a `visited` set bounded by `max_doc_hops`.
 *
 * `lookupIndexRefs` must exclude `[human-only]` entries so their content/links
 * never enter AI context.
 */

import {
  existsSync,
  readFileSync,
  statSync,
} from 'node:fs';
import {
  isAbsolute,
  relative,
  resolve,
} from 'node:path';
import { resolveContainedPath } from '../shared/safe-path';

export interface DocsConfig {
  index_path: string;
  modules_dir: string;
  validate_ref_links_in_gate: boolean;
  max_doc_hops: number;
  human_only_tag: string;
}

export interface DocRef {
  /** Source doc that contains the reference (repo-root-relative). */
  sourceFile: string;
  /** 1-based line number in the source doc. */
  line: number;
  /** Raw reference text as written in Markdown. */
  raw: string;
  /** Referenced target path (repo-root-relative or relative to source). */
  targetPath: string;
  /** Optional `#anchor` on the target path. */
  anchor?: string;
  /** Optional `§N` section reference, e.g. `#§3`. */
  section?: number;
  /** True when the target doc/entry is tagged `[human-only]`. */
  humanOnly: boolean;
}

export interface DocRefIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  sourceFile: string;
  line?: number;
  target?: string;
}

export interface DocRefValidationResult {
  ok: boolean;
  checkedRefs: number;
  issues: DocRefIssue[];
}

interface ParsedTarget {
  targetPath: string;
  anchor?: string;
  section?: number;
}

interface FenceState {
  char: string;
  length: number;
}

function advanceFenceState(line: string, fence: FenceState | null): FenceState | null {
  if (fence === null) {
    const opening = line.match(/^\s*(`{3,}|~{3,})/);
    if (!opening) return null;
    return { char: opening[1]!.charAt(0), length: opening[1]!.length };
  }
  const closing = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  if (!closing) return fence;
  const marker = closing[1]!;
  if (marker.charAt(0) === fence.char && marker.length >= fence.length) {
    return null;
  }
  return fence;
}

function isExternalTarget(target: string): boolean {
  return /^(?:https?:\/\/|mailto:)/i.test(target.trim());
}

function displayTarget(ref: DocRef): string {
  if (ref.section !== undefined) return `${ref.targetPath}#§${ref.section}`;
  if (ref.anchor !== undefined) return `${ref.targetPath}#${ref.anchor}`;
  return ref.targetPath;
}

function parseTarget(target: string, sourceFile: string): ParsedTarget | null {
  let raw = target.trim();
  if (raw.startsWith('<') && raw.endsWith('>')) {
    raw = raw.slice(1, -1).trim();
  }
  if (!raw || isExternalTarget(raw)) return null;

  const hashIndex = raw.indexOf('#');
  let pathPart = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
  const hashPart = hashIndex >= 0 ? raw.slice(hashIndex + 1) : '';

  // Structured `path/to/file.ext:line` refs: validate path existence only.
  const lineSuffix = pathPart.match(/^(.*\.[A-Za-z0-9]+):(\d+)$/);
  if (lineSuffix) pathPart = lineSuffix[1]!;

  const targetPath = pathPart.trim() || sourceFile;
  if (!hashPart) return { targetPath };

  const sectionMatch = hashPart.match(/^§\s*(\d+)$/);
  if (sectionMatch) {
    return { targetPath, section: Number(sectionMatch[1]) };
  }
  let anchor = hashPart;
  try {
    anchor = decodeURIComponent(hashPart);
  } catch {
    // keep raw anchor if malformed percent-encoding
  }
  return { targetPath, anchor };
}

function isInsideUrl(line: string, startIndex: number): boolean {
  const before = line.slice(0, startIndex);
  return /(?:https?:\/\/|mailto:)[^\s]*$/i.test(before);
}

/** Extract Markdown file/anchor/section refs from `markdown` for validation. */
export function extractDocRefs(
  markdown: string,
  sourceFile: string,
  humanOnlyTag: string = '[human-only]',
): DocRef[] {
  const lines = markdown.split(/\r?\n/);
  const refs: DocRef[] = [];
  let fence: FenceState | null = null;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const wasInFence = fence !== null;
    const nextFence = advanceFenceState(line, fence);
    if (wasInFence || nextFence !== null) {
      fence = nextFence;
      continue;
    }

    const humanOnly =
      humanOnlyTag.length > 0 ? line.includes(humanOnlyTag) : false;
    const seenOnLine = new Set<string>();
    const pushRef = (
      raw: string,
      target: string,
      parseMode: 'link' | 'structured',
    ): void => {
      if (parseMode === 'link' && isExternalTarget(target)) return;
      const parsed = parseTarget(target, sourceFile);
      if (!parsed) return;
      const key = `${parsed.targetPath}#${parsed.anchor ?? ''}#${parsed.section ?? ''}`;
      if (seenOnLine.has(key)) return;
      seenOnLine.add(key);
      const ref: DocRef = {
        sourceFile,
        line: index + 1,
        raw,
        targetPath: parsed.targetPath,
        humanOnly,
      };
      if (parsed.anchor !== undefined) ref.anchor = parsed.anchor;
      if (parsed.section !== undefined) ref.section = parsed.section;
      refs.push(ref);
    };

    const linkRegex = /\[[^\]]*\]\(\s*([^)\s]+)(?:\s+["'][^)]*["'])?\s*\)/g;
    let linkMatch: RegExpExecArray | null;
    while ((linkMatch = linkRegex.exec(line)) !== null) {
      const rawTarget = linkMatch[1]!;
      const fullMatch = linkMatch[0];
      pushRef(fullMatch, rawTarget, 'link');
    }

    const structuredRegex =
      /(?:\.{0,2}\/)?(?:[A-Za-z0-9_.@-]+\/)*[A-Za-z0-9_.@-]+\.[A-Za-z0-9]+(?:#§\d+|:\d+)/g;
    let structuredMatch: RegExpExecArray | null;
    while ((structuredMatch = structuredRegex.exec(line)) !== null) {
      if (isInsideUrl(line, structuredMatch.index)) continue;
      pushRef(structuredMatch[0], structuredMatch[0], 'structured');
    }
  }

  return refs;
}

function resolveSafeEntry(
  projectRoot: string,
  entryFile: string,
): { abs: string; rel: string } | null {
  try {
    const rootAbs = resolve(projectRoot);
    const abs = resolveContainedPath(rootAbs, entryFile);
    const rel = relative(rootAbs, abs).replace(/\\/g, '/');
    if (rel === '') return null;
    return { abs, rel };
  } catch {
    return null;
  }
}

function resolveRefPath(
  projectRootAbs: string,
  sourceFile: string,
  targetPath: string,
): { ok: true; abs: string; rel: string } | { ok: false; code: 'absolute_path' | 'path_traversal' } {
  if (isAbsolute(targetPath) || /^[A-Za-z]:[\\/]/.test(targetPath)) {
    return { ok: false, code: 'absolute_path' };
  }
  const normalized = targetPath.replace(/\\/g, '/');
  const isExplicitRelative =
    normalized.startsWith('./') || normalized.startsWith('../');
  const sourceDir = sourceFile.replace(/\\/g, '/').includes('/')
    ? sourceFile.replace(/\\/g, '/').slice(0, sourceFile.replace(/\\/g, '/').lastIndexOf('/'))
    : '';
  const sourceCandidateInput = sourceDir
    ? `${sourceDir}/${normalized}`
    : normalized;
  const candidateInputs = isExplicitRelative
    ? [sourceCandidateInput]
    : [normalized];
  if (!isExplicitRelative && sourceCandidateInput !== normalized) {
    candidateInputs.push(sourceCandidateInput);
  }

  let firstError: unknown = null;
  const safeCandidates: Array<{ abs: string; rel: string; exists: boolean }> = [];
  for (const candidateInput of candidateInputs) {
    try {
      const abs = resolveContainedPath(projectRootAbs, candidateInput);
      safeCandidates.push({
        abs,
        rel: relative(projectRootAbs, abs).replace(/\\/g, '/'),
        exists: existsSync(abs),
      });
    } catch (error) {
      if (firstError === null) firstError = error;
    }
  }
  const existing = safeCandidates.find((candidate) => candidate.exists);
  if (existing) {
    return { ok: true, abs: existing.abs, rel: existing.rel };
  }
  if (firstError !== null || safeCandidates.length === 0) {
    return { ok: false, code: 'path_traversal' };
  }
  const chosen = isExplicitRelative
    ? safeCandidates[0]!
    : safeCandidates[safeCandidates.length - 1]!;
  return { ok: true, abs: chosen.abs, rel: chosen.rel };
}

function normalizeExcludePath(value: string): string {
  return value
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+/g, '/');
}

function globToRegExpBody(pattern: string): string {
  let body = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        body += '.*';
        index++;
      } else {
        body += '[^/]*';
      }
    } else if (char === '?') {
      body += '[^/]';
    } else {
      body += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return body;
}

function matchesExcludePattern(relativePath: string, pattern: string): boolean {
  const normalizedPath = normalizeExcludePath(relativePath);
  const normalizedPattern = normalizeExcludePath(pattern);
  if (normalizedPattern === '') return false;
  const regex = new RegExp(`^${globToRegExpBody(normalizedPattern)}$`);
  if (regex.test(normalizedPath)) return true;
  if (!normalizedPattern.includes('/')) {
    const basename = normalizedPath.split('/').pop() ?? normalizedPath;
    return regex.test(basename);
  }
  return false;
}

function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function parseHeadings(content: string): { anchors: Set<string>; sections: Set<number> } {
  const anchors = new Set<string>();
  const sections = new Set<number>();
  const lines = content.split(/\r?\n/);
  let fence: FenceState | null = null;
  for (const line of lines) {
    const wasInFence = fence !== null;
    const nextFence = advanceFenceState(line, fence);
    if (wasInFence || nextFence !== null) {
      fence = nextFence;
      continue;
    }
    const heading = line.match(/^#{1,6}\s+(.*?)\s*#*\s*$/);
    if (!heading) continue;
    const text = heading[1]!.trim();
    anchors.add(slugifyHeading(text));
    const sectionMatch = text.match(/^(?:§\s*)?(\d+)(?:[.):\s]|$)/);
    if (sectionMatch) sections.add(Number(sectionMatch[1]));
  }
  return { anchors, sections };
}

/**
 * Validate extracted refs from `entryFiles`, enforcing existence, anchors,
 * `§N` sections, 0-token existence-only checks for `[human-only]` targets, and
 * `visited` + `max_doc_hops` anti-cycle limits.
 */
export async function validateDocRefs(
  projectRoot: string,
  config: DocsConfig,
  entryFiles: string[],
): Promise<DocRefValidationResult> {
  const rootAbs = resolve(projectRoot);
  const issues: DocRefIssue[] = [];
  let checkedRefs = 0;
  const visited = new Set<string>();
  const contentCache = new Map<string, string>();
  const headingCache = new Map<string, { anchors: Set<string>; sections: Set<number> }>();
  const queue: Array<{ abs: string; rel: string; depth: number }> = [];

  for (const entry of entryFiles) {
    const safe = resolveSafeEntry(rootAbs, entry);
    if (!safe) {
      issues.push({
        severity: 'error',
        code: 'path_traversal',
        message: `Entry file escapes project root: ${entry}`,
        sourceFile: entry,
      });
      continue;
    }
    queue.push({ ...safe, depth: 0 });
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current.rel)) continue;
    visited.add(current.rel);

    if (!existsSync(current.abs)) {
      issues.push({
        severity: 'error',
        code: 'file_not_found',
        message: `Entry file not found: ${current.rel}`,
        sourceFile: current.rel,
      });
      continue;
    }
    let stat;
    try {
      stat = statSync(current.abs);
    } catch {
      issues.push({
        severity: 'error',
        code: 'file_unreadable',
        message: `Cannot stat entry file: ${current.rel}`,
        sourceFile: current.rel,
      });
      continue;
    }
    if (!stat.isFile()) {
      issues.push({
        severity: 'error',
        code: 'not_a_file',
        message: `Entry path is not a file: ${current.rel}`,
        sourceFile: current.rel,
      });
      continue;
    }

    let content = contentCache.get(current.rel);
    if (content === undefined) {
      try {
        content = readFileSync(current.abs, 'utf8');
        contentCache.set(current.rel, content);
      } catch {
        issues.push({
          severity: 'error',
          code: 'file_unreadable',
          message: `Cannot read entry file: ${current.rel}`,
          sourceFile: current.rel,
        });
        continue;
      }
    }

    const refs = extractDocRefs(content, current.rel, config.human_only_tag);
    for (const ref of refs) {
      checkedRefs++;
      const resolved = resolveRefPath(rootAbs, ref.sourceFile, ref.targetPath);
      if (!resolved.ok) {
        issues.push({
          severity: 'error',
          code: resolved.code,
          message:
            resolved.code === 'absolute_path'
              ? `Absolute path is not allowed: ${displayTarget(ref)}`
              : `Path escapes project root: ${displayTarget(ref)}`,
          sourceFile: ref.sourceFile,
          line: ref.line,
          target: displayTarget(ref),
        });
        continue;
      }

      if (ref.humanOnly) {
        // Existence check ONLY: never read or expose human-only content.
        if (!existsSync(resolved.abs) || !statSync(resolved.abs).isFile()) {
          issues.push({
            severity: 'error',
            code: 'missing_human_only_target',
            message: `Human-only target does not exist: ${resolved.rel}`,
            sourceFile: ref.sourceFile,
            line: ref.line,
            target: displayTarget(ref),
          });
        }
        continue;
      }

      if (!existsSync(resolved.abs)) {
        issues.push({
          severity: 'error',
          code: 'missing_target',
          message: `Missing target: ${resolved.rel}`,
          sourceFile: ref.sourceFile,
          line: ref.line,
          target: displayTarget(ref),
        });
        continue;
      }
      let targetStat;
      try {
        targetStat = statSync(resolved.abs);
      } catch {
        issues.push({
          severity: 'error',
          code: 'missing_target',
          message: `Cannot stat target: ${resolved.rel}`,
          sourceFile: ref.sourceFile,
          line: ref.line,
          target: displayTarget(ref),
        });
        continue;
      }
      if (!targetStat.isFile()) continue;

      const isMarkdown = /\.md$/i.test(resolved.abs);
      if (isMarkdown) {
        const needsHeadings =
          ref.anchor !== undefined || ref.section !== undefined;
        const willRecurse =
          !visited.has(resolved.rel) &&
          current.depth + 1 <= config.max_doc_hops;
        if (needsHeadings || willRecurse) {
          let targetContent = contentCache.get(resolved.rel);
          if (targetContent === undefined) {
            try {
              targetContent = readFileSync(resolved.abs, 'utf8');
              contentCache.set(resolved.rel, targetContent);
            } catch {
              targetContent = '';
            }
          }
          if (needsHeadings) {
            let headings = headingCache.get(resolved.rel);
            if (!headings) {
              headings = parseHeadings(targetContent);
              headingCache.set(resolved.rel, headings);
            }
            if (ref.anchor !== undefined) {
              const normalizedAnchor = slugifyHeading(ref.anchor);
              if (!headings.anchors.has(normalizedAnchor)) {
                issues.push({
                  severity: 'error',
                  code: 'missing_anchor',
                  message: `Missing anchor #${ref.anchor} in ${resolved.rel}`,
                  sourceFile: ref.sourceFile,
                  line: ref.line,
                  target: displayTarget(ref),
                });
              }
            }
            if (
              ref.section !== undefined &&
              !headings.sections.has(ref.section)
            ) {
              issues.push({
                severity: 'error',
                code: 'missing_section',
                message: `Missing section §${ref.section} in ${resolved.rel}`,
                sourceFile: ref.sourceFile,
                line: ref.line,
                target: displayTarget(ref),
              });
            }
          }
        }
        if (!visited.has(resolved.rel)) {
          if (current.depth + 1 > config.max_doc_hops) {
            issues.push({
              severity: 'error',
              code: 'max_doc_hops_exceeded',
              message: `Max doc hops (${config.max_doc_hops}) exceeded following ${resolved.rel}`,
              sourceFile: ref.sourceFile,
              line: ref.line,
              target: displayTarget(ref),
            });
          } else {
            queue.push({
              abs: resolved.abs,
              rel: resolved.rel,
              depth: current.depth + 1,
            });
          }
        }
      }
    }
  }

  return {
    ok: issues.every((issue) => issue.severity !== 'error'),
    checkedRefs,
    issues,
  };
}

/**
 * Resolve index/doc refs for a cluster or query. Must exclude `[human-only]`
 * entries so their content is never returned for AI injection.
 */
export async function lookupIndexRefs(
  projectRoot: string,
  config: DocsConfig,
  clusterOrQuery: string,
  excludeFiles: string[] = [],
): Promise<DocRef[]> {
  const rootAbs = resolve(projectRoot);
  const safe = resolveSafeEntry(rootAbs, config.index_path);
  if (!safe || !existsSync(safe.abs)) return [];
  let content: string;
  try {
    content = readFileSync(safe.abs, 'utf8');
  } catch {
    return [];
  }
  const refs = extractDocRefs(content, safe.rel, config.human_only_tag);
  const query = clusterOrQuery.trim().toLowerCase();
  return refs.filter((ref) => {
    if (ref.humanOnly) return false;
    if (excludeFiles.length > 0) {
      const resolved = resolveRefPath(rootAbs, ref.sourceFile, ref.targetPath);
      const candidatePaths = [normalizeExcludePath(ref.targetPath)];
      if (resolved.ok) candidatePaths.push(resolved.rel);
      if (
        excludeFiles.some((pattern) =>
          candidatePaths.some((candidate) =>
            matchesExcludePattern(candidate, pattern),
          ),
        )
      ) {
        return false;
      }
    }
    if (query === '') return true;
    return (
      ref.raw.toLowerCase().includes(query) ||
      ref.targetPath.toLowerCase().includes(query) ||
      (ref.anchor ?? '').toLowerCase().includes(query)
    );
  });
}
