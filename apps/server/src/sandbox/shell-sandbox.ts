/**
 * Shell Sandbox (v1.7 / v1.8)
 *
 * Wraps ONLY the worker's shell tool subprocess with `bwrap` (or the Windows
 * restricted-token driver). NEVER sandbox `opencode serve`: it needs outbound
 * network and the host-managed spend-limited API key.
 *
 * Hard isolation details:
 *  - `--die-with-parent`, PID/IPC namespaces, `--unshare-net` (when
 *    `network_in_shell` is false), and `--clearenv`;
 *  - minimal env allowlist (`PATH`, dummy `HOME`, `TERM`, `LANG`, optional
 *    `TMPDIR` / `SORCHE_LANE_PORT`), never host secrets;
 *  - fresh `--tmpfs /tmp`, `/proc`, `/dev`, minimal RO system dirs, and
 *    RO-bound Bun runtime directory;
 *  - worktree baseline RO, concrete `rwPaths` bound RW, then `maskedPaths`
 *    LAST so masks always win over RW/RO binds;
 *  - blocked or out-of-budget recursive scans return structured violations
 *    for telemetry waste tracking (never injected into AI context).
 */

import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  normalize,
  relative,
  resolve,
} from 'node:path';
import { resolveContainedPath } from '../shared/safe-path';
import type { ResolvedMountPolicy } from './path-policy';

export type SandboxDriverKind = 'bwrap' | 'win_restricted';

export type InRepoOutOfScopeMode = 'ro_slice_only' | 'hidden';

export interface SandboxConfig {
  driver: SandboxDriverKind;
  outside_repo: 'deny';
  network_in_shell: boolean;
  strip_env_secrets: boolean;
  run_gate_outside_shell: boolean;
  in_repo_out_of_scope_mode: InRepoOutOfScopeMode;
  block_unscoped_recursive_scan: boolean;
  /** Paths/globs masked or null-bound inside the shell (never readable). */
  hard_denied_in_shell: string[];
}

export interface SandboxExecRequest {
  /** Executable or shell command to run inside the sandbox. */
  command: string;
  args?: string[];
  /** Working directory inside the sandbox mount namespace (optional). */
  cwd?: string;
  /** Extra non-secret env values allowed by policy (optional). */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Optional overridden Bun runtime directory (RO-bound). */
  bunBinDir?: string;
}

export interface SandboxExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  pid?: number;
  pgid?: number;
  procStartTime?: string;
  violation?: string;
  waste?: {
    kind: string;
    command: string;
  };
}

export interface SandboxDriver {
  kind: SandboxDriverKind;
  /** Build shell command args using the supplied policy. */
  buildArgs(
    request: SandboxExecRequest,
    policy: ResolvedMountPolicy,
  ): string[];
  exec(
    request: SandboxExecRequest,
    policy: ResolvedMountPolicy,
  ): Promise<SandboxExecResult>;
}

export class NotImplementedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotImplementedError';
  }
}

const SANDBOX_HOME = '/tmp/sorche-home';
const SANDBOX_BUN_DIR = '/opt/bun-ro';
const OUTPUT_CAP_BYTES = 64 * 1024;

function isHostAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
}

function inferWorktreeRoot(policy: ResolvedMountPolicy): string {
  const allPaths = [
    ...policy.roPaths,
    ...policy.rwPaths,
    ...policy.maskedPaths,
  ].filter(isHostAbsolutePath);
  for (const candidate of policy.roPaths) {
    if (!isHostAbsolutePath(candidate)) continue;
    if (!existsSync(candidate)) continue;
    try {
      if (!statSync(candidate).isDirectory()) continue;
    } catch {
      continue;
    }
    const prefix = candidate.replace(/\/+$/, '');
    if (
      allPaths.every(
        (candidatePath) =>
          candidatePath === prefix ||
          candidatePath.startsWith(`${prefix}/`),
      )
    ) {
      return prefix;
    }
  }
  if (allPaths.length === 0) return resolve(process.cwd());
  let commonParts = allPaths[0]!.replace(/\\/g, '/').split('/');
  for (const candidatePath of allPaths.slice(1)) {
    const parts = candidatePath.replace(/\\/g, '/').split('/');
    let index = 0;
    while (
      index < commonParts.length &&
      index < parts.length &&
      commonParts[index] === parts[index]
    ) {
      index++;
    }
    commonParts = commonParts.slice(0, index);
  }
  const common = commonParts.join('/') || '/';
  return common === '' ? '/' : common;
}

