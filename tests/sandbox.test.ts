import { describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  checkRedirectLimit,
  parseErrorReport,
  ErrorReportValidationError,
  type ErrorRecoveryConfig,
} from '../apps/server/src/engine/error-report';
import {
  isPathDenied,
  resolveMountPolicy,
  type ResolvedMountPolicy,
} from '../apps/server/src/sandbox/path-policy';
import {
  buildBwrapArgs,
  createSandboxDriver,
  NotImplementedError,
  type SandboxConfig,
} from '../apps/server/src/sandbox/shell-sandbox';

const baseSandboxConfig: SandboxConfig = {
  driver: 'bwrap',
  outside_repo: 'deny',
  network_in_shell: false,
  strip_env_secrets: true,
  run_gate_outside_shell: true,
  in_repo_out_of_scope_mode: 'ro_slice_only',
  block_unscoped_recursive_scan: true,
  hard_denied_in_shell: [
    'workspace/governance/ROADMAP.md',
    'workspace/runs/**',
    'sorche.db*',
    '.env*',
  ],
};

function createPolicyFixture(): { base: string; worktreeRoot: string } {
  const base = mkdtempSync(join('/tmp', 'sorche-sandbox-test-'));
  const worktreeRoot = join(base, 'wt');
  mkdirSync(join(worktreeRoot, 'src'), { recursive: true });
  mkdirSync(join(worktreeRoot, 'tests'), { recursive: true });
  mkdirSync(join(worktreeRoot, 'docs/brief'), { recursive: true });
  mkdirSync(join(worktreeRoot, 'docs/drafts'), { recursive: true });
  mkdirSync(join(worktreeRoot, 'workspace/governance/docs'), {
    recursive: true,
  });
  mkdirSync(join(worktreeRoot, 'workspace/runs/run-1'), { recursive: true });
  writeFileSync(join(worktreeRoot, 'src/feature.ts'), 'export const value = 1;\n');
  writeFileSync(
    join(worktreeRoot, 'tests/feature.test.ts'),
    'export const testValue = 1;\n',
  );
  writeFileSync(join(worktreeRoot, 'docs/brief/brief.md'), '# Brief\n');
  writeFileSync(
    join(worktreeRoot, 'docs/drafts/plan.md'),
    '# Draft plan\n',
  );
  writeFileSync(
    join(worktreeRoot, 'docs/PROGRESS.md'),
    '# PROGRESS: test\n',
  );
  writeFileSync(
    join(worktreeRoot, 'workspace/governance/docs/PROGRESS.md'),
    '# PROGRESS: workspace\n',
  );
  writeFileSync(
    join(worktreeRoot, 'workspace/governance/ROADMAP.md'),
    '# ROADMAP: workspace\n',
  );
  writeFileSync(
    join(worktreeRoot, 'workspace/runs/run-1/events.jsonl'),
    '{"event":"test"}\n',
  );
  writeFileSync(join(worktreeRoot, '.env'), 'DUMMY_SECRET=do-not-read\n');
  writeFileSync(join(worktreeRoot, 'ROADMAP.md'), '# ROADMAP: root\n');
  return { base, worktreeRoot };
}

