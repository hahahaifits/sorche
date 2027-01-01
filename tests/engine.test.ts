import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  approveBootstrap,
  runBootstrapGate,
  scaffoldRepoLayout,
  type BootstrapConfig,
} from '../apps/server/src/bootstrap/bootstrapper';
import {
  validateDocRefs,
  type DocRef,
  type DocsConfig,
} from '../apps/server/src/bootstrap/doc-ref-validator';
import {
  extractSourceSlice,
  parseOriginPathWithLine,
  resolveErrorRecovery,
  type ErrorRecoveryRuntimeContext,
} from '../apps/server/src/engine/fallback-router';
import { runGate } from '../apps/server/src/engine/gate';
import { buildHandoffPacket } from '../apps/server/src/engine/handoff';
import { routeNextStep } from '../apps/server/src/engine/router';
import {
  normalizeSignature,
  recordVerifiedFix,
  type ErrorPlaybookEntry,
  type ResolvedPlaybookHit,
} from '../apps/server/src/knowledge/error-playbook';
import { extractPublicSymbols } from '../apps/server/src/knowledge/symbol-registry';
import {
  commitStep,
  createWorktree,
  getStepDiff,
  listChangedFiles,
  removeWorktree,
  rollbackWorktree,
} from '../apps/server/src/sandbox/worktree';
import type { ErrorRecoveryConfig, ErrorReport } from '../apps/server/src/engine/error-report';
import type { ModuleGroupConfig } from '../apps/server/src/knowledge/symbol-registry';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function git(cwd: string, args: string[], input?: string): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    input,
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (${result.status}): ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

function initTempRepo(): string {
  const root = mkdtempSync(join('/tmp', 'sorche-engine-repo-'));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'SOrche Test']);
  writeFileSync(root + '/.gitignore', '.sorche/\nworkspace/worktrees/\n');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, 'src/a.ts'), 'export const a = 1;\n');
  writeFileSync(
    join(root, 'tests/a.test.ts'),
    "import { test } from 'bun:test';\ntest('a', () => {});\n",
  );
  git(root, ['add', '-A']);
  git(root, ['commit', '-F', '-'], 'initial commit\n');
  return root;
}

function makeGovernanceProject(): string {
  const root = mkdtempSync(join('/tmp', 'sorche-engine-boot-'));
  const flow = JSON.parse(
    readFileSync(join(repoRoot, 'workspace/flows/flow.json'), 'utf8'),
  ) as Record<string, any>;
  flow.bootstrap.layout_mode = 'default_v1.7';
  flow.bootstrap.sorche_dir = '.sorche';
  flow.bootstrap.brief_dir = 'docs/brief';
  flow.bootstrap.require_user_signoff = true;
  mkdirSync(join(root, 'workspace/flows'), { recursive: true });
  mkdirSync(join(root, 'workspace/governance/nodes'), { recursive: true });
  mkdirSync(join(root, 'workspace/governance/docs'), { recursive: true });
  writeFileSync(
    join(root, 'workspace/flows/flow.json'),
    JSON.stringify(flow, null, 2),
  );
  const fixtureFiles = [
    'workspace/governance/AGENTS.md',
    'workspace/governance/nodes/executor.AGENTS.md',
    'workspace/governance/nodes/tester.AGENTS.md',
    'workspace/governance/ROADMAP.md',
    'workspace/governance/docs/PROGRESS.md',
  ];
  for (const relativePath of fixtureFiles) {
    copyFileSync(join(repoRoot, relativePath), join(root, relativePath));
  }
  return root;
}

const docsConfig: DocsConfig = {
  index_path: 'docs/INDEX.md',
  modules_dir: 'docs/modules',
  validate_ref_links_in_gate: true,
  max_doc_hops: 2,
  human_only_tag: '[human-only]',
};

const errorRecoveryConfig: ErrorRecoveryConfig = {
  entry_node: 'planner-1',
  respect_graph_edges: true,
  max_scope_redirects: 2,
  context_fetch: {
    include_linked_docs: true,
    include_error_playbook: true,
    source_slice_lines_radius: 2,
    exclude_files: [
      'workspace/governance/ROADMAP.md',
      '.env*',
      'sorche.db*',
    ],
  },
  fallback_router: {
    enabled: true,
    steps: ['docs_ref_lookup', 'ast_import_trace', 'fts5_error_search'],
    allow_cross_cluster_auto_write: false,
  },
};

function baseReport(overrides: Partial<ErrorReport> = {}): ErrorReport {
  return {
    report_id: 'r-1',
    run_id: 'run-1',
    from_node: 'executor',
    active_scope: ['src/app.ts'],
    blocked_or_origin_path: 'src/app.ts',
    access_needed: 'read_slice',
    error_type: 'AssertionError',
    excerpt: 'boom',
    reason: 'sandbox_ro_blocked',
    ...overrides,
  };
}

function makeModuleGroup(
  overrides: Partial<ModuleGroupConfig> = {},
): ModuleGroupConfig {
  return {
    cluster: 'core',
    modules: ['src/app.ts'],
    layer: 'domain',
    responsibility: 'core logic',
    external_gates: [],
    frozen_public_api: false,
    ...overrides,
  };
}

