/**
 * PROGRESS.md Sync (v1.6 / v1.7)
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
 * `Bagian ` prefix and trailing status marker.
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

const HEADING_BOUNDARY = /^#{1,3}\s+/;
const SECTION_HEADING =
  /^###\s+(.+?)\s+(=ACT|=DONE|=TODO|=WAIT|=BLK)\s*$/;
const BOARD_START = '<!-- SORCHE:BOARD:START -->';
const BOARD_END = '<!-- SORCHE:BOARD:END -->';

function trimBlankLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === '') start++;
  while (end > start && lines[end - 1]!.trim() === '') end--;
  return lines.slice(start, end);
}

function stripOuterBackticks(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('`') &&
    trimmed.endsWith('`')
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isSentinel(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '') return true;
  const candidates = [
    trimmed,
    stripOuterBackticks(trimmed),
    trimmed.startsWith('`') ? trimmed.slice(1).trimStart() : trimmed,
  ];
  return candidates.some(
    (candidate) =>
      candidate === '' ||
      /^(?:—|–|-{1,2})(?:\s|$|`)/.test(candidate) ||
      /^tidak ada(?:\s|$|`)/i.test(candidate),
  );
}

function parseList(value: string): string[] {
  if (isSentinel(value)) return [];
  const backticked = [...value.matchAll(/`([^`]+)`/g)]
    .map((match) => match[1]!.trim())
    .filter(Boolean);
  if (backticked.length > 0) return backticked;
  return stripOuterBackticks(value)
    .split(/[,;]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeHeadingLabel(value: string): string {
  let label = stripOuterBackticks(value).trim();
  label = label
    .replace(/\s+(=ACT|=DONE|=TODO|=WAIT|=BLK)\s*$/i, '')
    .trim();
  label = label.replace(/^Bagian\s+/i, '').trim();
  return label.replace(/\s+/g, ' ');
}

function normalizeNodeTitle(value: string): string {
  return normalizeHeadingLabel(value);
}

function findH2Range(
  lines: string[],
  predicate: (line: string) => boolean,
): { headingIndex: number; endIndex: number } | null {
  for (let i = 0; i < lines.length; i++) {
    if (!predicate(lines[i]!)) continue;
    let end = i + 1;
    while (end < lines.length && !HEADING_BOUNDARY.test(lines[end]!)) end++;
    return { headingIndex: i, endIndex: end };
  }
  return null;
}

function blockBody(lines: string[]): string {
  return trimBlankLines(lines).join('\n');
}

function parseLastGate(raw: string): LastGate {
  const retryMatch = raw.match(/\(retry:\s*(\d+)\s*\/\s*(\d+)\)/i);
  const retryCount = retryMatch ? Number(retryMatch[1]) : 0;
  const maxRetry = retryMatch ? Number(retryMatch[2]) : 0;
  const rest = raw.replace(/\(retry:[^)]*\)/i, '').trim();
  if (rest === '' || isSentinel(rest)) {
    return { result: 'NOT_RUN', retryCount, maxRetry };
  }
  const normalized = rest.replace(/`/g, '').trim();
  if (/^NOT_RUN\b/i.test(normalized)) {
    return { result: 'NOT_RUN', retryCount, maxRetry };
  }
  const match = normalized.match(
    /^(PASS|FAIL)(?:\s*\(\s*exit\s*(-?\d+)\s*\))?\s*(?:(?:—|–|--|-)\s*(.*))?$/i,
  );
  if (!match) {
    return { result: 'NOT_RUN', retryCount, maxRetry };
  }
  const result = match[1]!.toUpperCase() as 'PASS' | 'FAIL';
  const exitCode =
    match[2] !== undefined && match[2] !== '' ? Number(match[2]) : undefined;
  const commandRaw = match[3]?.trim();
  const command = commandRaw
    ? commandRaw.replace(/`/g, '').trim() || undefined
    : undefined;
  const gate: LastGate = { result, retryCount, maxRetry };
  if (exitCode !== undefined) gate.exitCode = exitCode;
  if (command !== undefined) gate.command = command;
  return gate;
}

function parseActiveCluster(
  raw: string,
): { name: string; registryRef: string } | undefined {
  if (isSentinel(raw)) return undefined;
  const trimmed = raw.trim();
  const arrow = trimmed.match(
    /^`?([^`]+?)`?\s*(?:->|→)\s*`?([^`]+?)`?\s*$/,
  );
  if (arrow) {
    return {
      name: arrow[1]!.trim(),
      registryRef: arrow[2]!.trim(),
    };
  }
  const cleaned = stripOuterBackticks(trimmed);
  return cleaned ? { name: cleaned, registryRef: '' } : undefined;
}

function parseResumePointer(lines: string[]): ResumePointer {
  const pointer: ResumePointer = {
    executionMode: 'sequential',
    worktree: '',
    lastCommit: '',
    lastGate: { result: 'NOT_RUN', retryCount: 0, maxRetry: 0 },
    activeErrorRefs: [],
    extensionQueueIds: [],
    nextAtomicAction: '',
    readBudget: [],
  };

  for (const line of lines) {
    const match = line.match(/^-\s*([^:]+?)\s*:\s*(.*)$/);
    if (!match) continue;
    const key = match[1]!.trim().toLowerCase();
    const value = match[2]!.trim();

    if (key === 'run') {
      const segments = value.split('|');
      const runId = stripOuterBackticks(segments[0]!.trim());
      if (!isSentinel(runId)) pointer.runId = runId;
      for (const segment of segments.slice(1)) {
        const colon = segment.indexOf(':');
        if (colon < 0) continue;
        const segmentKey = segment.slice(0, colon).trim().toLowerCase();
        const segmentValue = segment.slice(colon + 1).trim();
        if (segmentKey === 'mode eksekusi') {
          pointer.executionMode =
            stripOuterBackticks(segmentValue).toLowerCase() === 'branch'
              ? 'branch'
              : 'sequential';
        } else if (segmentKey === 'worktree') {
          const worktree = stripOuterBackticks(segmentValue);
          pointer.worktree = isSentinel(worktree) ? '' : worktree;
        } else if (segmentKey === 'commit') {
          const commit = stripOuterBackticks(segmentValue);
          pointer.lastCommit = isSentinel(commit) ? '' : commit;
        }
      }
      continue;
    }

    if (key === 'mode eksekusi') {
      pointer.executionMode =
        stripOuterBackticks(value).toLowerCase() === 'branch'
          ? 'branch'
          : 'sequential';
    } else if (key === 'gate terakhir') {
      pointer.lastGate = parseLastGate(value);
    } else if (key === 'active cluster') {
      pointer.activeCluster = parseActiveCluster(value);
    } else if (key === 'active error refs') {
      pointer.activeErrorRefs = parseList(value);
    } else if (key === 'extension queue terkait' || key === 'extension queue') {
      pointer.extensionQueueIds = parseList(value);
    } else if (key === 'next atomic action') {
      const action = value.trim();
      pointer.nextAtomicAction = isSentinel(action) ? '' : action;
    } else if (
      key === 'read budget (minimal)' ||
      key === 'read budget'
    ) {
      pointer.readBudget = parseList(value);
    }
  }
  return pointer;
}

function parseRingkasan(lines: string[]): ProgressDocument['summary'] {
  const summary: ProgressDocument['summary'] = {
    updatedAt: '',
    blocked: [],
    blockedGates: [],
  };
  for (const line of lines) {
    const active = line.match(/^-\s*Bagian aktif\s*:\s*(.*)$/);
    if (active) {
      const value = active[1]!.trim();
      if (!isSentinel(value)) {
        const cleaned = stripOuterBackticks(value);
        if (cleaned) summary.activeSection = cleaned;
      }
      continue;
    }
    const updated = line.match(/^-\s*Diperbarui\s*:\s*(.*)$/);
    if (updated) {
      const value = stripOuterBackticks(updated[1]!);
      summary.updatedAt = isSentinel(value) ? '' : value;
      continue;
    }
    const blocked = line.match(/^-\s*Terblokir\s*:\s*(.*)$/);
    if (blocked) {
      summary.blocked = parseList(blocked[1]!);
      continue;
    }
    const gates = line.match(
      /^-\s*Gerbang tertunda(?:\s*\([^)]*\))?\s*:\s*(.*)$/,
    );
    if (gates) {
      summary.blockedGates = parseList(gates[1]!);
    }
  }
  return summary;
}

/** Parse PROGRESS.md into a structured document without losing user notes. */
export function parseProgress(markdown: string): ParsedProgress {
  const lines = markdown.split('\n');
  const titleIndex = lines.findIndex((line) => /^#\s+/.test(line));
  const title =
    titleIndex >= 0 ? lines[titleIndex]!.replace(/^#\s+/, '').trim() : '';

  const legendStart = titleIndex >= 0 ? titleIndex + 1 : 0;
  let legendEnd = legendStart;
  while (legendEnd < lines.length && !HEADING_BOUNDARY.test(lines[legendEnd]!)) {
    legendEnd++;
  }
  const legend = blockBody(lines.slice(legendStart, legendEnd));

  const ringkasanRange = findH2Range(lines, (line) =>
    /^##\s+Ringkasan\s*$/.test(line),
  );
  const summary = parseRingkasan(
    ringkasanRange
      ? lines.slice(ringkasanRange.headingIndex + 1, ringkasanRange.endIndex)
      : [],
  );

  const pointerRange = findH2Range(lines, (line) =>
    /^##\s+Resume Pointer\b/.test(line),
  );
  const pointer = parseResumePointer(
    pointerRange
      ? lines.slice(pointerRange.headingIndex + 1, pointerRange.endIndex)
      : [],
  );

  const lockedRange = findH2Range(lines, (line) =>
    /^##\s+Keputusan terkunci(?:\s+\(taktis\))?\s*$/.test(line),
  );
  const lockedDecisions = lockedRange
    ? blockBody(
        lines.slice(lockedRange.headingIndex + 1, lockedRange.endIndex),
      )
    : '';

  const findingsRange = findH2Range(lines, (line) =>
    /^##\s+Temuan\s*$/.test(line),
  );
  const findings = findingsRange
    ? blockBody(
        lines.slice(findingsRange.headingIndex + 1, findingsRange.endIndex),
      )
    : '';

  const sections: ProgressSection[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.match(SECTION_HEADING);
    if (!match) continue;
    let end = i + 1;
    while (end < lines.length && !HEADING_BOUNDARY.test(lines[end]!)) end++;
    sections.push({
      title: match[1]!.trim(),
      status: match[2] as StatusMarker,
      body: trimBlankLines(lines.slice(i + 1, end)),
    });
    i = end - 1;
  }

  return {
    document: {
      title,
      legend,
      summary,
      pointer,
      lockedDecisions,
      findings,
      sections,
    },
  };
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
  document: ProgressDocument,
  options: { parallelEnabled?: boolean; maxParallelLanes?: number } = {},
): ValidationResult {
  const errors: string[] = [];
  const activeSections = document.sections.filter(
    (section) => section.status === '=ACT',
  );
  const activeCount = activeSections.length;
  const parallelEnabled = options.parallelEnabled === true;

  if (parallelEnabled) {
    const maxLanes = options.maxParallelLanes ?? 2;
    if (activeCount < 0 || activeCount > maxLanes) {
      errors.push(
        `Expected 0..${maxLanes} =ACT sections in parallel mode, found ${activeCount}`,
      );
    }
  } else if (
    document.pointer.executionMode === 'sequential' &&
    activeCount !== 1
  ) {
    errors.push(
      `Expected exactly one =ACT section in sequential mode, found ${activeCount}`,
    );
  }

  if (activeCount === 1) {
    const activeTitle = normalizeHeadingLabel(activeSections[0]!.title);
    if (!document.summary.activeSection) {
      errors.push('Ringkasan active section is missing');
    } else if (
      normalizeHeadingLabel(document.summary.activeSection) !== activeTitle
    ) {
      errors.push(
        `Ringkasan active section "${document.summary.activeSection}" does not match =ACT heading "${activeSections[0]!.title}"`,
      );
    }
  }

  const { pointer } = document;
  if (!pointer.worktree || pointer.worktree.trim() === '') {
    errors.push('Resume Pointer worktree must be non-empty');
  }
  if (
    !Number.isInteger(pointer.lastGate.retryCount) ||
    pointer.lastGate.retryCount < 0
  ) {
    errors.push('Resume Pointer retryCount must be >= 0');
  }
  if (
    !Number.isInteger(pointer.lastGate.maxRetry) ||
    pointer.lastGate.maxRetry < 0
  ) {
    errors.push('Resume Pointer maxRetry must be >= 0');
  }
  if (pointer.lastGate.retryCount > pointer.lastGate.maxRetry) {
    errors.push(
      `Resume Pointer retryCount (${pointer.lastGate.retryCount}) must be <= maxRetry (${pointer.lastGate.maxRetry})`,
    );
  }

  return { ok: errors.length === 0, errors, activeCount };
}

function formatGateLine(gate: LastGate): string {
  const retry = `(retry: ${gate.retryCount}/${gate.maxRetry})`;
  if (gate.result === 'NOT_RUN') {
    return `- Gate terakhir: — ${retry}`;
  }
  const resultParts: string[] = [gate.result];
  if (gate.exitCode !== undefined) {
    resultParts.push(`(exit ${gate.exitCode})`);
  }
  const resultText = resultParts.join(' ');
  if (gate.command && gate.command.trim() !== '') {
    return `- Gate terakhir: \`${resultText}\` — ${gate.command.trim()} ${retry}`;
  }
  return `- Gate terakhir: \`${resultText}\` ${retry}`;
}

function renderResumePointerBlock(
  heading: string,
  pointer: ResumePointer,
): string[] {
  const runId =
    pointer.runId && !isSentinel(pointer.runId)
      ? stripOuterBackticks(pointer.runId)
      : '—';
  const worktree = pointer.worktree.trim() || '—';
  const commit = pointer.lastCommit.trim() || '—';
  const lines = [
    heading,
    '',
    `- Run: \`${runId}\` | Mode eksekusi: ${pointer.executionMode} | Worktree: \`${worktree}\` | Commit: ${commit}`,
    formatGateLine(pointer.lastGate),
  ];
  if (pointer.activeCluster) {
    lines.push(
      `- Active cluster: \`${pointer.activeCluster.name}\` -> \`${pointer.activeCluster.registryRef}\``,
    );
  } else {
    lines.push('- Active cluster: —');
  }
  lines.push(
    pointer.activeErrorRefs.length > 0
      ? `- Active error refs: ${pointer.activeErrorRefs.map((item) => `\`${item}\``).join(', ')}`
      : '- Active error refs: —',
  );
  lines.push(
    pointer.extensionQueueIds.length > 0
      ? `- Extension queue terkait: ${pointer.extensionQueueIds.map((item) => `\`${item}\``).join(', ')}`
      : '- Extension queue terkait: —',
  );
  lines.push(
    pointer.nextAtomicAction.trim()
      ? `- Next atomic action: ${pointer.nextAtomicAction.trim()}`
      : '- Next atomic action: —',
  );
  lines.push(
    pointer.readBudget.length > 0
      ? `- Read budget (minimal): ${pointer.readBudget.map((item) => `\`${item}\``).join(', ')}`
      : '- Read budget (minimal): —',
  );
  return lines;
}

/** Update the Resume Pointer block deterministically after each engine step. */
export function writeResumePointer(
  markdown: string,
  pointerPatch: Partial<ResumePointer>,
): string {
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const normalized = markdown.replace(/\r\n/g, '\n');
  const { document } = parseProgress(normalized);
  const lines = normalized.split('\n');
  const range = findH2Range(lines, (line) =>
    /^##\s+Resume Pointer\b/.test(line),
  );
  if (!range) {
    throw new Error('Resume Pointer block not found');
  }
  const merged: ResumePointer = { ...document.pointer, ...pointerPatch };
  const heading = lines[range.headingIndex]!.trimEnd();
  const rendered = renderResumePointerBlock(heading, merged);
  const before = lines.slice(0, range.headingIndex);
  const after = lines.slice(range.endIndex);
  const replacement = [...rendered, ''];
  return [...before, ...replacement, ...after].join(eol);
}

function updateSummaryActiveLine(
  lines: string[],
  value: string | undefined,
): void {
  const range = findH2Range(lines, (line) =>
    /^##\s+Ringkasan\s*$/.test(line),
  );
  if (!range) return;
  let activeLineIndex = -1;
  for (let i = range.headingIndex + 1; i < range.endIndex; i++) {
    if (/^-\s*Bagian aktif\s*:/.test(lines[i]!)) {
      activeLineIndex = i;
      break;
    }
  }
  const rendered = `- Bagian aktif: \`${value ?? '—'}\``;
  if (activeLineIndex >= 0) {
    lines[activeLineIndex] = rendered;
    return;
  }
  if (lines[range.headingIndex + 1]?.trim() === '') {
    lines.splice(range.headingIndex + 2, 0, rendered);
  } else {
    lines.splice(range.headingIndex + 1, 0, rendered);
  }
}

/**
 * Move the single `=ACT` marker (and update Ringkasan accordingly). Synchronous;
 * title prefix normalization treats `Bagian N:` and `N:` as equivalent.
 *
 * Status updates are intentionally non-atomic: this function updates ONLY the
 * targeted section heading and the Ringkasan active label. Setting `=ACT`
 * updates Ringkasan to the new section without demoting any existing `=ACT`
 * section, so `validateProgress` reliably reports accidental double-active
 * state; callers transition cleanly in two calls (demote old `=DONE`, then
 * promote new `=ACT`). Demoting the currently active section clears Ringkasan.
 */
export function setSectionStatus(
  markdown: string,
  sectionTitle: string,
  status: StatusMarker,
): string {
  const { document } = parseProgress(markdown);
  const targetNormalized = normalizeNodeTitle(sectionTitle);
  const target = document.sections.find(
    (section) => normalizeNodeTitle(section.title) === targetNormalized,
  );
  if (!target) {
    throw new Error(`Section not found: ${sectionTitle}`);
  }

  const lines = markdown.split('\n');
  let headingLineIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.match(SECTION_HEADING);
    if (!match) continue;
    if (normalizeNodeTitle(match[1]!) === targetNormalized) {
      headingLineIndex = i;
      break;
    }
  }
  if (headingLineIndex < 0) {
    throw new Error(`Section not found: ${sectionTitle}`);
  }
  lines[headingLineIndex] = `### ${target.title} ${status}`;

  const currentSummaryNormalized = document.summary.activeSection
    ? normalizeHeadingLabel(document.summary.activeSection)
    : undefined;
  if (status === '=ACT') {
    updateSummaryActiveLine(lines, `${target.title} =ACT`);
  } else if (currentSummaryNormalized === targetNormalized) {
    updateSummaryActiveLine(lines, undefined);
  }
  return lines.join('\n');
}

