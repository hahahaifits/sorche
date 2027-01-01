/**
 * Bootstrap Contract (v1.7 / v1.8)
 *
 * Two supported layout modes via `bootstrap.layout_mode`:
 *  - `default_v1.7`: clean repo root with SOrche state under `.sorche/`;
 *  - `custom_layout`: dogfooding `project-sorche` (for example `sorche_dir`
 *    equals `workspace`).
 *
 * Never hardcode `.sorche/` or `workspace/`: resolve `brief_dir` and
 * `sorche_dir` from `flow.json` (`bootstrap` block). The bootstrap gate stays
 * `=BLK` until required user signoff is recorded; after signoff, keys listed
 * in `freeze_after_signoff` are frozen.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { resolveContainedPath } from '../shared/safe-path';
import { runPreflight } from '../governance/governance-loader';

export type LayoutMode = 'default_v1.7' | 'custom_layout';

export interface BootstrapConfig {
  layout_mode: LayoutMode;
  /** Brief directory path relative to project root, e.g. `docs/brief`. */
  brief_dir: string;
  /** SOrche state directory relative to project root, e.g. `workspace` or `.sorche`. */
  sorche_dir: string;
  /** When true, `runBootstrapGate` remains `=BLK` until `approveBootstrap`. */
  require_user_signoff: boolean;
  /** Config keys frozen after signoff, e.g. `module_groups`, `sandbox`, `frozen_public_api`. */
  freeze_after_signoff: string[];
}

export interface BootstrapResult {
  ok: boolean;
  status: '=BLK' | 'READY';
  /** Paths created by `scaffoldRepoLayout` (relative to project root). */
  createdPaths: string[];
  issues: string[];
}

interface SignoffRecord {
  signoffBy: string;
  approvedAt: string;
  approved: true;
}

function normalizeRelativePath(value: string): string {
  const normalized = posix.normalize(value.trim().replace(/\\/g, '/'));
  if (
    normalized === '' ||
    normalized === '.' ||
    normalized.startsWith('/') ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    throw new Error(`Invalid relative path: ${value}`);
  }
  return normalized.replace(/\/+$/, '');
}

function ensureEmptyDirGitkeep(
  projectRoot: string,
  absoluteDir: string,
  relativeDir: string,
  createdPaths: string[],
): void {
  if (!existsSync(absoluteDir)) return;
  try {
    if (readdirSync(absoluteDir).length > 0) return;
  } catch {
    return;
  }
  const keepRel = posix.join(relativeDir, '.gitkeep');
  const keepAbs = resolveContainedPath(projectRoot, keepRel);
  if (!existsSync(keepAbs)) {
    writeFileSync(keepAbs, '', { encoding: 'utf8', flag: 'wx' });
    createdPaths.push(keepRel);
  }
}

/**
 * Create the v1.7/v1.8 directory layout under `projectRoot` from `flow.json`
 * config without overwriting any existing files or directories content.
 */