function normalizeAbsoluteOrRoot(root: string, candidate: string): string {
  if (isHostAbsolutePath(candidate)) return candidate.replace(/\\/g, '/');
  return resolve(root, candidate).replace(/\\/g, '/');
}

function resolveBunRuntimeDir(request: SandboxExecRequest): string | null {
  const provided = request.bunBinDir ?? request.env?.BUN_BIN_DIR;
  if (provided && isHostAbsolutePath(provided) && existsSync(provided)) {
    try {
      if (statSync(provided).isDirectory()) return provided;
    } catch {
      // fall through
    }
  }
  try {
    const real = realpathSync(process.execPath);
    if (basename(real) === 'bun') return dirname(real);
  } catch {
    // fall through
  }
  return null;
}

function systemMountArgs(): string[] {
  const args: string[] = [];
  for (const pathValue of ['/usr', '/bin', '/lib', '/lib64']) {
    if (existsSync(pathValue)) {
      args.push('--ro-bind', pathValue, pathValue);
    }
  }
  for (const pathValue of ['/etc/alternatives', '/etc/ld.so.cache']) {
    if (existsSync(pathValue)) {
      args.push('--ro-bind', pathValue, pathValue);
    }
  }
  return args;
}

/**
 * Build `bwrap` argv for a shell request: namespace isolation, clearenv with a
 * minimal allowlist, RO system + Bun runtime + worktree baseline, RW binds for
 * concrete `policy.rwPaths`, and masks for `policy.maskedPaths` LAST.
 */