/** Compress completed `=DONE` section details to 1-2 lines when archiving. */
export function archiveDoneDetails(
  markdown: string,
  runsPathHint: string = 'runs/*/events.jsonl',
): string {
  const lines = markdown.split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const match = line.match(SECTION_HEADING);
    if (!match || match[2] !== '=DONE') {
      out.push(line);
      i++;
      continue;
    }
    out.push(line);
    let end = i + 1;
    while (end < lines.length && !HEADING_BOUNDARY.test(lines[end]!)) end++;
    const body = lines.slice(i + 1, end);
    const nonEmpty = body.filter((bodyLine) => bodyLine.trim() !== '');
    if (nonEmpty.length <= 2) {
      out.push(...body);
      i = end;
      continue;
    }
    const notes = nonEmpty.filter((bodyLine) =>
      /^\s*(?:[-*]\s*)?(?:Note|Catatan)\s*:/i.test(bodyLine),
    );
    let replacement: string[];
    if (notes.length > 0) {
      replacement = notes.slice(0, 2);
    } else {
      const completed = nonEmpty.filter((bodyLine) =>
        /^\s*[-*]\s*\[[xX]\]/.test(bodyLine),
      ).length;
      replacement = [
        `- Archived: ${completed} completed item(s); details in ${runsPathHint} and Git history.`,
      ];
    }
    out.push('');
    out.push(...replacement);
    if (end < lines.length) out.push('');
    i = end;
  }
  return out.join('\n');
}