describe('path-policy', () => {
  test('isPathDenied handles exact, prefixes, globs, filename wildcards, traversal', () => {
    expect(isPathDenied('sorche.db', ['sorche.db'])).toBe(true);
    expect(isPathDenied('sorche.db-wal', ['sorche.db*'])).toBe(true);
    expect(isPathDenied('workspace/runs/run-1/events.jsonl', ['workspace/runs/**'])).toBe(true);
    expect(isPathDenied('./workspace/runs/run-1/events.jsonl', ['workspace/runs/**'])).toBe(true);
    expect(isPathDenied('tests/a.test.ts', ['tests/**'])).toBe(true);
    expect(isPathDenied('tests', ['tests'])).toBe(true);
    expect(isPathDenied('tests/a.test.ts', ['tests'])).toBe(true);
    expect(isPathDenied('nested/.env.local', ['.env*'])).toBe(true);
    expect(isPathDenied('apps/.env', ['.env*'])).toBe(true);
    expect(isPathDenied('tests\\a.test.ts', ['tests/**'])).toBe(true);
    expect(isPathDenied('src/a.ts', ['tests/**', '.env*'])).toBe(false);
    expect(isPathDenied('../outside', [])).toBe(true);
    expect(isPathDenied('tests/../src/a.ts', ['tests/**'])).toBe(true);
  });

  test('executor cannot get RW on tests, PROGRESS, ROADMAP, .env, docs/brief', () => {
    const { base, worktreeRoot } = createPolicyFixture();
    try {
      const policy = resolveMountPolicy(
        'executor',
        [
          'src',
          'tests',
          'docs/brief',
          'docs/PROGRESS.md',
          'workspace/governance/docs/PROGRESS.md',
          '.env',
          'ROADMAP.md',
        ],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      expect(policy.rwPaths).toEqual([join(worktreeRoot, 'src')]);
      expect(policy.rwPaths.some((p) => p.includes('/tests'))).toBe(false);
      expect(policy.rwPaths.some((p) => p.includes('PROGRESS'))).toBe(false);
      expect(policy.rwPaths.some((p) => p.includes('ROADMAP'))).toBe(false);
      expect(policy.rwPaths.some((p) => p.includes('.env'))).toBe(false);
      expect(policy.rwPaths.some((p) => p.includes('docs/brief'))).toBe(false);

      expect(policy.maskedPaths).toContain(join(worktreeRoot, '.env'));
      expect(policy.maskedPaths).toContain(join(worktreeRoot, 'ROADMAP.md'));
      expect(policy.maskedPaths).toContain(join(worktreeRoot, 'docs/brief'));
      expect(policy.maskedPaths).toContain(
        join(worktreeRoot, 'workspace/governance/ROADMAP.md'),
      );
      expect(policy.maskedPaths).toContain(
        join(worktreeRoot, 'workspace/runs'),
      );
      expect(policy.deniedPaths).toEqual(policy.maskedPaths);

      expect(policy.roPaths).toContain(worktreeRoot);
      expect(policy.roPaths).toContain(join(worktreeRoot, 'tests'));
      expect(policy.roPaths).toContain(
        join(worktreeRoot, 'docs/PROGRESS.md'),
      );
      expect(policy.roPaths).toContain(
        join(worktreeRoot, 'workspace/governance/docs/PROGRESS.md'),
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('tester gets RW only on tests; planner draft docs RW only in activeScope', () => {
    const { base, worktreeRoot } = createPolicyFixture();
    try {
      const testerPolicy = resolveMountPolicy(
        'tester',
        ['src'],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      expect(testerPolicy.rwPaths).toContain(join(worktreeRoot, 'tests'));
      expect(testerPolicy.rwPaths).not.toContain(join(worktreeRoot, 'src'));
      expect(testerPolicy.roPaths).toContain(join(worktreeRoot, 'src'));
      expect(testerPolicy.roPaths).toContain(
        join(worktreeRoot, 'docs/PROGRESS.md'),
      );

      const plannerPolicy = resolveMountPolicy(
        'planner',
        [
          'src/feature.ts',
          'tests/feature.test.ts',
          'docs/brief/brief.md',
          'docs/PROGRESS.md',
          'docs/drafts/plan.md',
        ],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      expect(plannerPolicy.rwPaths).toContain(
        join(worktreeRoot, 'docs/drafts/plan.md'),
      );
      for (const forbidden of [
        'src/feature.ts',
        'tests/feature.test.ts',
        'docs/brief/brief.md',
        'docs/PROGRESS.md',
      ]) {
        expect(
          plannerPolicy.rwPaths.some((candidate) =>
            candidate.endsWith(forbidden),
          ),
        ).toBe(false);
      }
      expect(plannerPolicy.roPaths).toContain(
        join(worktreeRoot, 'docs/brief'),
      );
      expect(plannerPolicy.roPaths).toContain(
        join(worktreeRoot, 'docs/PROGRESS.md'),
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('normalizes activeScope globs, skips missing bases, and rejects root-wide globs', () => {
    const { base, worktreeRoot } = createPolicyFixture();
    try {
      const globPolicy = resolveMountPolicy(
        'executor',
        ['src/**'],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      expect(globPolicy.rwPaths).toEqual([join(worktreeRoot, 'src')]);

      const missingBasePolicy = resolveMountPolicy(
        'executor',
        ['src/new-feature/**'],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      expect(missingBasePolicy.rwPaths).toEqual([]);

      for (const rootGlob of ['**', '*', '.', './', '/']) {
        expect(() =>
          resolveMountPolicy(
            'executor',
            [rootGlob],
            baseSandboxConfig,
            base,
            worktreeRoot,
          ),
        ).toThrow(/Root-wide|activeScope/i);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('executor activeScope docs is rejected before docs/PROGRESS.md or docs/brief exist', () => {
    const base = mkdtempSync(join('/tmp', 'sorche-sandbox-test-'));
    const worktreeRoot = join(base, 'wt');
    try {
      mkdirSync(join(worktreeRoot, 'docs'), { recursive: true });
      mkdirSync(join(worktreeRoot, 'src'), { recursive: true });
      writeFileSync(join(worktreeRoot, 'docs/notes.md'), '# Notes\n');
      const policy = resolveMountPolicy(
        'executor',
        ['docs'],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      expect(policy.rwPaths).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('rejects symlink escape inside activeScope', () => {
    const { base, worktreeRoot } = createPolicyFixture();
    const outside = mkdtempSync(join('/tmp', 'sorche-sandbox-test-outside-'));
    try {
      const outsideFile = join(outside, 'secret.txt');
      writeFileSync(outsideFile, 'outside secret\n');
      symlinkSync(outsideFile, join(worktreeRoot, 'src/escape.ts'));
      expect(() =>
        resolveMountPolicy(
          'executor',
          ['src/escape.ts'],
          baseSandboxConfig,
          base,
          worktreeRoot,
        ),
      ).toThrow(/escapes project root|symlink/i);

      mkdirSync(join(outside, 'dir'));
      symlinkSync(join(outside, 'dir'), join(worktreeRoot, 'escape-dir'));
      expect(() =>
        resolveMountPolicy(
          'executor',
          ['escape-dir'],
          baseSandboxConfig,
          base,
          worktreeRoot,
        ),
      ).toThrow(/escapes project root|symlink/i);
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('shell-sandbox', () => {
  test('buildBwrapArgs sets isolation, env allowlist, and masks after RW binds', () => {
    const { base, worktreeRoot } = createPolicyFixture();
    try {
      const policy: ResolvedMountPolicy = resolveMountPolicy(
        'executor',
        ['src'],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      const args = buildBwrapArgs(
        {
          command: '/usr/bin/sh',
          args: ['-c', 'true'],
          env: {
            TMPDIR: '/tmp/lane-a',
            SORCHE_LANE_PORT: '4123',
            SORCHE_MASTER_SECRET: 'must-not-appear',
          },
        },
        policy,
        baseSandboxConfig,
      );
      expect(args[0]).toBe('--die-with-parent');
      expect(args).toContain('--unshare-pid');
      expect(args).toContain('--unshare-ipc');
      expect(args).toContain('--unshare-net');
      expect(args).toContain('--clearenv');
      expect(args).toContain('--setenv');
      const pathIndex = args.indexOf('PATH');
      expect(pathIndex).toBeGreaterThanOrEqual(0);
      expect(args[pathIndex + 1]).toContain('/opt/bun-ro');
      expect(args).toContain('HOME');
      expect(args).toContain('/tmp/sorche-home');
      expect(args).toContain('TMPDIR');
      expect(args).toContain('/tmp/lane-a');
      expect(args).toContain('SORCHE_LANE_PORT');
      expect(args).toContain('4123');
      expect(args).not.toContain('must-not-appear');

      const rwIndex = args.indexOf('--bind');
      expect(rwIndex).toBeGreaterThanOrEqual(0);
      const envIndex = args.indexOf('/dev/null');
      expect(envIndex).toBeGreaterThan(rwIndex);
      expect(args[envIndex - 1]).toBe('--ro-bind');
      expect(args[envIndex + 1]).toBe(join(worktreeRoot, '.env'));
      const briefIndex = args.findIndex(
        (value, index) =>
          value === '--tmpfs' &&
          args[index + 1] === join(worktreeRoot, 'docs/brief'),
      );
      expect(briefIndex).toBeGreaterThan(rwIndex);
      const testsRoIndex = args.findIndex(
        (value, index) =>
          value === '--ro-bind' &&
          args[index + 1] === join(worktreeRoot, 'tests') &&
          args[index + 2] === join(worktreeRoot, 'tests'),
      );
      expect(testsRoIndex).toBeGreaterThan(rwIndex);
      expect(envIndex).toBeGreaterThan(testsRoIndex);
      expect(briefIndex).toBeGreaterThan(testsRoIndex);
      const separatorIndex = args.indexOf('--');
      expect(separatorIndex).toBeGreaterThan(0);
      expect(args[separatorIndex + 1]).toBe('/usr/bin/sh');
      expect(args.slice(-6)).toEqual([
        '--chdir',
        worktreeRoot,
        '--',
        '/usr/bin/sh',
        '-c',
        'true',
      ]);

      const normalizedPortArgs = buildBwrapArgs(
        {
          command: '/usr/bin/sh',
          args: ['-c', 'true'],
          env: { SORCHE_LANE_PORT: '99999' },
        },
        policy,
        baseSandboxConfig,
      );
      expect(normalizedPortArgs).not.toContain('99999');
      expect(normalizedPortArgs).not.toContain('SORCHE_LANE_PORT');
      const nonNumericPortArgs = buildBwrapArgs(
        {
          command: '/usr/bin/sh',
          args: ['-c', 'true'],
          env: { SORCHE_LANE_PORT: 'abc' },
        },
        policy,
        baseSandboxConfig,
      );
      expect(nonNumericPortArgs).not.toContain('SORCHE_LANE_PORT');

      expect(() =>
        buildBwrapArgs(
          {
            command: '/usr/bin/sh',
            args: ['-c', 'true'],
            cwd: '../../etc',
          },
          policy,
          baseSandboxConfig,
        ),
      ).toThrow(/cwd escapes worktreeRoot/i);
      expect(() =>
        buildBwrapArgs(
          {
            command: '/usr/bin/sh',
            args: ['-c', 'true'],
            cwd: '/etc',
          },
          policy,
          baseSandboxConfig,
        ),
      ).toThrow(/cwd escapes worktreeRoot/i);
      const srcCwdArgs = buildBwrapArgs(
        {
          command: '/usr/bin/sh',
          args: ['-c', 'true'],
          cwd: 'src',
        },
        policy,
        baseSandboxConfig,
      );
      const srcCwdIndex = srcCwdArgs.indexOf('--chdir');
      expect(srcCwdArgs[srcCwdIndex + 1]).toBe(join(worktreeRoot, 'src'));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('win_restricted driver throws NotImplementedError on Linux', () => {
    expect(() =>
      createSandboxDriver({
        ...baseSandboxConfig,
        driver: 'win_restricted',
      }),
    ).toThrow(NotImplementedError);
  });
});

describe('error-report', () => {
  test('parseErrorReport validates v1.7 §6.1 payloads and rejects invalid input', () => {
    const valid = {
      report_id: 'rep-1',
      run_id: 'run-1',
      from_node: 'executor',
      active_scope: 'src/auth',
      blocked_or_origin_path: 'src/auth/authn.ts',
      access_needed: 'read_slice',
      error_type: 'RangeError',
      signature_hash: '4b7d01aa',
      excerpt: 'Invalid time value',
      reason: 'sandbox_ro_blocked',
    } as const;
    expect(parseErrorReport(valid)).toEqual(valid);
    expect(parseErrorReport(JSON.stringify(valid))).toEqual(valid);
    expect(() =>
      parseErrorReport({ ...valid, access_needed: 'write' }),
    ).toThrow(ErrorReportValidationError);
    expect(() => parseErrorReport({ ...valid, report_id: '' })).toThrow(
      ErrorReportValidationError,
    );
    expect(() => parseErrorReport({ ...valid, extra: true })).toThrow(
      ErrorReportValidationError,
    );
    expect(() => parseErrorReport('{not-json')).toThrow(
      ErrorReportValidationError,
    );
  });

  test('checkRedirectLimit returns true when limit is reached/exceeded', () => {
    const config: ErrorRecoveryConfig = {
      entry_node: 'planner-1',
      respect_graph_edges: true,
      max_scope_redirects: 2,
      context_fetch: {
        include_linked_docs: true,
        include_error_playbook: true,
        source_slice_lines_radius: 25,
        exclude_files: [],
      },
      fallback_router: {
        enabled: false,
        steps: ['docs_ref_lookup', 'human_queue'],
        allow_cross_cluster_auto_write: false,
      },
    };
    expect(checkRedirectLimit(0, config)).toBe(false);
    expect(checkRedirectLimit(1, config)).toBe(false);
    expect(checkRedirectLimit(2, config)).toBe(true);
    expect(checkRedirectLimit(3, config)).toBe(true);
  });
});

describe('bwrap integration', () => {
  test('writes active scope, blocks tests writes, masks secrets, blocks host files', async () => {
    const { base, worktreeRoot } = createPolicyFixture();
    const outsideFile = join(base, 'outside-secret.txt');
    writeFileSync(outsideFile, 'OUTSIDE_REPO_SECRET\n');
    try {
      const policy = resolveMountPolicy(
        'executor',
        ['src'],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      const driver = createSandboxDriver(baseSandboxConfig);
      const exec = (script: string, timeoutMs = 5000) =>
        driver.exec(
          {
            command: '/usr/bin/sh',
            args: ['-c', script],
            timeoutMs,
          },
          policy,
        );

      const writeActive = await exec(
        `echo 'export const value = 2;' >> '${join(worktreeRoot, 'src/feature.ts')}'`,
      );
      expect(writeActive.exitCode).toBe(0);
      expect(writeActive.timedOut).toBe(false);
      expect(readFileSync(join(worktreeRoot, 'src/feature.ts'), 'utf8')).toContain(
        'value = 2',
      );

      const writeTests = await exec(
        `echo hacked > '${join(worktreeRoot, 'tests/feature.test.ts')}'`,
      );
      expect(writeTests.exitCode).not.toBe(0);
      expect(`${writeTests.stdout}${writeTests.stderr}`).toMatch(
        /Read-only file system|Permission denied/i,
      );
      expect(
        readFileSync(join(worktreeRoot, 'tests/feature.test.ts'), 'utf8'),
      ).toBe('export const testValue = 1;\n');

      const readEnv = await exec(`cat '${join(worktreeRoot, '.env')}'`);
      expect(readEnv.exitCode).not.toBe(0);
      expect(`${readEnv.stdout}\n${readEnv.stderr}`).not.toContain(
        'DUMMY_SECRET=do-not-read',
      );

      const readRoadmap = await exec(
        `cat '${join(worktreeRoot, 'ROADMAP.md')}'`,
      );
      expect(readRoadmap.exitCode).not.toBe(0);
      expect(`${readRoadmap.stdout}\n${readRoadmap.stderr}`).not.toContain(
        'ROADMAP: root',
      );

      const writeProgress = await exec(
        `echo hacked > '${join(worktreeRoot, 'docs/PROGRESS.md')}'`,
      );
      expect(writeProgress.exitCode).not.toBe(0);

      const readOutside = await exec(`cat '${outsideFile}'`);
      expect(readOutside.exitCode).not.toBe(0);
      expect(readOutside.stdout).not.toContain('OUTSIDE_REPO_SECRET');

      const homeBashrc = join(process.env.HOME ?? '/home/airaa', '.bashrc');
      const readHostHome = await exec(`cat '${homeBashrc}'`);
      expect(readHostHome.exitCode).not.toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('glob activeScope src/** writes inside src under real bwrap', async () => {
    const { base, worktreeRoot } = createPolicyFixture();
    try {
      const policy = resolveMountPolicy(
        'executor',
        ['src/**'],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      expect(policy.rwPaths).toEqual([join(worktreeRoot, 'src')]);
      const driver = createSandboxDriver(baseSandboxConfig);
      const result = await driver.exec(
        {
          command: '/usr/bin/sh',
          args: [
            '-c',
            `echo 'export const globWrite = true;' >> '${join(worktreeRoot, 'src/feature.ts')}'`,
          ],
          timeoutMs: 5000,
        },
        policy,
      );
      expect(result.exitCode).toBe(0);
      expect(readFileSync(join(worktreeRoot, 'src/feature.ts'), 'utf8')).toContain(
        'globWrite = true',
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('never leaks parent SORCHE_MASTER_SECRET and has isolated env', async () => {
    const { base, worktreeRoot } = createPolicyFixture();
    const previousSecret = process.env.SORCHE_MASTER_SECRET;
    process.env.SORCHE_MASTER_SECRET = 'dummy-parent-master-secret';
    try {
      const policy = resolveMountPolicy(
        'executor',
        ['src'],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      const driver = createSandboxDriver(baseSandboxConfig);
      const result = await driver.exec(
        {
          command: '/usr/bin/sh',
          args: ['-c', 'printenv'],
          timeoutMs: 5000,
        },
        policy,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('dummy-parent-master-secret');
      expect(result.stdout).not.toContain('SORCHE_MASTER_SECRET=');
      expect(result.stdout).toContain('HOME=/tmp/sorche-home');
      expect(result.stdout).toContain('TERM=xterm-256color');
      expect(result.stdout).toContain('LANG=C.UTF-8');
      expect(typeof result.pid).toBe('number');
      expect(result.procStartTime).toMatch(/^\d+$/);
    } finally {
      if (previousSecret === undefined) {
        delete process.env.SORCHE_MASTER_SECRET;
      } else {
        process.env.SORCHE_MASTER_SECRET = previousSecret;
      }
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('--unshare-net blocks external connect', async () => {
    const { base, worktreeRoot } = createPolicyFixture();
    try {
      const policy = resolveMountPolicy(
        'executor',
        ['src'],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      const driver = createSandboxDriver(baseSandboxConfig);
      const code = [
        'const net = require("node:net");',
        'const s = net.connect({ host: "1.1.1.1", port: 80 });',
        's.setTimeout(800);',
        's.on("connect", () => { console.log("CONNECTED"); process.exit(2); });',
        's.on("error", (e) => { console.log("BLOCKED:" + (e.code || "ERR")); process.exit(0); });',
        's.on("timeout", () => { console.log("BLOCKED:ETIMEDOUT"); process.exit(0); });',
      ].join(' ');
      const result = await driver.exec(
        {
          command: 'bun',
          args: ['-e', code],
          timeoutMs: 5000,
        },
        policy,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('BLOCKED:');
      expect(result.stdout).not.toContain('CONNECTED');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('blocks unscoped recursive scan commands before spawn', async () => {
    const { base, worktreeRoot } = createPolicyFixture();
    try {
      const policy = resolveMountPolicy(
        'executor',
        ['src'],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      const driver = createSandboxDriver(baseSandboxConfig);
      for (const request of [
        { command: '/usr/bin/sh', args: ['-c', 'find / -maxdepth 2'] },
        { command: '/usr/bin/sh', args: ['-c', 'grep -r foo /'] },
        { command: '/usr/bin/sh', args: ['-c', 'grep --recursive foo /'] },
        { command: '/usr/bin/sh', args: ['-c', 'rg foo /'] },
      ]) {
        const result = await driver.exec(
          { ...request, timeoutMs: 5000 },
          policy,
        );
        expect(result.exitCode).toBe(126);
        expect(result.timedOut).toBe(false);
        expect(result.violation).toBe('unscoped_recursive_scan');
        expect(result.waste?.kind).toBe('unscoped_recursive_scan');
        expect(result.stderr).toMatch(/Blocked unscoped recursive scan/);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('timeout kills child cleanly without orphan processes', async () => {
    const { base, worktreeRoot } = createPolicyFixture();
    try {
      const policy = resolveMountPolicy(
        'executor',
        ['src'],
        baseSandboxConfig,
        base,
        worktreeRoot,
      );
      const driver = createSandboxDriver(baseSandboxConfig);
      const started = Date.now();
      const result = await driver.exec(
        {
          command: '/usr/bin/sh',
          args: ['-c', 'sleep 27.314'],
          timeoutMs: 250,
        },
        policy,
      );
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).not.toBe(0);
      expect(Date.now() - started).toBeLessThan(3000);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const ps = Bun.spawnSync(['pgrep', '-f', 'sleep 27.314']);
      expect(ps.exitCode).not.toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