function makePlaybookHit(
  hash: string,
  status: 'active' | 'stale',
  summary: string,
): ResolvedPlaybookHit {
  const entry: ErrorPlaybookEntry = {
    signature_hash: hash,
    origin_file: 'src/app.ts',
    gate_cmd: 'bun test',
    error_type: 'AssertionError',
    normalized_message: summary,
    root_cause: 'cause',
    verified_fix_summary: summary,
    fix_diff_ref: 'deadbeef',
    verified_count: 1,
    fail_after_reuse_count: 0,
    status,
    seen_from: ['src/app.ts'],
    external_source: null,
  };
  return { entry, via_ref: false };
}

describe('bootstrapper', () => {
  test('scaffolds default_v1.7 layout without overwriting existing files', async () => {
    const root = mkdtempSync(join('/tmp', 'sorche-engine-scaffold-'));
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src/existing.ts'), 'keep me\n');
      const config: BootstrapConfig = {
        layout_mode: 'default_v1.7',
        brief_dir: 'docs/brief',
        sorche_dir: '.sorche',
        require_user_signoff: true,
        freeze_after_signoff: [],
      };
      const result = await scaffoldRepoLayout(root, config);
      expect(result.ok).toBe(true);
      expect(result.status).toBe('=BLK');
      expect(readFileSync(join(root, 'src/existing.ts'), 'utf8')).toBe(
        'keep me\n',
      );
      for (const dir of [
        'tests',
        'docs/brief',
        'docs/modules',
        '.sorche/skills',
        '.sorche/governance/nodes',
        '.sorche/knowledge/errors',
        '.sorche/knowledge/registries',
        '.sorche/runs',
        '.sorche/worktrees',
        '.sorche/state/scopes',
      ]) {
        expect(existsSync(join(root, dir))).toBe(true);
      }
      expect(existsSync(join(root, '.sorche/runs/.gitkeep'))).toBe(true);
      expect(existsSync(join(root, 'src/.gitkeep'))).toBe(false);

      const again = await scaffoldRepoLayout(root, {
        ...config,
        require_user_signoff: false,
      });
      expect(again.ok).toBe(true);
      expect(again.status).toBe('READY');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('custom_layout creates only sorche_dir subdirs', async () => {
    const root = mkdtempSync(join('/tmp', 'sorche-engine-scaffold-custom-'));
    try {
      const result = await scaffoldRepoLayout(root, {
        layout_mode: 'custom_layout',
        brief_dir: 'docs/brief',
        sorche_dir: 'workspace',
        require_user_signoff: false,
        freeze_after_signoff: [],
      });
      expect(result.ok).toBe(true);
      expect(result.status).toBe('READY');
      expect(existsSync(join(root, 'workspace/knowledge/errors'))).toBe(true);
      expect(existsSync(join(root, 'workspace/runs'))).toBe(true);
      expect(existsSync(join(root, 'workspace/state/scopes'))).toBe(true);
      expect(existsSync(join(root, 'src'))).toBe(false);
      expect(existsSync(join(root, 'tests'))).toBe(false);
      expect(existsSync(join(root, 'docs/brief'))).toBe(false);
      expect(existsSync(join(root, 'docs/modules'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('bootstrap gate stays =BLK until approveBootstrap, then becomes READY', async () => {
    const root = makeGovernanceProject();
    try {
      const config: BootstrapConfig = {
        layout_mode: 'default_v1.7',
        brief_dir: 'docs/brief',
        sorche_dir: '.sorche',
        require_user_signoff: true,
        freeze_after_signoff: [],
      };
      const before = await runBootstrapGate(root, config);
      expect(before.ok).toBe(true);
      expect(before.status).toBe('=BLK');

      await approveBootstrap(root, 'alice');
      const signoffPath = join(root, '.sorche/bootstrap-signoff.json');
      expect(existsSync(signoffPath)).toBe(true);
      const signoff = JSON.parse(readFileSync(signoffPath, 'utf8'));
      expect(signoff.signoffBy).toBe('alice');
      expect(signoff.approved).toBe(true);
      expect(Number.isNaN(Date.parse(signoff.approvedAt))).toBe(false);

      const after = await runBootstrapGate(root, config);
      expect(after.ok).toBe(true);
      expect(after.status).toBe('READY');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('worktree sandbox', () => {
  test('creates, diffs, commits, rolls back, and removes an isolated worktree', async () => {
    const root = initTempRepo();
    const worktreeRel = '.sorche/worktrees/lane-1';
    const worktreePath = join(root, worktreeRel);
    try {
      const created = await createWorktree(
        root,
        worktreeRel,
        'lane-1',
      );
      expect(created.branchName).toBe('lane-1');
      expect(existsSync(worktreePath)).toBe(true);

      writeFileSync(
        worktreePath + '/src/a.ts',
        'export const a = 2;\n',
      );
      writeFileSync(worktreePath + '/src/new.ts', 'export const n = 3;\n');
      expect(await listChangedFiles(worktreePath)).toEqual([
        'src/a.ts',
        'src/new.ts',
      ]);
      const diff = await getStepDiff(worktreePath);
      expect(diff).toContain('export const a = 2');

      const committed = await commitStep(worktreePath, 'feat: update a', {
        deniedPaths: ['tests/**'],
      });
      expect(committed.ok).toBe(true);
      expect(committed.commitSha).toBeTruthy();
      expect(
        git(worktreePath, ['log', '-1', '--pretty=%s']).trim(),
      ).toBe('feat: update a');

      // Rejected path lock: Executor touching tests/** must not commit and must roll back.
      const headBefore = git(worktreePath, ['rev-parse', 'HEAD']).trim();
      writeFileSync(
        worktreePath + '/tests/new.test.ts',
        "test('nope', () => {});\n",
      );
      writeFileSync(
        worktreePath + '/src/a.ts',
        'export const a = 99;\n',
      );
      const rejected = await commitStep(worktreePath, 'bad: edit tests', {
        deniedPaths: ['tests/**'],
      });
      expect(rejected.ok).toBe(false);
      expect(rejected.violatedPaths).toEqual(['tests/new.test.ts']);
      expect(git(worktreePath, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
      expect(readFileSync(worktreePath + '/src/a.ts', 'utf8')).toBe(
        'export const a = 2;\n',
      );
      expect(existsSync(worktreePath + '/tests/new.test.ts')).toBe(false);

      // rollbackWorktree restores tracked file and removes untracked files.
      writeFileSync(worktreePath + '/src/a.ts', 'broken\n');
      writeFileSync(worktreePath + '/src/scratch.ts', 'scratch\n');
      await rollbackWorktree(worktreePath, headBefore);
      expect(readFileSync(worktreePath + '/src/a.ts', 'utf8')).toBe(
        'export const a = 2;\n',
      );
      expect(existsSync(worktreePath + '/src/scratch.ts')).toBe(false);

      // Path escape is rejected before touching git.
      await expect(
        createWorktree(root, '../escape', 'escape-branch'),
      ).rejects.toThrow();

      await removeWorktree(root, worktreeRel, true);
      expect(existsSync(worktreePath)).toBe(false);
      expect(git(root, ['worktree', 'list'])).not.toContain(worktreePath);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('catches non-ASCII tests/** paths and validates branch/baseRef syntax', async () => {
    const root = initTempRepo();
    const worktreeRel = '.sorche/worktrees/special';
    const worktreePath = join(root, worktreeRel);
    try {
      await expect(
        createWorktree(root, '.sorche/worktrees/bad-a', 'a..b'),
      ).rejects.toThrow();
      await expect(
        createWorktree(root, '.sorche/worktrees/bad-b', 'foo.lock'),
      ).rejects.toThrow();
      await expect(
        createWorktree(
          root,
          '.sorche/worktrees/bad-c',
          'valid-branch',
          '--flag',
        ),
      ).rejects.toThrow();

      await createWorktree(root, worktreeRel, 'lane-special');
      const specialPath = 'tests/日本語.test.ts';
      writeFileSync(
        join(worktreePath, specialPath),
        "test('jp', () => {});\n",
      );
      const changed = await listChangedFiles(worktreePath);
      expect(changed).toContain(specialPath);

      const headBefore = git(worktreePath, ['rev-parse', 'HEAD']).trim();
      const rejected = await commitStep(worktreePath, 'bad special test', {
        deniedPaths: ['tests/**'],
      });
      expect(rejected.ok).toBe(false);
      expect(rejected.violatedPaths).toContain(specialPath);
      expect(git(worktreePath, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
      expect(existsSync(join(worktreePath, specialPath))).toBe(false);
      await expect(rollbackWorktree(worktreePath, '--hard')).rejects.toThrow();
      await removeWorktree(root, worktreeRel, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('denied-path rollback with older baseRef preserves prior step commits', async () => {
    const root = initTempRepo();
    const worktreeRel = '.sorche/worktrees/lane-step';
    const worktreePath = join(root, worktreeRel);
    try {
      const baseSha = git(root, ['rev-parse', 'HEAD']).trim();
      await createWorktree(root, worktreeRel, 'lane-step');

      writeFileSync(worktreePath + '/src/a.ts', 'export const a = 2;\n');
      const step1 = await commitStep(worktreePath, 'step 1', {
        baseRef: baseSha,
        deniedPaths: ['tests/**'],
      });
      expect(step1.ok).toBe(true);
      const step1Sha = git(worktreePath, ['rev-parse', 'HEAD']).trim();
      expect(step1Sha).not.toBe(baseSha);

      writeFileSync(worktreePath + '/src/a.ts', 'export const a = 3;\n');
      writeFileSync(
        worktreePath + '/tests/bad.test.ts',
        "test('bad', () => {});\n",
      );
      const rejected = await commitStep(worktreePath, 'step 2 bad', {
        baseRef: baseSha,
        deniedPaths: ['tests/**'],
      });
      expect(rejected.ok).toBe(false);
      expect(rejected.violatedPaths).toContain('tests/bad.test.ts');
      expect(git(worktreePath, ['rev-parse', 'HEAD']).trim()).toBe(step1Sha);
      expect(readFileSync(worktreePath + '/src/a.ts', 'utf8')).toBe(
        'export const a = 2;\n',
      );
      expect(existsSync(worktreePath + '/tests/bad.test.ts')).toBe(false);
      expect(
        git(worktreePath, ['rev-list', '--count', `${baseSha}..HEAD`]).trim(),
      ).toBe('1');
      await removeWorktree(root, worktreeRel, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('gate runner', () => {
  test('runs outside bwrap with isolated env and passes exit 0', async () => {
    const root = initTempRepo();
    try {
      const result = await runGate({
        worktreePath: root,
        gateCmd:
          'printf "%s|%s|%s" "$SORCHE_LANE_PORT" "$TMPDIR" "${SECRET_TOKEN:-}"',
        lanePort: 45678,
        tmpdir: '/tmp/sorche-gate-tmp',
        env: { SECRET_TOKEN: 'must-not-leak' },
        timeoutMs: 5000,
      });
      expect(result.passed).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('45678|/tmp/sorche-gate-tmp|');
      expect(result.reason).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails immediately when Executor touches tests/**', async () => {
    const root = initTempRepo();
    try {
      writeFileSync(
        join(root, 'tests/hack.test.ts'),
        "test('hack', () => {});\n",
      );
      let markerExists = false;
      const result = await runGate({
        worktreePath: root,
        gateCmd: `touch ${join(root, 'gate-ran')} && exit 0`,
        role: 'executor',
        deniedPaths: ['tests/**'],
      });
      markerExists = existsSync(join(root, 'gate-ran'));
      expect(result.passed).toBe(false);
      expect(result.reason).toBe('protected_path_violation');
      expect(result.violatedPaths).toEqual(['tests/hack.test.ts']);
      expect(markerExists).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails on broken doc references when gate validation is enabled', async () => {
    const root = initTempRepo();
    try {
      mkdirSync(join(root, 'docs'), { recursive: true });
      writeFileSync(
        join(root, 'docs/INDEX.md'),
        '# Index\n\n- [broken](missing.md)\n',
      );
      const result = await runGate({
        worktreePath: root,
        projectRoot: root,
        gateCmd: 'true',
        docsConfig,
      });
      expect(result.passed).toBe(false);
      expect(result.reason).toBe('doc_ref_validation_failed');
      expect(result.docRefIssues.length).toBeGreaterThan(0);
      expect(
        result.docRefIssues.some((issue) => issue.severity === 'error'),
      ).toBe(true);
      // Sanity check the direct validator contract too.
      const direct = await validateDocRefs(root, docsConfig, ['docs/INDEX.md']);
      expect(direct.ok).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails on removed or changed signature in a frozen public API module', async () => {
    const root = initTempRepo();
    try {
      writeFileSync(
        join(root, 'src/api.ts'),
        'export function greet(name: string): string {\n  return name;\n}\n',
      );
      const baseline = await extractPublicSymbols(root, 'src/api.ts');
      expect(baseline.length).toBeGreaterThan(0);

      writeFileSync(
        join(root, 'src/api.ts'),
        'export function greet(name: number): string {\n  return String(name);\n}\n',
      );
      const result = await runGate({
        worktreePath: root,
        gateCmd: 'true',
        frozenPublicApiModules: ['src/api.ts'],
        frozenBaselineSymbols: baseline,
      });
      expect(result.passed).toBe(false);
      expect(result.reason).toBe('frozen_public_api_violation');
      expect(result.apiBreakingChanges.length).toBeGreaterThan(0);
      expect(
        result.apiBreakingChanges.some(
          (change) =>
            change.module === 'src/api.ts' &&
            change.kind === 'signature_changed',
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('frozen public API without baseline fails closed', async () => {
    const root = initTempRepo();
    try {
      const result = await runGate({
        worktreePath: root,
        gateCmd: 'true',
        frozenPublicApiModules: ['src/api.ts'],
      });
      expect(result.passed).toBe(false);
      expect(result.reason).toBe('frozen_baseline_missing');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('router', () => {
  const flow = {
    router: { mode: 'full_loop', default_escalation_threshold: 2 },
    nodes: [
      {
        id: 'planner',
        role: 'planner',
        pinned_model: 'model-pin',
        escalation_model: 'model-escalated',
        escalation_threshold: 2,
        max_retries: 2,
      },
      { id: 'executor', role: 'executor' },
    ],
    edges: [
      { from: 'planner', to: 'executor' },
      { from: 'executor', to: 'planner' },
    ],
    extension_policy: { intra_cluster_compatible: 'auto_branch' as const },
  };

  test('supports initial_map edge order and full_loop gate re-evaluation', () => {
    const initialFlow = { ...flow, router: { mode: 'initial_map' } };
    const first = routeNextStep({}, initialFlow);
    expect(first).toEqual({
      action: 'run_node',
      nodeId: 'planner',
      model: 'model-pin',
      escalated: false,
    });
    const next = routeNextStep(
      {
        currentNodeId: 'planner',
        resolvedNodeOrder: ['planner', 'executor'],
        lastGatePassed: true,
      },
      initialFlow,
    );
    expect(next).toMatchObject({ action: 'run_node', nodeId: 'executor' });

    const retry = routeNextStep(
      {
        currentNodeId: 'planner',
        lastGatePassed: false,
        retryCount: 1,
        consecutiveFailures: 1,
      },
      flow,
    );
    expect(retry).toEqual({
      action: 'run_node',
      nodeId: 'planner',
      model: 'model-pin',
      escalated: false,
    });
    const advanced = routeNextStep(
      {
        currentNodeId: 'planner',
        lastGatePassed: true,
        completedNodeIds: ['planner'],
      },
      flow,
    );
    expect(advanced).toMatchObject({ nodeId: 'executor' });

    const frozenState = Object.freeze({
      currentNodeId: 'planner',
      lastGatePassed: false,
      retryCount: 1,
      consecutiveFailures: 1,
    });
    const frozenFlow = Object.freeze(flow);
    routeNextStep(frozenState as any, frozenFlow as any);
    expect(frozenState.retryCount).toBe(1);
  });

  test('keeps pinned model on retry 1 and escalates once at threshold', () => {
    const retry1 = routeNextStep(
      {
        currentNodeId: 'planner',
        lastGatePassed: false,
        retryCount: 1,
        consecutiveFailures: 1,
      },
      flow,
    );
    expect(retry1).toEqual({
      action: 'run_node',
      nodeId: 'planner',
      model: 'model-pin',
      escalated: false,
    });
    const atThreshold = routeNextStep(
      {
        currentNodeId: 'planner',
        lastGatePassed: false,
        retryCount: 2,
        consecutiveFailures: 2,
      },
      flow,
    );
    expect(atThreshold).toEqual({
      action: 'run_node',
      nodeId: 'planner',
      model: 'model-escalated',
      escalated: true,
    });
    const exhausted = routeNextStep(
      {
        currentNodeId: 'planner',
        lastGatePassed: false,
        retryCount: 3,
        consecutiveFailures: 3,
      },
      flow,
    );
    expect(exhausted).toEqual({
      action: 'halt_blocked',
      status: '=BLK',
      reason: 'max_retries_exceeded',
    });
  });

  test('applies max_retries boundary and mode-specific extension branching', () => {
    const extensionState = {
      activeCluster: 'auth',
      extensionQueue: [
        {
          id: 'ext-init',
          target_symbol: 'auth.login',
          breaking_risk: 'compatible' as const,
          status: 'pending_router',
        },
      ],
    };
    const initialFlow = { ...flow, router: { mode: 'initial_map' } };
    expect(routeNextStep(extensionState, initialFlow)).toEqual({
      action: 'run_node',
      nodeId: 'planner',
      model: 'model-pin',
      escalated: false,
    });
    expect(routeNextStep(extensionState, flow)).toEqual({
      action: 'branch_extension',
      cluster: 'auth',
      requestId: 'ext-init',
    });

    const zeroRetryFlow = {
      ...flow,
      nodes: flow.nodes.map((node) =>
        node.id === 'planner' ? { ...node, max_retries: 0 } : node,
      ),
    };
    expect(routeNextStep({}, zeroRetryFlow)).toMatchObject({
      action: 'run_node',
      nodeId: 'planner',
    });
    expect(
      routeNextStep(
        {
          currentNodeId: 'planner',
          lastGatePassed: false,
          retryCount: 1,
          consecutiveFailures: 1,
        },
        zeroRetryFlow,
      ),
    ).toEqual({
      action: 'halt_blocked',
      status: '=BLK',
      reason: 'max_retries_exceeded',
    });
  });

  test('halts =BLK on budget/blocked and auto-branches compatible extension items', () => {
    expect(
      routeNextStep({ budgetExceeded: true }, flow),
    ).toEqual({
      action: 'halt_blocked',
      status: '=BLK',
      reason: 'budgetExceeded',
    });
    expect(
      routeNextStep({ blockedReason: 'waiting-human' }, flow),
    ).toEqual({
      action: 'halt_blocked',
      status: '=BLK',
      reason: 'waiting-human',
    });

    const branch = routeNextStep(
      {
        activeCluster: 'auth',
        extensionQueue: [
          {
            id: 'ext-1',
            target_symbol: 'auth.login',
            breaking_risk: 'compatible',
            status: 'pending_router',
          },
          {
            id: 'ext-2',
            target_symbol: 'auth.token',
            breaking_risk: 'breaking',
            status: 'pending_router',
          },
        ],
      },
      flow,
    );
    expect(branch).toEqual({
      action: 'branch_extension',
      cluster: 'auth',
      requestId: 'ext-1',
    });

    const noAuto = routeNextStep(
      {
        activeCluster: 'auth',
        extensionQueue: [
          {
            id: 'ext-1',
            target_symbol: 'auth.login',
            breaking_risk: 'compatible',
            status: 'pending_router',
          },
        ],
      },
      {
        ...flow,
        extension_policy: { intra_cluster_compatible: 'human_queue' },
      },
    );
    expect(noAuto).toMatchObject({ action: 'run_node', nodeId: 'planner' });
  });
});

describe('fallback-router', () => {
  test('extractSourceSlice enforces containment/exclusions and packs +/- radius', async () => {
    const root = mkdtempSync(join('/tmp', 'sorche-engine-fallback-slice-'));
    const outside = mkdtempSync(join('/tmp', 'sorche-engine-outside-'));
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
      writeFileSync(join(root, 'src/app.ts'), `${lines.join('\n')}\n`);
      writeFileSync(join(root, 'ROADMAP.md'), 'secret roadmap\n');
      writeFileSync(join(root, '.env'), 'SECRET=1\n');
      writeFileSync(join(outside, 'secret.ts'), 'export const s = 1;\n');
      symlinkSync(join(outside, 'secret.ts'), join(root, 'src/link.ts'));

      const slice = await extractSourceSlice(
        root,
        'src/app.ts',
        5,
        2,
        ['ROADMAP.md', '.env*'],
      );
      expect(slice).toBe(
        ['3: line 3', '4: line 4', '5: line 5', '6: line 6', '7: line 7'].join(
          '\n',
        ),
      );
      expect(
        await extractSourceSlice(root, 'src/app.ts', 1, 2, []),
      ).toBe(['1: line 1', '2: line 2', '3: line 3'].join('\n'));
      expect(await extractSourceSlice(root, '/etc/passwd', 1, 1, [])).toBe(
        null,
      );
      expect(await extractSourceSlice(root, '../outside.ts', 1, 1, [])).toBe(
        null,
      );
      expect(await extractSourceSlice(root, 'src/link.ts', 1, 1, [])).toBe(
        null,
      );
      expect(
        await extractSourceSlice(root, 'ROADMAP.md', 1, 1, ['ROADMAP.md']),
      ).toBe(null);
      expect(await extractSourceSlice(root, '.env', 1, 1, ['.env*'])).toBe(
        null,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('dispatches to entry_node with bounded slice, filtered docs, and active playbook hit', async () => {
    const root = mkdtempSync(join('/tmp', 'sorche-engine-fallback-route-'));
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      mkdirSync(join(root, 'docs'), { recursive: true });
      const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
      writeFileSync(join(root, 'src/app.ts'), `${lines.join('\n')}\n`);
      writeFileSync(
        join(root, 'docs/INDEX.md'),
        [
          '# Docs',
          '- [app](src/app.ts)',
          '- [secret](docs/human.md) [human-only]',
          '- [roadmap](workspace/governance/ROADMAP.md)',
        ].join('\n'),
      );
      const workspaceRoot = join(root, 'workspace');
      const { signatureHash } = normalizeSignature(
        'AssertionError',
        'boom',
        'bun test',
      );
      await recordVerifiedFix(
        {
          signature_hash: signatureHash,
          origin_file: 'src/app.ts',
          gate_cmd: 'bun test',
          error_type: 'AssertionError',
          normalized_message: 'boom',
          root_cause: 'bad predicate',
          verified_fix_summary: 'fix predicate boundary',
          fix_diff_ref: 'abc12345',
          seen_from: ['src/app.ts'],
          external_source: null,
        },
        workspaceRoot,
      );

      const prefetchedRefs: DocRef[] = [
        {
          sourceFile: 'docs/INDEX.md',
          line: 2,
          raw: '[app](src/app.ts)',
          targetPath: 'src/app.ts',
          humanOnly: false,
        },
        {
          sourceFile: 'docs/INDEX.md',
          line: 3,
          raw: '[secret](docs/human.md) [human-only]',
          targetPath: 'docs/human.md',
          humanOnly: true,
        },
        {
          sourceFile: 'docs/INDEX.md',
          line: 4,
          raw: '[roadmap](workspace/governance/ROADMAP.md)',
          targetPath: 'workspace/governance/ROADMAP.md',
          humanOnly: false,
        },
      ];
      const context: ErrorRecoveryRuntimeContext = {
        projectRoot: root,
        config: errorRecoveryConfig,
        workspaceRoot,
        docsConfig,
        sourceLine: 5,
        currentFile: 'src/app.ts',
        gateCmd: 'bun test',
        docRefs: prefetchedRefs,
        groups: [makeModuleGroup()],
      };
      const decision = await resolveErrorRecovery(baseReport(), context);
      expect(decision.kind).toBe('dispatch_entry_node');
      if (decision.kind !== 'dispatch_entry_node') return;
      expect(decision.entryNode).toBe('planner-1');
      expect(decision.sourceSlice).toContain('3: line 3');
      expect(decision.sourceSlice).toContain('7: line 7');
      expect(decision.sourceSlice).not.toContain('2: line 2');
      expect(decision.sourceSlice).not.toContain('8: line 8');
      expect(decision.docRefs.length).toBe(1);
      expect(decision.docRefs[0]?.targetPath).toBe('src/app.ts');
      expect(
        decision.docRefs.some(
          (ref) =>
            ref.humanOnly ||
            ref.targetPath.includes('ROADMAP.md') ||
            ref.raw.includes('[human-only]'),
        ),
      ).toBe(false);
      expect(decision.playbookHits.length).toBe(1);
      expect(decision.playbookHits[0]?.entry.status).toBe('active');
      expect(decision.playbookHits[0]?.entry.verified_fix_summary).toContain(
        'fix predicate boundary',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('parses :line origin suffix for frozen matching and line-correct slicing', async () => {
    const root = mkdtempSync(join('/tmp', 'sorche-engine-fallback-origin-'));
    try {
      mkdirSync(join(root, 'src/core'), { recursive: true });
      const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
      writeFileSync(
        join(root, 'src/core/date-parser.ts'),
        `${lines.join('\n')}\n`,
      );
      expect(
        parseOriginPathWithLine('src\\core\\date-parser.ts:42:7'),
      ).toEqual({ filePath: 'src/core/date-parser.ts', line: 42 });
      expect(parseOriginPathWithLine('../secret.ts:1')).toBeNull();

      const baseConfig = {
        ...errorRecoveryConfig,
        fallback_router: {
          ...errorRecoveryConfig.fallback_router,
          steps: [],
        },
      };
      const frozen = await resolveErrorRecovery(
        baseReport({
          blocked_or_origin_path: 'src/core/date-parser.ts:42',
          access_needed: 'write_fix',
        }),
        {
          projectRoot: root,
          config: baseConfig,
          groups: [
            makeModuleGroup({
              cluster: 'core',
              modules: ['./src/core/date-parser.ts'],
              frozen_public_api: true,
            }),
          ],
        },
      );
      expect(frozen).toMatchObject({
        kind: 'human_queue',
        status: '=BLK',
        reason: 'frozen_public_api',
      });

      const sliced = await resolveErrorRecovery(
        baseReport({
          blocked_or_origin_path: 'src/core/date-parser.ts:42',
        }),
        {
          projectRoot: root,
          config: baseConfig,
          groups: [
            makeModuleGroup({
              cluster: 'core',
              modules: ['./src/core/date-parser.ts'],
              frozen_public_api: false,
            }),
          ],
        },
      );
      expect(sliced.kind).toBe('dispatch_entry_node');
      if (sliced.kind !== 'dispatch_entry_node') return;
      expect(sliced.sourceSlice).toContain('40: line 40');
      expect(sliced.sourceSlice).toContain('42: line 42');
      expect(sliced.sourceSlice).toContain('44: line 44');
      expect(sliced.sourceSlice).not.toContain('39: line 39');
      expect(sliced.sourceSlice).not.toContain('45: line 45');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('ast_import_trace bounds traversal to depth <= 2', async () => {
    const root = mkdtempSync(join('/tmp', 'sorche-engine-fallback-ast-'));
    try {
      for (const dir of ['src/a', 'src/b', 'src/c', 'src/d']) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      writeFileSync(
        join(root, 'src/a/one.ts'),
        "import { two } from '../b/two';\nexport const one = two;\n",
      );
      writeFileSync(
        join(root, 'src/b/two.ts'),
        "import { three } from '../c/three';\nexport const two = three;\n",
      );
      writeFileSync(
        join(root, 'src/c/three.ts'),
        "import { four } from '../d/four';\nexport const three = four;\n",
      );
      writeFileSync(join(root, 'src/d/four.ts'), 'export const four = 4;\n');
      const groups = [
        makeModuleGroup({ cluster: 'a', modules: ['src/a/one.ts'] }),
        makeModuleGroup({ cluster: 'b', modules: ['src/b/two.ts'] }),
        makeModuleGroup({ cluster: 'c', modules: ['src/c/three.ts'] }),
        makeModuleGroup({ cluster: 'd', modules: ['src/d/four.ts'] }),
      ];
      const decision = await resolveErrorRecovery(
        baseReport({ blocked_or_origin_path: 'src/a/one.ts:1' }),
        {
          projectRoot: root,
          config: {
            ...errorRecoveryConfig,
            fallback_router: {
              ...errorRecoveryConfig.fallback_router,
              steps: ['ast_import_trace'],
            },
          },
          groups,
        },
      );
      expect(decision.kind).toBe('dispatch_entry_node');
      if (decision.kind !== 'dispatch_entry_node') return;
      expect(decision.astTrace.length).toBe(2);
      expect(decision.astTrace.every((edge) => edge.depth <= 2)).toBe(true);
      expect(
        decision.astTrace.some(
          (edge) =>
            edge.from === 'src/a/one.ts' &&
            edge.to === 'src/b/two.ts' &&
            edge.depth === 1,
        ),
      ).toBe(true);
      expect(
        decision.astTrace.some(
          (edge) =>
            edge.from === 'src/b/two.ts' &&
            edge.to === 'src/c/three.ts' &&
            edge.depth === 2,
        ),
      ).toBe(true);
      expect(
        decision.astTrace.some((edge) => edge.to === 'src/d/four.ts'),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('caps active playbook fixes at maxErrorMatches and drops stale entries', async () => {
    const root = mkdtempSync(join('/tmp', 'sorche-engine-fallback-hits-'));
    try {
      const decision = await resolveErrorRecovery(baseReport(), {
        projectRoot: root,
        config: errorRecoveryConfig,
        maxErrorMatches: 2,
        playbookHits: [
          makePlaybookHit('h1', 'active', 'first fix'),
          makePlaybookHit('h2', 'stale', 'stale fix'),
          makePlaybookHit('h3', 'active', 'second fix'),
          makePlaybookHit('h4', 'active', 'third fix'),
        ],
      });
      expect(decision.kind).toBe('dispatch_entry_node');
      if (decision.kind !== 'dispatch_entry_node') return;
      expect(decision.playbookHits.map((hit) => hit.entry.signature_hash)).toEqual([
        'h1',
        'h3',
      ]);
      expect(decision.playbookHits.every((hit) => hit.entry.status !== 'stale')).toBe(
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('parks out-of-repo, frozen API, redirect-limit, and missing entry_node into human_queue =BLK', async () => {
    const root = mkdtempSync(join('/tmp', 'sorche-engine-fallback-park-'));
    try {
      const outside = await resolveErrorRecovery(
        baseReport({ reason: 'outside_repo_error' }),
        { projectRoot: root, config: errorRecoveryConfig },
      );
      expect(outside).toMatchObject({
        kind: 'human_queue',
        status: '=BLK',
        reason: 'outside_repo_error',
      });

      const frozen = await resolveErrorRecovery(
        baseReport({ access_needed: 'write_fix' }),
        {
          projectRoot: root,
          config: errorRecoveryConfig,
          groups: [makeModuleGroup({ frozen_public_api: true })],
        },
      );
      expect(frozen).toMatchObject({
        kind: 'human_queue',
        status: '=BLK',
        reason: 'frozen_public_api',
      });

      const redirect = await resolveErrorRecovery(baseReport(), {
        projectRoot: root,
        config: errorRecoveryConfig,
        redirectCount: errorRecoveryConfig.max_scope_redirects,
      });
      expect(redirect).toMatchObject({
        kind: 'human_queue',
        status: '=BLK',
        reason: 'redirect_limit_reached',
      });

      const missingEntry = await resolveErrorRecovery(baseReport(), {
        projectRoot: root,
        config: { ...errorRecoveryConfig, entry_node: null },
      });
      expect(missingEntry).toMatchObject({
        kind: 'human_queue',
        status: '=BLK',
        reason: 'missing_entry_node',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('handoff packets', () => {
  test('builds lean role-specific packets without transcripts, ROADMAP, or events', () => {
    const planner = buildHandoffPacket({
      role: 'planner',
      plan: 'Step 1: fix auth\nStep 2: add tests',
      specSummary: 'spec summary',
      fallbackSlice: '3: source line',
      transcript: 'FULL TRANSCRIPT CONTENT',
      roadmap: 'ROADMAP SECRET',
      events: 'events.jsonl raw line',
    });
    expect(planner.role).toBe('planner');
    expect(planner.content).toContain('Step 1: fix auth');
    expect(planner.content).toContain('Fallback recovery slice');
    expect(planner.content).toContain('3: source line');
    expect(planner.content).not.toContain('FULL TRANSCRIPT CONTENT');
    expect(planner.content).not.toContain('ROADMAP SECRET');
    expect(planner.content).not.toContain('events.jsonl raw line');

    const tester = buildHandoffPacket({
      role: 'tester',
      changedTestFiles: ['tests/auth.test.ts', 'tests/login.test.ts'],
      diffSummary: '2 files changed, 10 insertions',
    });
    expect(tester.content).toContain('tests/auth.test.ts');
    expect(tester.content).toContain('2 files changed, 10 insertions');

    const longDiff = `+${'a'.repeat(2000)}`;
    const passed = buildHandoffPacket({
      role: 'executor_pass',
      diff: longDiff,
      exitCode: 0,
      maxDiffBytes: 120,
    });
    expect(passed.content).toContain('[handoff role=executor_pass]');
    expect(passed.content).toContain('Gate exit code: 0');
    expect(passed.content).toContain('...[truncated]');
    expect(passed.content).not.toContain('a'.repeat(500));

    const failed = buildHandoffPacket({
      role: 'executor_fail',
      diff: '+short diff',
      exitCode: 1,
      errorLog: `first error\nsecond error\n${'e'.repeat(1000)}`,
      maxErrorLogBytes: 40,
      fixes: [
        { verified_fix_summary: 'fix one', status: 'active' },
        { verified_fix_summary: 'stale fix', status: 'stale' },
        { verified_fix_summary: 'fix two', status: 'active' },
        { verified_fix_summary: 'fix three', status: 'active' },
      ],
    });
    expect(failed.content).toContain('[handoff role=executor_fail]');
    expect(failed.content).toContain('Gate exit code: 1');
    expect(failed.content).toContain('fix one');
    expect(failed.content).toContain('fix two');
    expect(failed.content).not.toContain('stale fix');
    expect(failed.content).not.toContain('fix three');
    expect(failed.content).toContain('[truncated]');
    expect(failed.content).not.toContain('e'.repeat(200));
  });
});
