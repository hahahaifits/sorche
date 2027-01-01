/**
 * Shared atomic JSON IO + per-workspace FIFO write lock for the Knowledge
 * layer. All knowledge JSON writes (`errors/**`, `_refs.json`,
 * `*.registry.json`, `*.requests.json`) go through `withWorkspaceLock` and
 * `atomicWriteJson` so concurrent writers are serialized per workspace and
 * readers never observe partial files.
 */

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

const workspaceQueues = new Map<string, Promise<void>>();

/** Serialize an async task in a FIFO queue keyed by resolved workspace root. */
export function withWorkspaceLock<T>(
  workspaceRoot: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = resolve(workspaceRoot).replace(/\\/g, '/');
  const previous = workspaceQueues.get(key) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(task);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  workspaceQueues.set(key, tail);
  void tail.then(() => {
    if (workspaceQueues.get(key) === tail) workspaceQueues.delete(key);
  });
  return result;
}

/**
 * Atomically write JSON: unique `.tmp` file -> write -> fsync -> close ->
 * rename. The `.tmp` file is removed if any step fails before rename.
 */
export function atomicWriteJson(absolutePath: string, value: unknown): void {
  mkdirSync(dirname(absolutePath), { recursive: true });
  const temporaryPath = `${absolutePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(temporaryPath, 'w');
    writeFileSync(fd, payload, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temporaryPath, absolutePath);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failures during cleanup
      }
    }
    try {
      rmSync(temporaryPath, { force: true });
    } catch {
      // ignore cleanup failures
    }
    throw error;
  }
}