export async function scaffoldRepoLayout(
  projectRoot: string,
  config: BootstrapConfig,
): Promise<BootstrapResult> {
  const createdPaths: string[] = [];
  const issues: string[] = [];
  const dirsToCreate: string[] = [];
  const sorcheDir = normalizeRelativePath(config.sorche_dir);
  const briefDir = normalizeRelativePath(config.brief_dir);

  const sorcheSubdirs = [
    'skills',
    'governance/nodes',
    'knowledge/errors',
    'knowledge/registries',
    'runs',
    'worktrees',
    'state/scopes',
  ].map((subdir) => posix.join(sorcheDir, subdir));

  if (config.layout_mode === 'default_v1.7') {
    dirsToCreate.push(
      'src',
      'tests',
      briefDir,
      'docs/modules',
      ...sorcheSubdirs,
    );
  } else if (config.layout_mode === 'custom_layout') {
    dirsToCreate.push(...sorcheSubdirs);
  } else {
    return {
      ok: false,
      status: '=BLK',
      createdPaths,
      issues: [`Unsupported layout_mode: ${String(config.layout_mode)}`],
    };
  }

  for (const relativeDir of dirsToCreate) {
    let relative: string;
    let absolute: string;
    try {
      relative = normalizeRelativePath(relativeDir);
      absolute = resolveContainedPath(projectRoot, relative);
    } catch (error) {
      issues.push(
        `Invalid scaffold path ${relativeDir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }
    if (existsSync(absolute)) {
      try {
        const stat = await import('node:fs').then((fs) => fs.statSync(absolute));
        if (!stat.isDirectory()) {
          issues.push(`Existing non-directory path: ${relative}`);
        }
      } catch {
        issues.push(`Cannot inspect existing path: ${relative}`);
      }
      continue;
    }
    try {
      mkdirSync(absolute, { recursive: true });
      createdPaths.push(relative);
    } catch (error) {
      issues.push(
        `Failed to create ${relative}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  for (const relativeDir of dirsToCreate) {
    let relative: string;
    let absolute: string;
    try {
      relative = normalizeRelativePath(relativeDir);
      absolute = resolveContainedPath(projectRoot, relative);
    } catch {
      continue;
    }
    ensureEmptyDirGitkeep(projectRoot, absolute, relative, createdPaths);
  }

  return {
    ok: issues.length === 0,
    status: config.require_user_signoff ? '=BLK' : 'READY',
    createdPaths,
    issues,
  };
}

function signoffRelativePath(sorcheDir: string): string {
  return posix.join(normalizeRelativePath(sorcheDir), 'bootstrap-signoff.json');
}

function readValidSignoff(projectRoot: string, sorcheDir: string): boolean {
  try {
    const absolute = resolveContainedPath(
      projectRoot,
      signoffRelativePath(sorcheDir),
      { mustExist: true },
    );
    const parsed = JSON.parse(readFileSync(absolute, 'utf8')) as Partial<SignoffRecord>;
    return (
      parsed.approved === true &&
      typeof parsed.signoffBy === 'string' &&
      parsed.signoffBy.trim() !== '' &&
      typeof parsed.approvedAt === 'string'
    );
  } catch {
    return false;
  }
}

/**
 * Validate bootstrap readiness and return `=BLK` while user signoff is still
 * required, otherwise `READY`. Runs zero-token preflight first.
 */
export async function runBootstrapGate(
  projectRoot: string,
  config: BootstrapConfig,
): Promise<BootstrapResult> {
  const preflight = await runPreflight(projectRoot);
  if (!preflight.ok) {
    return {
      ok: false,
      status: '=BLK',
      createdPaths: [],
      issues: preflight.issues.map(
        (issue) => `${issue.code}: ${issue.message}`,
      ),
    };
  }
  if (
    config.require_user_signoff === true &&
    !readValidSignoff(projectRoot, config.sorche_dir)
  ) {
    return {
      ok: true,
      status: '=BLK',
      createdPaths: [],
      issues: [],
    };
  }
  return {
    ok: true,
    status: 'READY',
    createdPaths: [],
    issues: [],
  };
}

function resolveSorcheDirFromFlow(projectRoot: string): string {
  const rootAbs = resolve(projectRoot);
  const candidateRelatives = [
    '.sorche/flow.json',
    'workspace/flows/flow.json',
  ];
  const existing: string[] = [];
  for (const relativePath of candidateRelatives) {
    let absolutePath: string;
    try {
      absolutePath = resolveContainedPath(rootAbs, relativePath);
    } catch {
      continue;
    }
    if (existsSync(absolutePath)) existing.push(absolutePath);
  }
  if (existing.length === 0) {
    throw new Error('flow.json not found to resolve sorche_dir');
  }
  if (existing.length > 1) {
    throw new Error('Multiple flow.json files found to resolve sorche_dir');
  }
  const parsed = JSON.parse(readFileSync(existing[0]!, 'utf8')) as {
    bootstrap?: { sorche_dir?: unknown };
  };
  if (
    typeof parsed.bootstrap?.sorche_dir !== 'string' ||
    parsed.bootstrap.sorche_dir.trim() === ''
  ) {
    throw new Error('flow.json bootstrap.sorche_dir is missing');
  }
  return parsed.bootstrap.sorche_dir;
}

function atomicWriteSignoff(absolutePath: string, record: SignoffRecord): void {
  mkdirSync(dirname(absolutePath), { recursive: true });
  const tmp = `${absolutePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, 'w');
    writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, absolutePath);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failures during cleanup
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failures
    }
    throw error;
  }
}

/** Record user signoff and freeze the configured `freeze_after_signoff` keys. */
export async function approveBootstrap(
  projectRoot: string,
  signoffBy: string,
  sorcheDir?: string,
): Promise<void> {
  if (!signoffBy || signoffBy.trim() === '') {
    throw new Error('signoffBy must be non-empty');
  }
  const resolvedSorcheDir = sorcheDir ?? resolveSorcheDirFromFlow(projectRoot);
  const relative = signoffRelativePath(resolvedSorcheDir);
  const absolute = resolveContainedPath(projectRoot, relative);
  const record: SignoffRecord = {
    signoffBy: signoffBy.trim(),
    approvedAt: new Date().toISOString(),
    approved: true,
  };
  atomicWriteSignoff(absolute, record);
}