export function buildBwrapArgs(
  request: SandboxExecRequest,
  policy: ResolvedMountPolicy,
  config: SandboxConfig,
): string[] {
  const worktreeRoot = inferWorktreeRoot(policy);
  const args: string[] = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
  ];
  if (config.network_in_shell === false) {
    args.push('--unshare-net');
  }
  args.push('--clearenv');

  const bunRuntimeDir = resolveBunRuntimeDir(request);
  const pathEntries = [
    ...(bunRuntimeDir ? [SANDBOX_BUN_DIR] : []),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  args.push(
    '--setenv',
    'PATH',
    pathEntries.join(':'),
    '--setenv',
    'HOME',
    SANDBOX_HOME,
    '--setenv',
    'TERM',
    'xterm-256color',
    '--setenv',
    'LANG',
    'C.UTF-8',
  );

  const requestedTmpdir = request.env?.TMPDIR;
  let sandboxTmpdir: string | null = null;
  if (
    typeof requestedTmpdir === 'string' &&
    requestedTmpdir.trim() !== '' &&
    requestedTmpdir.startsWith('/tmp') &&
    !requestedTmpdir.split('/').includes('..')
  ) {
    sandboxTmpdir = normalize(requestedTmpdir);
    args.push('--setenv', 'TMPDIR', sandboxTmpdir);
  }
  const lanePort = request.env?.SORCHE_LANE_PORT;
  if (typeof lanePort === 'string' && /^\d+$/.test(lanePort.trim())) {
    const parsedPort = Number(lanePort.trim());
    if (
      Number.isInteger(parsedPort) &&
      parsedPort >= 1024 &&
      parsedPort <= 65535
    ) {
      args.push('--setenv', 'SORCHE_LANE_PORT', String(parsedPort));
    }
  }

  args.push(
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--dir',
    SANDBOX_HOME,
  );
  if (
    sandboxTmpdir &&
    sandboxTmpdir !== '/tmp' &&
    sandboxTmpdir.startsWith('/tmp/')
  ) {
    args.push('--dir', sandboxTmpdir);
  }
  args.push(...systemMountArgs());

  if (bunRuntimeDir) {
    args.push('--ro-bind', bunRuntimeDir, SANDBOX_BUN_DIR);
  }

  // Mount order guarantees explicit RO locks (tests/, PROGRESS.md) win over
  // any overlapping RW bind, and masks strictly win over everything.
  args.push('--ro-bind', worktreeRoot, worktreeRoot);

  const seenRw = new Set<string>();
  for (const rwPath of policy.rwPaths) {
    const resolvedPath = normalizeAbsoluteOrRoot(worktreeRoot, rwPath);
    if (seenRw.has(resolvedPath)) continue;
    if (!existsSync(resolvedPath)) continue;
    seenRw.add(resolvedPath);
    args.push('--bind', resolvedPath, resolvedPath);
  }

  const seenRo = new Set<string>([worktreeRoot]);
  for (const roPath of policy.roPaths) {
    const resolvedPath = normalizeAbsoluteOrRoot(worktreeRoot, roPath);
    if (seenRo.has(resolvedPath)) continue;
    if (!existsSync(resolvedPath)) continue;
    seenRo.add(resolvedPath);
    args.push('--ro-bind', resolvedPath, resolvedPath);
  }

  // Masks MUST come after all RW/RO binds so masking always wins.
  const seenMasks = new Set<string>();
  for (const maskedPath of policy.maskedPaths) {
    const resolvedPath = normalizeAbsoluteOrRoot(worktreeRoot, maskedPath);
    if (seenMasks.has(resolvedPath)) continue;
    seenMasks.add(resolvedPath);
    let isDirectory = false;
    if (existsSync(resolvedPath)) {
      try {
        isDirectory = lstatSync(resolvedPath).isDirectory();
      } catch {
        isDirectory = false;
      }
    }
    if (isDirectory) {
      args.push('--tmpfs', resolvedPath);
    } else {
      args.push('--ro-bind', '/dev/null', resolvedPath);
    }
  }

  let chdirPath = worktreeRoot;
  if (request.cwd && request.cwd.trim() !== '') {
    const rawCwd = request.cwd.trim().replace(/\\/g, '/');
    const rootAbs = resolve(worktreeRoot);
    if (isAbsolute(rawCwd)) {
      const rel = relative(rootAbs, resolve(rawCwd)).replace(/\\/g, '/');
      if (
        rel === '..' ||
        rel.startsWith('../') ||
        isAbsolute(rel)
      ) {
        throw new Error(
          `Sandbox cwd escapes worktreeRoot: ${request.cwd}`,
        );
      }
      if (rel === '') {
        chdirPath = rootAbs;
      } else {
        chdirPath = resolveContainedPath(rootAbs, rel, {
          allowRoot: true,
        });
      }
    } else {
      const cleaned = rawCwd.replace(/^\.\/+/, '');
      if (cleaned === '' || cleaned === '.') {
        chdirPath = rootAbs;
      } else {
        try {
          chdirPath = resolveContainedPath(rootAbs, cleaned, {
            allowRoot: true,
          });
        } catch (error) {
          throw new Error(
            `Sandbox cwd escapes worktreeRoot: ${request.cwd}`,
            { cause: error },
          );
        }
      }
    }
  }
  args.push(
    '--chdir',
    chdirPath,
    '--',
    request.command,
    ...(request.args ?? []),
  );
  return args;
}

function detectUnscopedRecursiveScan(
  request: SandboxExecRequest,
): string | null {
  const args = request.args ?? [];
  const commandBase = basename(request.command);
  let commandText: string;
  if (
    ['sh', 'bash', 'dash', 'zsh'].includes(commandBase) &&
    args.some((arg) => arg === '-c' || arg === '-lc' || arg === '-ec')
  ) {
    commandText = args.join(' ');
  } else {
    commandText = [request.command, ...args].join(' ');
  }
  const rootArgument = String.raw`\s(?:\/|["']\/["']?)(?=\s|$|[;&|])`;
  if (new RegExp(`${String.raw`\bfind\b`}[^\\n;&|]*${rootArgument}`).test(commandText)) {
    return `find /`;
  }
  if (
    new RegExp(
      `${String.raw`\b(?:grep|egrep|fgrep)\b`}[^\\n;&|]*(?:--recursive\\b|-[A-Za-z]*[rR][A-Za-z]*)[^\\n;&|]*${rootArgument}`,
    ).test(commandText)
  ) {
    return `grep -r /`;
  }
  if (new RegExp(`${String.raw`\brg\b`}[^\\n;&|]*${rootArgument}`).test(commandText)) {
    return `rg /`;
  }
  return null;
}

