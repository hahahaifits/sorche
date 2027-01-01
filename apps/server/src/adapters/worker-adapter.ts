/**
 * Cache-Safe Worker Adapter Contract (Stage 4B Lane 2)
 *
 * Defines the worker boundary used by Stage 4C concrete drivers and the
 * deterministic prompt assembler enforcing the Blueprint 3-slot cache order:
 *   1. static prefix  — AGENTS instructions + fixed role output contract;
 *   2. semi-static    — active PROGRESS slice (`Ringkasan` + `=ACT`);
 *   3. dynamic tail   — Resume Pointer, registry, docs, active fixes, skills,
 *                       fallback slice, and handoff (always appended last).
 *
 * Forbidden audit/governance artifacts are rejected before assembly with an
 * explicit `ContextExclusionError`.
 */

import { createHash } from 'node:crypto';

export interface ContextAttachment {
  label?: string;
  path?: string;
  sourcePath?: string;
  source?: string;
  file?: string;
  tags?: string[];
  status?: 'active' | 'stale' | string;
  humanOnly?: boolean;
  content?: string;
  [key: string]: unknown;
}

export type ContextSlotValue =
  | string
  | ContextAttachment
  | Array<string | ContextAttachment>
  | Record<string, unknown>
  | null
  | undefined;

export interface ErrorFixAttachment extends ContextAttachment {
  summary?: string;
  verified_fix_summary?: string;
  entry?: { status?: string; verified_fix_summary?: string };
}

export interface CacheSafePromptInput {
  role: string;
  agentsInstructions?: ContextSlotValue;
  progressActiveSlice?: ContextSlotValue;
  resumePointer?: ContextSlotValue;
  activeClusterRegistry?: ContextSlotValue;
  moduleDocSlice?: ContextSlotValue;
  errorFixes?: ContextSlotValue | ErrorFixAttachment[];
  skills?: ContextSlotValue;
  fallbackRecoverySlice?: ContextSlotValue;
  handoff?: ContextSlotValue;
}

export interface CacheSafePrompt {
  staticPrefix: string;
  semiStatic: string;
  dynamicTail: string;
  fullPrompt: string;
  staticPrefixHash: string;
  /** SHA-256 of Slot 1 + Slot 2, so a PROGRESS shift invalidates reuse. */
  cachePrefixHash: string;
}

export class ContextExclusionError extends Error {
  readonly artifact: string;
  readonly field: string;

  constructor(artifact: string, field: string) {
    super(
      `ContextExclusionError: forbidden artifact "${artifact}" in slot ${field}`,
    );
    this.name = 'ContextExclusionError';
    this.artifact = artifact;
    this.field = field;
  }
}

function matchForbiddenPath(text: string): string | null {
  const normalized = text
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^["'`]+|["'`]+$/g, '');
  if (normalized === '') return null;
  if (/\[human-only\]/i.test(normalized)) return '[human-only]';
  const withoutTag = normalized.replace(/\s*\[human-only\]\s*/gi, '').trim();
  const segments = withoutTag.split('/').filter(Boolean);
  const basename = segments[segments.length - 1] ?? withoutTag;
  if (/^ROADMAP\.md$/i.test(basename)) return 'ROADMAP.md';
  if (/^events\.jsonl$/i.test(basename)) return 'events.jsonl';
  if (/^PANDUAN-PENGISIAN\.md$/i.test(basename)) return 'PANDUAN-PENGISIAN.md';
  if (/^sorche\.db(?:[-.].*)?$/i.test(basename)) return 'sorche.db';
  for (const segment of segments) {
    if (/^\.env(?:$|[.*])/i.test(segment)) return '.env*';
  }
  return null;
}

function matchForbiddenContent(text: string, strict = true): string | null {
  // Check line-oriented path attachments inside plain strings without
  // rejecting legitimate prose references (e.g. AGENTS rules mentioning
  // that ROADMAP.md is never read).
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[-*]\s+/, '');
    if (line === '') continue;
    if (line === '[human-only]' || /^\[human-only\]\s*\S/.test(line)) {
      return '[human-only]';
    }
    const match = matchForbiddenPath(line);
    if (match) return match;
    if (!strict) continue;
    // Non-AGENTS slots must also reject paths smuggled inside JSON string
    // values or quoted/backticked tokens, e.g. {"path":".../ROADMAP.md"}.
    for (const token of extractQuotedTokens(line)) {
      const quotedMatch = matchForbiddenPath(token);
      if (quotedMatch) return quotedMatch;
    }
  }
  return null;
}

