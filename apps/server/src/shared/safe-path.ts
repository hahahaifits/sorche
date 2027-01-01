/**
 * Symlink-safe project-root path containment helper.
 *
 * Pure node:path + node:fs (no domain imports). Rejects empty paths, absolute
 * POSIX paths, and Windows drive paths before any filesystem call. Lexical
 * containment is checked before any `existsSync`/`realpathSync` call, and the
 * resolved realpath is verified to stay inside the real project root, including
 * for non-existent files by checking their deepest existing ancestor.
 */

import { existsSync, realpathSync } from 'node:fs';
import {
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path';

export interface ResolveContainedPathOptions {
  /** Allow the project root itself as the target (default false). */
  allowRoot?: boolean;
  /** Throw when the target path does not exist (default false). */
  mustExist?: boolean;
}

function isAbsoluteHostPath(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(value)
  );
}

function verifyRealContainment(
  rootReal: string,
  targetAbs: string,
  originalPath: string,
  allowRoot: boolean,
): void {
  const targetExists = existsSync(targetAbs);
  if (targetExists) {
    const targetReal = realpathSync(targetAbs);
    const rel = relative(rootReal, targetReal);
    if (rel === '') {
      if (!allowRoot) {
        throw new Error(
          `Path escapes project root via symlink: ${originalPath}`,
        );
      }
      return;
    }
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(
        `Path escapes project root via symlink: ${originalPath}`,
      );
    }
    return;
  }

  // Target does not exist yet: verify the deepest existing ancestor's realpath.
  let ancestor = dirname(targetAbs);
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (!existsSync(ancestor)) return;
  const ancestorReal = realpathSync(ancestor);
  const rel = relative(rootReal, ancestorReal);
  if (
    rel !== '' &&
    (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
  ) {
    throw new Error(
      `Path escapes project root via symlink: ${originalPath}`,
    );
  }
}

export function resolveContainedPath(
  projectRoot: string,
  relativeOrCandidatePath: string,
  options: ResolveContainedPathOptions = {},
): string {
  const allowRoot = options.allowRoot === true;
  const mustExist = options.mustExist === true;

  if (
    typeof relativeOrCandidatePath !== 'string' ||
    relativeOrCandidatePath.trim() === ''
  ) {
    throw new Error('Path must be non-empty');
  }
  if (isAbsoluteHostPath(relativeOrCandidatePath)) {
    throw new Error(
      `Absolute paths are not allowed: ${relativeOrCandidatePath}`,
    );
  }

  const rootAbs = resolve(projectRoot);
  const normalizedInput = relativeOrCandidatePath.replace(/\\/g, '/');
  const targetAbs = resolve(rootAbs, normalizedInput);
  const lexicalRel = relative(rootAbs, targetAbs);
  if (lexicalRel === '') {
    if (!allowRoot) {
      throw new Error(`Path escapes project root: ${relativeOrCandidatePath}`);
    }
  } else if (
    lexicalRel === '..' ||
    lexicalRel.startsWith(`..${sep}`) ||
    isAbsolute(lexicalRel)
  ) {
    throw new Error(`Path escapes project root: ${relativeOrCandidatePath}`);
  }

  if (!existsSync(rootAbs)) {
    throw new Error(`Project root does not exist: ${projectRoot}`);
  }
  const rootReal = realpathSync(rootAbs);
  verifyRealContainment(rootReal, targetAbs, relativeOrCandidatePath, allowRoot);
  if (mustExist && !existsSync(targetAbs)) {
    throw new Error(`Path does not exist: ${relativeOrCandidatePath}`);
  }
  return targetAbs;
}
