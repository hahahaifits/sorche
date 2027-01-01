/**
 * Lean Handoff Packets (Stage 4B Lane 1, v1.7/v1.8)
 *
 * Builds small, role-specific packets for the next worker step. Packets NEVER
 * include full transcripts, `ROADMAP.md` content, or raw `events.jsonl` trace
 * lines. Large diff / error-log payloads are byte-capped deterministically.
 */

export type HandoffRole =
  | 'planner'
  | 'tester'
  | 'executor_pass'
  | 'executor_fail';

export interface HandoffFix {
  verified_fix_summary: string;
  status?: 'active' | 'stale';
}

export interface HandoffInput {
  role: HandoffRole;
  /** Planner: structured plan / spec summary. */
  plan?: string;
  specSummary?: string;
  /** Recovery redirect focus slice (planner only). */
  fallbackSlice?: string;
  /** Tester: changed test file paths and diff summary. */
  changedTestFiles?: string[];
  diffSummary?: string;
  /** Executor: git diff and gate outcome. */
  diff?: string;
  exitCode?: number;
  errorLog?: string;
  /** Verified fixes available for `executor_fail` (stale dropped). */
  fixes?: HandoffFix[];
  maxDiffBytes?: number;
  maxErrorLogBytes?: number;
  maxErrorMatches?: number;
  /**
   * Accepted-but-ignored legacy fields: full transcripts, ROADMAP text, and
   * raw event streams must never enter a handoff packet.
   */
  transcript?: unknown;
  roadmap?: unknown;
  events?: unknown;
  eventsJsonl?: unknown;
}

export interface HandoffPacket {
  role: HandoffRole;
  content: string;
}

const DEFAULT_MAX_DIFF_BYTES = 8 * 1024;
const DEFAULT_MAX_ERROR_LOG_BYTES = 4 * 1024;
const DEFAULT_MAX_ERROR_MATCHES = 2;

function truncateUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (maxBytes < 0 || buffer.byteLength <= maxBytes) return text;
  return `${buffer.subarray(0, Math.max(0, maxBytes)).toString('utf8')}\n...[truncated]`;
}

function normalizeLine(value: string): string {
  return value.replace(/\r\n?/g, '\n').trim();
}

function isForbiddenContextLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === '') return false;
  return (
    /(^|[\\/\s`'"(])ROADMAP\.md($|[\s`'"),:;])/.test(trimmed) ||
    /(^|[\\/\s`'"(])events\.jsonl($|[\s`'"),:;])/.test(trimmed)
  );
}

function stripForbiddenLines(text: string): string {
  const lines = normalizeLine(text).split('\n');
  const kept = lines.filter((line) => !isForbiddenContextLine(line));
  return kept.join('\n').trim();
}

function buildPlannerPacket(input: HandoffInput): string {
  const parts: string[] = ['[handoff role=planner]'];
  const plan = stripForbiddenLines(input.plan ?? input.specSummary ?? '');
  if (plan) parts.push(`Plan/Spec:\n${plan}`);
  if (input.fallbackSlice && input.fallbackSlice.trim() !== '') {
    const slice = stripForbiddenLines(input.fallbackSlice);
    if (slice) parts.push(`Fallback recovery slice:\n${slice}`);
  }
  return parts.join('\n\n');
}

function buildTesterPacket(input: HandoffInput): string {
  const parts: string[] = ['[handoff role=tester]'];
  const files = (input.changedTestFiles ?? [])
    .map((file) => file.trim().replace(/\\/g, '/'))
    .filter((file) => file !== '' && !isForbiddenContextLine(file));
  if (files.length > 0) {
    parts.push(`Changed test files:\n${files.map((file) => `- ${file}`).join('\n')}`);
  }
  const summaryRaw = input.diffSummary ?? input.diff ?? '';
  const summary = stripForbiddenLines(summaryRaw);
  if (summary) {
    const capped = truncateUtf8(
      summary,
      input.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES,
    );
    parts.push(`Diff summary:\n${capped}`);
  }
  return parts.join('\n\n');
}

function buildExecutorPassPacket(input: HandoffInput): string {
  const parts: string[] = [
    '[handoff role=executor_pass]',
    `Gate exit code: ${input.exitCode ?? 0}`,
  ];
  const diff = stripForbiddenLines(input.diff ?? '');
  if (diff) {
    const capped = truncateUtf8(
      diff,
      input.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES,
    );
    parts.push(`Git diff:\n\`\`\`diff\n${capped}\n\`\`\``);
  }
  return parts.join('\n\n');
}

function buildExecutorFailPacket(input: HandoffInput): string {
  const parts: string[] = [
    '[handoff role=executor_fail]',
    `Gate exit code: ${input.exitCode ?? 1}`,
  ];
  const diff = stripForbiddenLines(input.diff ?? '');
  if (diff) {
    const capped = truncateUtf8(
      diff,
      input.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES,
    );
    parts.push(`Git diff:\n\`\`\`diff\n${capped}\n\`\`\``);
  }
  const errorLog = stripForbiddenLines(input.errorLog ?? '');
  if (errorLog) {
    const capped = truncateUtf8(
      errorLog,
      input.maxErrorLogBytes ?? DEFAULT_MAX_ERROR_LOG_BYTES,
    );
    parts.push(`Error log excerpt:\n${capped}`);
  }
  const maxFixes = Math.max(
    0,
    Math.trunc(input.maxErrorMatches ?? DEFAULT_MAX_ERROR_MATCHES),
  );
  const activeFixes = (input.fixes ?? [])
    .filter(
      (fix) =>
        fix.status !== 'stale' &&
        typeof fix.verified_fix_summary === 'string' &&
        fix.verified_fix_summary.trim() !== '',
    )
    .slice(0, maxFixes)
    .map((fix) => stripForbiddenLines(fix.verified_fix_summary))
    .filter((summary) => summary !== '');
  if (activeFixes.length > 0) {
    parts.push(
      `Active verified fixes (max ${maxFixes}):\n${activeFixes
        .map((summary, index) => `${index + 1}. ${summary}`)
        .join('\n')}`,
    );
  }
  return parts.join('\n\n');
}

/** Build a lean role-specific handoff packet (no transcripts/ROADMAP/events). */
export function buildHandoffPacket(input: HandoffInput): HandoffPacket {
  let content: string;
  switch (input.role) {
    case 'planner':
      content = buildPlannerPacket(input);
      break;
    case 'tester':
      content = buildTesterPacket(input);
      break;
    case 'executor_pass':
      content = buildExecutorPassPacket(input);
      break;
    case 'executor_fail':
      content = buildExecutorFailPacket(input);
      break;
    default:
      content = `[handoff role=${String(input.role)}]`;
      break;
  }
  return { role: input.role, content };
}