async function readStreamCapped(
  stream: ReadableStream<Uint8Array> | null | undefined,
): Promise<string> {
  if (!stream) return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = '';
  let storedBytes = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (storedBytes < OUTPUT_CAP_BYTES) {
        const remaining = OUTPUT_CAP_BYTES - storedBytes;
        const slice = value.subarray(0, remaining);
        output += decoder.decode(slice, { stream: true });
        storedBytes += slice.byteLength;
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

function readProcessMetadata(pid: number): {
  pgid?: number;
  procStartTime?: string;
} {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeIndex = stat.lastIndexOf(')');
    if (closeIndex < 0) return {};
    const rest = stat.slice(closeIndex + 2).trim().split(' ');
    const pgid = Number(rest[2]);
    const startTime = rest[19];
    return {
      ...(Number.isFinite(pgid) ? { pgid } : {}),
      ...(startTime ? { procStartTime: startTime } : {}),
    };
  } catch {
    return {};
  }
}

function killProcessTree(pid: number, proc: ReturnType<typeof Bun.spawn>): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // ignore if no separate process group
  }
  try {
    proc.kill('SIGKILL');
  } catch {
    // process may already be gone
  }
}

/** Create the configured sandbox driver (`bwrap` or `win_restricted`). */
export function createSandboxDriver(config: SandboxConfig): SandboxDriver {
  if (config.driver === 'win_restricted') {
    throw new NotImplementedError(
      'win_restricted sandbox driver is not implemented on this platform (Linux)',
    );
  }
  return {
    kind: 'bwrap',
    buildArgs(request, policy) {
      return buildBwrapArgs(request, policy, config);
    },
    async exec(request, policy) {
      if (config.block_unscoped_recursive_scan === true) {
        const violation = detectUnscopedRecursiveScan(request);
        if (violation) {
          const command = [request.command, ...(request.args ?? [])].join(' ');
          return {
            exitCode: 126,
            stdout: '',
            stderr: `Blocked unscoped recursive scan (${violation}): ${command}`,
            timedOut: false,
            violation: 'unscoped_recursive_scan',
            waste: { kind: 'unscoped_recursive_scan', command },
          };
        }
      }
      const args = buildBwrapArgs(request, policy, config);
      const minimalParentEnv: Record<string, string> = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
      };
      let proc: ReturnType<typeof Bun.spawn>;
      try {
        proc = Bun.spawn(['bwrap', ...args], {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
          env: minimalParentEnv,
          detached: true,
        });
      } catch (error) {
        return {
          exitCode: 127,
          stdout: '',
          stderr: `Failed to spawn bwrap: ${
            error instanceof Error ? error.message : String(error)
          }`,
          timedOut: false,
        };
      }
      const pid = proc.pid;
      const metadata = readProcessMetadata(pid);
      let timedOut = false;
      const timeoutMs = request.timeoutMs ?? 30_000;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          killProcessTree(pid, proc);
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
        const [stdout, stderr] = await Promise.all([
          stdoutPromise,
          stderrPromise,
        ]);
        const exitCode = timedOut
          ? 137
          : (proc.exitCode ?? finalExit ?? null);
        return {
          exitCode,
          stdout,
          stderr,
          timedOut,
          pid,
          ...(metadata.pgid !== undefined ? { pgid: metadata.pgid } : {}),
          ...(metadata.procStartTime !== undefined
            ? { procStartTime: metadata.procStartTime }
            : {}),
        };
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }
    },
  };
}
