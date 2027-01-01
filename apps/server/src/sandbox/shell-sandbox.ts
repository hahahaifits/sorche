/**
 * Shell Sandbox (v1.7)
 *
 * Wraps ONLY the worker's shell tool subprocess with `bwrap` (or the Windows
 * restricted-token driver). NEVER sandbox `opencode serve`: it needs outbound
 * network and the host-managed spend-limited API key.
 *
 * Hard isolation details:
 *  - `--unshare-net` for shell commands;
 *  - `--clearenv` plus a minimal env allowlist (`PATH`, dummy `HOME`, `TERM`,
 *    `LANG`);
 *  - fresh `--tmpfs /tmp`;
 *  - optional RO bind of the Bun runtime directory when the command needs Bun;
 *  - `--ro-bind /dev/null` or `--tmpfs` masking for `hard_denied_in_shell`;
 *  - blocked or out-of-budget recursive scans are logged to telemetry waste
 *    (never injected into AI context).
 *
 * Gate commands run host-side (`run_gate_outside_shell`), not through the
 * worker shell.
 */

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
}

export interface SandboxExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface SandboxDriver {
  kind: SandboxDriverKind;
  buildArgs(
    request: SandboxExecRequest,
    policy: ResolvedMountPolicy,
  ): string[];
  exec(
    request: SandboxExecRequest,
    policy: ResolvedMountPolicy,
  ): Promise<SandboxExecResult>;
}

/** Create the configured sandbox driver (`bwrap` or `win_restricted`). */
export function createSandboxDriver(_config: SandboxConfig): SandboxDriver {
  throw new Error('shell-sandbox: not implemented');
}

/**
 * Build `bwrap` argv for a shell request: `--unshare-net`, `--clearenv` with
 * env allowlist, fresh `/tmp`, mask/RO/RW mounts from `policy`, and
 * `hard_denied_in_shell` masking.
 */
export function buildBwrapArgs(
  _request: SandboxExecRequest,
  _policy: ResolvedMountPolicy,
  _config: SandboxConfig,
): string[] {
  throw new Error('shell-sandbox: not implemented');
}