/** Extract quoted/backticked tokens (JSON string values) from one line. */
function extractQuotedTokens(line: string): string[] {
  const tokens: string[] = [];
  const pattern = /["'`]([^"'`\r\n]+)["'`]/g;
  let match: RegExpExecArray | null = pattern.exec(line);
  while (match !== null) {
    const token = match[1]?.trim() ?? '';
    if (token !== '') tokens.push(token);
    match = pattern.exec(line);
  }
  return tokens;
}

const METADATA_KEYS = new Set([
  'label',
  'path',
  'sourcePath',
  'source',
  'file',
  'filePath',
  'filename',
  'name',
  'id',
]);

const CONTENT_KEYS = new Set([
  'content',
  'text',
  'body',
  'summary',
  'verified_fix_summary',
  'diff',
  'message',
]);

function checkTag(tag: unknown, field: string): void {
  if (typeof tag !== 'string') return;
  if (/\[?human-only\]?/i.test(tag.trim())) {
    throw new ContextExclusionError('[human-only]', field);
  }
  const pathMatch = matchForbiddenPath(tag);
  if (pathMatch) throw new ContextExclusionError(pathMatch, field);
}

function scanSlotValue(value: unknown, field: string, strict = true): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    const match = matchForbiddenContent(value, strict);
    if (match) throw new ContextExclusionError(match, field);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) scanSlotValue(item, field, strict);
    return;
  }
  if (typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (record.humanOnly === true || record.human_only === true) {
    throw new ContextExclusionError('[human-only]', field);
  }
  for (const [key, item] of Object.entries(record)) {
    if (key === 'tags') {
      if (Array.isArray(item)) {
        for (const tag of item) checkTag(tag, field);
      } else {
        checkTag(item, field);
      }
      continue;
    }
    if (METADATA_KEYS.has(key) && typeof item === 'string') {
      const match = matchForbiddenPath(item);
      if (match) throw new ContextExclusionError(match, field);
      continue;
    }
    if (CONTENT_KEYS.has(key) && typeof item === 'string') {
      const match = matchForbiddenContent(item, strict);
      if (match) throw new ContextExclusionError(match, field);
      continue;
    }
    scanSlotValue(item, field, strict);
  }
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = sortKeysDeep(source[key]);
    }
    return sorted;
  }
  return value;
}

function renderSlotValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => renderSlotValue(item))
      .filter((part) => part !== '')
      .join('\n\n');
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const content =
      typeof record.content === 'string'
        ? record.content
        : typeof record.text === 'string'
          ? record.text
          : undefined;
    if (content !== undefined) {
      const labelRaw =
        record.label ?? record.path ?? record.sourcePath ?? record.source;
      const label = typeof labelRaw === 'string' ? labelRaw.trim() : '';
      return label !== '' ? `[${label}]\n${content}` : content;
    }
    return JSON.stringify(sortKeysDeep(record), null, 2);
  }
  return String(value);
}

function isStaleFix(fix: unknown): boolean {
  if (!fix || typeof fix !== 'object') return false;
  const record = fix as Record<string, unknown>;
  if (record.status === 'stale') return true;
  const entry = record.entry;
  if (
    entry &&
    typeof entry === 'object' &&
    (entry as { status?: unknown }).status === 'stale'
  ) {
    return true;
  }
  return false;
}

function normalizeFixList(errorFixes: unknown): unknown[] {
  if (!errorFixes) return [];
  if (Array.isArray(errorFixes)) return errorFixes;
  if (typeof errorFixes === 'object') {
    const record = errorFixes as Record<string, unknown>;
    if (Array.isArray(record.fixes)) return record.fixes;
  }
  return [errorFixes];
}

function renderFix(fix: unknown): string {
  if (typeof fix === 'string') return fix;
  if (!fix || typeof fix !== 'object') return '';
  const record = fix as Record<string, unknown>;
  const entry =
    record.entry && typeof record.entry === 'object'
      ? (record.entry as Record<string, unknown>)
      : undefined;
  const contentRaw =
    record.content ??
    record.verified_fix_summary ??
    record.summary ??
    entry?.verified_fix_summary;
  const content = typeof contentRaw === 'string' ? contentRaw.trim() : '';
  if (content !== '') return content;
  return renderSlotValue(fix);
}

function buildRoleOutputContract(role: string): string {
  return [
    `Output contract (${role}):`,
    '- Respond with a concise summary of changed files and the gate result.',
    '- On a blocked failure, emit an `error_report` JSON object matching schema fields:',
    '  {"report_id":"string","run_id":"string","from_node":"string","active_scope":"string|string[]","blocked_or_origin_path":"string","access_needed":"read_slice|write_fix|contract_change","error_type":"string","signature_hash":"optional string","excerpt":"string","reason":"sandbox_ro_blocked|unmapped_origin|cross_gate_dependency|outside_repo_error"}',
  ].join('\n');
}

/**
 * Assemble the strictly ordered 3-slot prompt and verify forbidden artifacts
 * were not attached in any slot.
 */
export function assembleCacheSafePrompt(
  input: CacheSafePromptInput,
): CacheSafePrompt {
  const slotFields: Array<[string, unknown]> = [
    ['agentsInstructions', input.agentsInstructions],
    ['progressActiveSlice', input.progressActiveSlice],
    ['resumePointer', input.resumePointer],
    ['activeClusterRegistry', input.activeClusterRegistry],
    ['moduleDocSlice', input.moduleDocSlice],
    ['errorFixes', input.errorFixes],
    ['skills', input.skills],
    ['fallbackRecoverySlice', input.fallbackRecoverySlice],
    ['handoff', input.handoff],
  ];
  for (const [field, value] of slotFields) {
    // The AGENTS slot is instruction prose and legitimately names forbidden
    // artifacts; every other slot must also reject quoted/JSON-embedded paths.
    scanSlotValue(value, field, field !== 'agentsInstructions');
  }

  const role = input.role.trim() || 'worker';
  const agents = renderSlotValue(input.agentsInstructions).trim();
  const staticPrefix = [agents, buildRoleOutputContract(role)]
    .filter((part) => part !== '')
    .join('\n\n');
  const semiStatic = renderSlotValue(input.progressActiveSlice);

  const dynamicSections: string[] = [];
  const resumePointer = renderSlotValue(input.resumePointer).trim();
  if (resumePointer !== '') {
    dynamicSections.push(`## Resume Pointer\n${resumePointer}`);
  }
  const activeClusterRegistry = renderSlotValue(
    input.activeClusterRegistry,
  ).trim();
  if (activeClusterRegistry !== '') {
    dynamicSections.push(
      `## Active Cluster Registry\n${activeClusterRegistry}`,
    );
  }
  const moduleDocSlice = renderSlotValue(input.moduleDocSlice).trim();
  if (moduleDocSlice !== '') {
    dynamicSections.push(`## Module Docs\n${moduleDocSlice}`);
  }
  const fixes = normalizeFixList(input.errorFixes)
    .filter((fix) => !isStaleFix(fix))
    .slice(0, 2)
    .map((fix) => renderFix(fix).trim())
    .filter((fix) => fix !== '');
  if (fixes.length > 0) {
    dynamicSections.push(
      `## Active Error Fixes\n${fixes
        .map((fix, index) => `${index + 1}. ${fix}`)
        .join('\n')}`,
    );
  }
  const skills = renderSlotValue(input.skills).trim();
  if (skills !== '') {
    dynamicSections.push(`## Skills\n${skills}`);
  }
  const fallbackRecoverySlice = renderSlotValue(
    input.fallbackRecoverySlice,
  ).trim();
  if (fallbackRecoverySlice !== '') {
    dynamicSections.push(
      `## Fallback Recovery Slice\n${fallbackRecoverySlice}`,
    );
  }
  const handoff = renderSlotValue(input.handoff).trim();
  if (handoff !== '') {
    dynamicSections.push(`## Handoff\n${handoff}`);
  }
  const dynamicTail = dynamicSections.join('\n\n');
  const fullPrompt = [staticPrefix, semiStatic, dynamicTail].join('\n\n');
  const staticPrefixHash = createHash('sha256')
    .update(staticPrefix, 'utf8')
    .digest('hex');
  const cachePrefixHash = createHash('sha256')
    .update(`${staticPrefix}\n\n${semiStatic}`, 'utf8')
    .digest('hex');

  return {
    staticPrefix,
    semiStatic,
    dynamicTail,
    fullPrompt,
    staticPrefixHash,
    cachePrefixHash,
  };
}