export interface BoardProjectionRow {
  scope: string;
  status: string;
  phaseOrReason: string;
  lane: string | number;
  lastGate: string;
}

function sanitizeBoardCell(value: string | number): string {
  return String(value)
    .replace(/(?:\r?\n)+/g, ' ')
    .trim()
    .replace(/(?<!\\)\|/g, '\\|');
}

function renderBoardTable(rows: BoardProjectionRow[]): string[] {
  const header = '| Scope | Status | Phase / Reason | Lane | Last Gate |';
  const separator = '| --- | --- | --- | --- | --- |';
  const body = rows.map((row) => {
    const cells = [
      row.scope,
      row.status,
      row.phaseOrReason,
      row.lane,
      row.lastGate,
    ].map(sanitizeBoardCell);
    return `| ${cells.join(' | ')} |`;
  });
  return [header, separator, ...body];
}

/**
 * Surgically replace or insert the fenced board projection block while
 * preserving all content outside the board markers byte-for-byte.
 */
export function projectBoardToProgress(
  markdown: string,
  rows: BoardProjectionRow[],
): string {
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const normalized = markdown.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const tableLines = renderBoardTable(rows);

  const startIndices: number[] = [];
  const endIndices: number[] = [];
  lines.forEach((line, index) => {
    if (line.trim() === BOARD_START) startIndices.push(index);
    if (line.trim() === BOARD_END) endIndices.push(index);
  });

  if (startIndices.length === 0 && endIndices.length === 0) {
    const anchorRange =
      findH2Range(lines, (line) => /^##\s+Resume Pointer\b/.test(line)) ??
      findH2Range(lines, (line) => /^##\s+Ringkasan\s*$/.test(line));
    if (!anchorRange) {
      throw new Error(
        'Cannot insert board projection: missing ## Resume Pointer and ## Ringkasan',
      );
    }
    const before = lines.slice(0, anchorRange.endIndex);
    while (before.length > 0 && before[before.length - 1]!.trim() === '') {
      before.pop();
    }
    const after = lines.slice(anchorRange.endIndex);
    const block = [BOARD_START, ...tableLines, BOARD_END];
    return [...before, '', ...block, '', ...after].join(eol);
  }

  if (startIndices.length !== 1 || endIndices.length !== 1) {
    throw new Error('Malformed board markers: expected exactly one START and one END');
  }
  const startIndex = startIndices[0]!;
  const endIndex = endIndices[0]!;
  if (endIndex < startIndex) {
    throw new Error('Malformed board markers: END precedes START');
  }
  const before = lines.slice(0, startIndex + 1);
  const after = lines.slice(endIndex);
  return [...before, ...tableLines, ...after].join(eol);
}

/** Content injected into the AI context: Ringkasan + `=ACT` section only. */
export function renderActiveContext(markdown: string): string {
  const { document } = parseProgress(markdown);
  const activeSections = document.sections.filter(
    (section) => section.status === '=ACT',
  );
  if (activeSections.length !== 1) {
    throw new Error(
      `Cannot render active context: expected exactly one =ACT section, found ${activeSections.length}`,
    );
  }
  const active = activeSections[0]!;
  const lines = markdown.split('\n');

  const summaryRange = findH2Range(lines, (line) =>
    /^##\s+Ringkasan\s*$/.test(line),
  );
  if (!summaryRange) {
    throw new Error('Ringkasan block not found');
  }
  const summaryLines = trimBlankLines(
    lines.slice(summaryRange.headingIndex, summaryRange.endIndex),
  );

  let activeStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.match(SECTION_HEADING);
    if (
      match &&
      normalizeNodeTitle(match[1]!) === normalizeNodeTitle(active.title)
    ) {
      activeStart = i;
      break;
    }
  }
  if (activeStart < 0) {
    throw new Error(`Active section heading not found: ${active.title}`);
  }
  let activeEnd = activeStart + 1;
  while (
    activeEnd < lines.length &&
    !HEADING_BOUNDARY.test(lines[activeEnd]!)
  ) {
    activeEnd++;
  }
  const activeLines = trimBlankLines(lines.slice(activeStart, activeEnd));

  return `${[...summaryLines, '', ...activeLines].join('\n')}\n`;
}