export interface WorkerSessionRequest {
  runId?: string;
  nodeId?: string;
  role?: string;
  model?: string;
  worktreePath?: string;
  [key: string]: unknown;
}

export interface WorkerTurnRequest {
  runId?: string;
  nodeId?: string;
  role?: string;
  model?: string;
  prompt?: string;
  cacheSafePrompt?: CacheSafePrompt;
  worktreePath?: string;
  turnIndex?: number;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface WorkerEvent {
  type: string;
  timestamp?: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface WorkerTurnResult {
  ok: boolean;
  status?: string;
  exitCode?: number;
  interrupted?: boolean;
  events: WorkerEvent[];
  output?: string;
  error?: string;
  [key: string]: unknown;
}

export interface WorkerAdapter {
  name: string;
  startSession(request?: WorkerSessionRequest): Promise<void>;
  runTurn(request: WorkerTurnRequest): Promise<WorkerTurnResult>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export interface MockTurnScript {
  events?: WorkerEvent[];
  result?: Partial<WorkerTurnResult>;
  delayMs?: number;
}

export interface MockWorkerAdapterOptions {
  name?: string;
  /** Events emitted by every turn when `turns` is not provided. */
  events?: WorkerEvent[];
  /** Scripted per-turn events/results. */
  turns?: MockTurnScript[];
  /** Default delay before a turn resolves (enables interrupt tests). */
  delayMs?: number;
}

/** Deterministic in-process adapter for engine/runner tests (no network). */
export class MockWorkerAdapter implements WorkerAdapter {
  readonly name: string;
  readonly recordedRequests: WorkerTurnRequest[] = [];
  started = false;
  closed = false;
  interrupted = false;

  private readonly options: MockWorkerAdapterOptions;
  private turnCounter = 0;
  private interruptWaiters = new Set<() => void>();

  constructor(options: MockWorkerAdapterOptions = {}) {
    this.options = options;
    this.name = options.name ?? 'mock-worker';
  }

  async startSession(_request?: WorkerSessionRequest): Promise<void> {
    this.started = true;
    this.interrupted = false;
  }

  async runTurn(request: WorkerTurnRequest): Promise<WorkerTurnResult> {
    if (this.closed) {
      throw new Error(`WorkerAdapter "${this.name}" is closed`);
    }
    this.recordedRequests.push(request);
    const script: MockTurnScript =
      this.options.turns?.[this.turnCounter] ??
      (this.options.turns && this.options.turns.length > 0
        ? this.options.turns[this.options.turns.length - 1]!
        : {
            events: this.options.events ?? [],
            delayMs: this.options.delayMs,
          });
    this.turnCounter++;
    const delayMs = Math.max(0, script.delayMs ?? this.options.delayMs ?? 0);
    const wasInterruptedBefore = this.interrupted;

    if (delayMs > 0 && request.signal?.aborted !== true) {
      await new Promise<void>((resolve) => {
        const finish = (): void => {
          clearTimeout(timer);
          this.interruptWaiters.delete(onInterrupt);
          resolve();
        };
        const onInterrupt = (): void => finish();
        const timer = setTimeout(finish, delayMs);
        this.interruptWaiters.add(onInterrupt);
        if (this.interrupted) finish();
      });
    }

    if (
      wasInterruptedBefore ||
      this.interrupted ||
      request.signal?.aborted === true
    ) {
      this.interrupted = false;
      const events = [
        ...(script.events ?? []),
        { type: 'status', payload: { status: 'interrupted' } },
      ];
      return {
        ...script.result,
        ok: false,
        status: 'interrupted',
        interrupted: true,
        events,
      };
    }

    const result = script.result ?? {};
    return {
      ok: true,
      status: 'completed',
      ...result,
      events: result.events ?? script.events ?? [],
    };
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    for (const waiter of [...this.interruptWaiters]) {
      waiter();
    }
    this.interruptWaiters.clear();
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const waiter of [...this.interruptWaiters]) {
      waiter();
    }
    this.interruptWaiters.clear();
  }
}

export function createMockWorkerAdapter(
  options: MockWorkerAdapterOptions = {},
): MockWorkerAdapter {
  return new MockWorkerAdapter(options);
}
