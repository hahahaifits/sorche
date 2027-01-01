import { describe, expect, test } from 'bun:test';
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
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FlowConfigSchema,
  hasTemplatePlaceholders,
  loadAgentsInstructions,
  resolveAgentsScope,
  runPreflight,
} from '../apps/server/src/governance/governance-loader';
import type { DigestTrigger } from '../apps/server/src/governance/governance-loader';
import type { DigestRow } from '../apps/server/src/governance/roadmap-digest';
import {
  appendDigestRow,
  DIGEST_HEADING,
  formatDigestRow,
  openWatermarkDatabase,
  readWatermark,
  shouldAppendDigest,
  suggestImprovement,
  writeWatermark,
} from '../apps/server/src/governance/roadmap-digest';
import {
  archiveDoneDetails,
  parseProgress,
  projectBoardToProgress,
  renderActiveContext,
  setSectionStatus,
  validateProgress,
  writeResumePointer,
} from '../apps/server/src/governance/progress-sync';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const progressPath = join(projectRoot, 'workspace/governance/docs/PROGRESS.md');
const flowPath = join(projectRoot, 'workspace/flows/flow.json');
const rawProgress = readFileSync(progressPath, 'utf8');
const rawFlow = readFileSync(flowPath, 'utf8');


const SAMPLE_PROGRESS_MD = [
  "# PROGRESS: project-sorche",
  "",
  "Legenda: `=ACT` aktif (hanya satu) \u00b7 `=DONE` selesai \u00b7 `=TODO` belum \u00b7 `=BLK` gerbang tertunda",
  "",
  "## Ringkasan",
  "",
  "- Bagian aktif: `Bagian 2: Governance Layer (v1.6) =ACT`",
  "- Diperbarui: 2027-01-01",
  "- Terblokir: tidak ada",
  "- Gerbang tertunda (`=BLK`): tidak ada",
  "",
  "## Resume Pointer (disinkronkan mesin)",
  "",
  "- Run: `\u2014` | Mode eksekusi: sequential | Worktree: `main` | Commit: working tree",
  "- Gate terakhir: `PASS (exit 0)` \u2014 `bun test` + `bun run typecheck` (retry: 0/2)",
  "- Active cluster: `\u2014` (belum ada registry)",
  "- Active error refs: `\u2014`",
  "- Extension queue terkait: `\u2014`",
  "- Next atomic action: Step 2 \u2014 implementasi `apps/server/src/probe.ts` dan `apps/server/src/governance/governance-loader.ts` (resolver scope AGENTS global/node/none + preflight 0 token) lalu jalankan preflight.",
  "- Read budget (minimal): `workspace/governance/docs/PROGRESS.md` (Ringkasan + `=ACT`), `workspace/flows/flow.json`, `package.json`, `apps/server/src/governance/governance-loader.ts`, `apps/server/src/probe.ts` (target Step 2).",
  "",
  "## Keputusan terkunci (taktis)",
  "",
  "- Runtime proyek: **Bun** \u2014 gate default `bun test`, SQLite via `bun:sqlite`, hashing via `node:crypto`; tidak memakai `npm test`.",
  "- Mirror knowledge errors dari **repo root**: `workspace/knowledge/errors/apps/server/src/governance/governance-loader/<hash>.json` (tanpa prefix `/src` tambahan).",
  "- Lookup error playbook menyertakan fallback **SQLite FTS5** ter-scope seluruh repo, difilter `error_type` / `gate_cmd`, untuk error yang berasal dari modul lain.",
  "- Aturan stale: `fail_after_reuse_count >= knowledge_limits.max_fail_after_reuse` \u2192 status `'stale'`.",
  "- Semua path governance tetap di `workspace/governance/` dan dibaca dari `workspace/flows/flow.json` (tidak pernah hardcoded).",
  "- `ROADMAP.md` tidak pernah masuk konteks AI rutin (`inject_into_ai_context: false`).",
  "- `tests/**` terkunci bagi peran `executor`; peran `tester` pemilik perubahan test.",
  "- v1.7: bootstrap gate `=BLK` sampai signoff user; `layout_mode` mendukung `default_v1.7` (`.sorche/`) dan `custom_layout` (`workspace/` dogfooding, path dari `flow.json`); `bwrap` hanya membungkus shell worker (bukan `opencode serve`); `docs/PROGRESS.md` RO di shell dan ditulis host dari output terstruktur; mirror error tetap repo-root; `docs.validate_ref_links_in_gate` false sampai `docs/INDEX.md` ada.",
  "",
  "## Temuan",
  "",
  "- `opencode --help` di environment ini menunjuk binary desktop/Rune tooling (bukan CLI server OpenCode); config global `~/.config/opencode/opencode.json` belum punya aturan permission proyek.",
  "- Belum ada `workspace/knowledge/registries/*.json` maupun indeks FTS5 nyata; menunggu implementasi Step 2+.",
  "",
  "### Bagian 1: Scaffold Direktori & Kontrak v1.0\u2013v1.5 =DONE",
  "- [x] Struktur `apps/web`, `apps/server`, `workspace`, `sorche.db`",
  "- [x] Kontrak error playbook, registry rumpun, queue dispatcher (`apps/server/src/knowledge/`)",
  "- [x] Step 1: Bun workspace (`package.json`, `tsconfig.json`, `tests/smoke.test.ts`), `.gitattributes`, gate `bun test`",
  "- [x] Step 1: rekonsiliasi kontrak 6 stub + `flow.json` v1.6 + `PROGRESS.md` + `workspace/knowledge/README.md`",
  "",
  "### Bagian 2: Governance Layer (v1.6) =ACT",
  "- [x] Direktori `governance/` (server, web), artifak `workspace/governance/`",
  "- [x] Konfigurasi `flow.json` blok `router` dan `governance`",
  "- [ ] Step 2: implementasi `apps/server/src/probe.ts` + `governance-loader.ts` (resolver scope AGENTS + preflight 0 token)",
  "- [ ] Implementasi `progress-sync.ts` (Resume Pointer, `=ACT`/`=DONE`/`=BLK`, arsip)",
  "- [ ] Implementasi `roadmap-digest.ts` (\u00a711 append-only ROADMAP.md)",
  "- [x] Kontrak v1.7: `bootstrap/bootstrapper.ts` + `bootstrap/doc-ref-validator.ts`; patch governance-loader/roadmap-digest/progress-sync/error-playbook",
  "",
  "### Bagian 3: Implementasi Knowledge Layer (v1.5) =TODO",
  "- [ ] `error-playbook.ts`: normalisasi signature, mirror repo root, `_refs.json`, stale `>=`",
  "- [ ] `symbol-registry.ts`: tree-sitter, cluster mapper, split guard",
  "- [ ] `queue-dispatcher.ts`: dispatch dalam rumpun vs lintas gate",
  "- [ ] Indeks FTS5 di `sorche.db`",
  "",
  "### Bagian 4: Core Engine & Frontend =TODO",
  "- [ ] `engine/` (router, gate, runner, handoff), `adapters/opencode-adapter.ts`",
  "- [x] Kontrak v1.7: `sandbox/path-policy.ts`, `sandbox/shell-sandbox.ts`, `engine/error-report.ts`, `engine/fallback-router.ts`",
  "- [ ] `api/` HTTP + WebSocket",
  "- [ ] UI `canvas/`, `inspector/`, `telemetry/`, `knowledge/`, `governance/`",
].join('\n');

const governanceFixtureFiles = [
  'workspace/governance/AGENTS.md',
  'workspace/governance/nodes/executor.AGENTS.md',
  'workspace/governance/nodes/tester.AGENTS.md',
  'workspace/governance/ROADMAP.md',
];

function makeTempProject(
  mutateFlow?: (flow: Record<string, any>) => void,
  mutateProject?: (root: string) => void,
): string {
  const root = mkdtempSync(join('/tmp', 'sorche-gov-test-'));
  const flow = JSON.parse(rawFlow) as Record<string, any>;
  if (mutateFlow) mutateFlow(flow);
  mkdirSync(join(root, 'workspace/flows'), { recursive: true });
  mkdirSync(join(root, 'workspace/governance/nodes'), { recursive: true });
  mkdirSync(join(root, 'workspace/governance/docs'), { recursive: true });
  writeFileSync(join(root, 'workspace/flows/flow.json'), JSON.stringify(flow, null, 2));
  for (const relativePath of governanceFixtureFiles) {
    copyFileSync(
      join(projectRoot, relativePath),
      join(root, relativePath),
    );
  }
  writeFileSync(
    join(root, 'workspace/governance/docs/PROGRESS.md'),
    SAMPLE_PROGRESS_MD,
  );
  if (mutateProject) mutateProject(root);
  return root;
}

const sampleRow: DigestRow = {
  date: '2027-01-02',
  ref: 'run-042',
  stage: 'T1',
  status: 'DRIFT',
  planVsActual: 'plan | actual\nsecond line',
  blocker: 'blocked\r\nby something',
  handling: 'rollback and retry',
  improvement: 'add rule',
};

describe('progress-sync', () => {
  test('parses live PROGRESS.md with structural invariants', () => {
    const { document } = parseProgress(rawProgress);
    expect(document.title).toBe('PROGRESS: project-sorche');
    expect(document.legend).toContain('Legenda:');
    const validation = validateProgress(document);
    expect(validation.ok).toBe(true);
    expect(validation.activeCount).toBe(1);
    expect(document.summary.activeSection).toBeTruthy();
    expect(document.pointer.worktree.length).toBeGreaterThan(0);
    expect(document.lockedDecisions.length).toBeGreaterThan(0);
    expect(document.findings.length).toBeGreaterThan(0);
    expect(document.sections.length).toBeGreaterThan(0);
  });

  test('parses frozen SAMPLE_PROGRESS_MD fixture with stable field assertions', () => {
    const { document } = parseProgress(SAMPLE_PROGRESS_MD);
    expect(document.title).toBe('PROGRESS: project-sorche');
    expect(document.legend).toContain('Legenda:');
    expect(document.summary.activeSection).toBe(
      'Bagian 2: Governance Layer (v1.6) =ACT',
    );
    expect(document.summary.updatedAt).toBe('2027-01-01');
    expect(document.summary.blocked).toEqual([]);
    expect(document.summary.blockedGates).toEqual([]);
    expect(document.pointer.runId).toBeUndefined();
    expect(document.pointer.executionMode).toBe('sequential');
    expect(document.pointer.worktree).toBe('main');
    expect(document.pointer.lastCommit).toBe('working tree');
    expect(document.pointer.lastGate).toEqual({
      result: 'PASS',
      exitCode: 0,
      command: 'bun test + bun run typecheck',
      retryCount: 0,
      maxRetry: 2,
    });
    expect(document.pointer.activeCluster).toBeUndefined();
    expect(document.pointer.activeErrorRefs).toEqual([]);
    expect(document.pointer.extensionQueueIds).toEqual([]);
    expect(document.pointer.readBudget.length).toBeGreaterThan(0);
    expect(document.lockedDecisions).toContain('Runtime proyek: **Bun**');
    expect(document.findings).toContain('opencode --help');
    expect(document.sections.map((section) => section.status)).toEqual([
      '=DONE',
      '=ACT',
      '=TODO',
      '=TODO',
    ]);
    const validation = validateProgress(document);
    expect(validation).toEqual({ ok: true, errors: [], activeCount: 1 });
  });

  test('decodes sentinels and FAIL gate lines from SAMPLE_PROGRESS_MD', () => {
    const markdown = SAMPLE_PROGRESS_MD
      .replace(
        /^- Run: .*$/m,
        '- Run: `tidak ada` | Mode eksekusi: sequential | Worktree: `main` | Commit: `—`',
      )
      .replace(
        /^- Gate terakhir: .*$/m,
        '- Gate terakhir: FAIL (exit 7) -- bun test (retry: 2/3)',
      )
      .replace(/^- Active cluster: .*$/m, '- Active cluster: —')
      .replace(/^- Next atomic action: .*$/m, '- Next atomic action: do the thing')
      .replace(/^- Read budget \(minimal\): .*$/m, '- Read budget (minimal): `a.ts`');
    const { document } = parseProgress(markdown);
    expect(document.pointer.runId).toBeUndefined();
    expect(document.pointer.lastCommit).toBe('');
    expect(document.pointer.lastGate).toEqual({
      result: 'FAIL',
      exitCode: 7,
      command: 'bun test',
      retryCount: 2,
      maxRetry: 3,
    });
    expect(document.summary.blocked).toEqual([]);
    expect(document.summary.blockedGates).toEqual([]);
    expect(document.pointer.activeCluster).toBeUndefined();
    expect(document.pointer.activeErrorRefs).toEqual([]);
    expect(document.pointer.extensionQueueIds).toEqual([]);
    expect(document.pointer.readBudget).toEqual(['a.ts']);
    expect(document.lockedDecisions).toContain('Runtime proyek: **Bun**');
    expect(document.findings).toContain('opencode --help');

    const sentinelMarkdown = markdown.replace(
      'FAIL (exit 7) -- bun test (retry: 2/3)',
      '— (retry: 1/3)',
    );
    const sentinelDoc = parseProgress(sentinelMarkdown).document;
    expect(sentinelDoc.pointer.lastGate).toEqual({
      result: 'NOT_RUN',
      retryCount: 1,
      maxRetry: 3,
    });
    expect(validateProgress(sentinelDoc).ok).toBe(true);
  });

  test('writeResumePointer rewrites only the pointer block', () => {
    const original = parseProgress(SAMPLE_PROGRESS_MD).document;
    const updated = writeResumePointer(SAMPLE_PROGRESS_MD, {
      runId: 'run-042',
      activeErrorRefs: ['workspace/knowledge/errors/a.json'],
      extensionQueueIds: ['req-004'],
      lastGate: {
        result: 'FAIL',
        exitCode: 1,
        command: 'bun test -- authn',
        retryCount: 1,
        maxRetry: 3,
      },
    });
    const parsed = parseProgress(updated).document;
    expect(parsed.legend).toBe(original.legend);
    expect(parsed.lockedDecisions).toBe(original.lockedDecisions);
    expect(parsed.findings).toBe(original.findings);
    expect(parsed.sections).toEqual(original.sections);
    expect(parsed.pointer).toEqual({
      runId: 'run-042',
      executionMode: 'sequential',
      worktree: 'main',
      lastCommit: 'working tree',
      lastGate: {
        result: 'FAIL',
        exitCode: 1,
        command: 'bun test -- authn',
        retryCount: 1,
        maxRetry: 3,
      },
      activeErrorRefs: ['workspace/knowledge/errors/a.json'],
      extensionQueueIds: ['req-004'],
      nextAtomicAction: original.pointer.nextAtomicAction,
      readBudget: original.pointer.readBudget,
    });
  });

  test('setSectionStatus normalizes Bagian prefix and transitions cleanly', () => {
    const demoted = setSectionStatus(
      SAMPLE_PROGRESS_MD,
      '2: Governance Layer (v1.6)',
      '=DONE',
    );
    const demotedDoc = parseProgress(demoted).document;
    expect(demotedDoc.summary.activeSection).toBeUndefined();
    expect(validateProgress(demotedDoc).activeCount).toBe(0);

    const promoted = setSectionStatus(
      demoted,
      'Bagian 3: Implementasi Knowledge Layer (v1.5)',
      '=ACT',
    );
    const promotedDoc = parseProgress(promoted).document;
    expect(validateProgress(promotedDoc).ok).toBe(true);
    expect(promotedDoc.summary.activeSection).toContain(
      'Bagian 3: Implementasi Knowledge Layer (v1.5)',
    );
    expect(
      promotedDoc.sections.filter((section) => section.status === '=ACT'),
    ).toHaveLength(1);

    const doubleActive = setSectionStatus(
      SAMPLE_PROGRESS_MD,
      'Bagian 3: Implementasi Knowledge Layer (v1.5)',
      '=ACT',
    );
    const doubleValidation = validateProgress(
      parseProgress(doubleActive).document,
    );
    expect(doubleValidation.ok).toBe(false);
    expect(doubleValidation.activeCount).toBe(2);

    expect(() =>
      setSectionStatus(SAMPLE_PROGRESS_MD, '9: Missing Section', '=DONE'),
    ).toThrow();
  });

  test('validateProgress rejects zero/two =ACT and bad retry counts', () => {
    const zero = SAMPLE_PROGRESS_MD.replace(
      '### Bagian 2: Governance Layer (v1.6) =ACT',
      '### Bagian 2: Governance Layer (v1.6) =TODO',
    );
    const zeroValidation = validateProgress(parseProgress(zero).document);
    expect(zeroValidation.ok).toBe(false);
    expect(zeroValidation.activeCount).toBe(0);
    expect(zeroValidation.errors.join(' ')).toContain('=ACT');

    const two = SAMPLE_PROGRESS_MD.replace(
      '### Bagian 3: Implementasi Knowledge Layer (v1.5) =TODO',
      '### Bagian 3: Implementasi Knowledge Layer (v1.5) =ACT',
    );
    const twoValidation = validateProgress(parseProgress(two).document);
    expect(twoValidation.ok).toBe(false);
    expect(twoValidation.activeCount).toBe(2);

    const badRetry = SAMPLE_PROGRESS_MD.replace('(retry: 0/2)', '(retry: 3/2)');
    const retryValidation = validateProgress(
      parseProgress(badRetry).document,
    );
    expect(retryValidation.ok).toBe(false);
    expect(retryValidation.errors.join(' ')).toContain('retryCount');
  });

  test('archiveDoneDetails compresses only =DONE sections', () => {
    const archived = archiveDoneDetails(SAMPLE_PROGRESS_MD);
    expect(archived).not.toContain(
      'Step 1: rekonsiliasi kontrak 6 stub',
    );
    expect(archived).toContain('events.jsonl');
    expect(archived).toContain('Git history');
    expect(archived).toContain('### Bagian 2: Governance Layer (v1.6) =ACT');
    expect(archived).toContain('Step 2: implementasi `apps/server/src/probe.ts`');
    expect(archived).toContain(
      '### Bagian 3: Implementasi Knowledge Layer (v1.5) =TODO',
    );

    const noteMarkdown = [
      '# PROGRESS: notes',
      '',
      '### Bagian 1: Done =DONE',
      '- [x] first',
      '- [x] second',
      '- Note: keep this note',
      '',
      '### Bagian 2: Active =ACT',
      '- [ ] work',
      '',
    ].join('\n');
    const noteArchived = archiveDoneDetails(noteMarkdown);
    expect(noteArchived).toContain('- Note: keep this note');
    expect(noteArchived).not.toContain('- [x] first');
    expect(noteArchived).toContain('### Bagian 2: Active =ACT');
    expect(noteArchived).toContain('- [ ] work');
  });

  test('renderActiveContext returns only Ringkasan + active section for frozen fixture', () => {
    const context = renderActiveContext(SAMPLE_PROGRESS_MD);
    expect(context).toContain('## Ringkasan');
    expect(context).toContain('### Bagian 2: Governance Layer (v1.6) =ACT');
    expect(context).toContain('Step 2: implementasi');
    expect(context).not.toContain('## Resume Pointer');
    expect(context).not.toContain('### Bagian 1:');
    expect(context).not.toContain('### Bagian 3:');
    expect(context).not.toContain('### Bagian 4:');

    const zero = SAMPLE_PROGRESS_MD.replace(
      '### Bagian 2: Governance Layer (v1.6) =ACT',
      '### Bagian 2: Governance Layer (v1.6) =TODO',
    );
    expect(() => renderActiveContext(zero)).toThrow();
  });

  test('renderActiveContext live PROGRESS.md includes Ringkasan + =ACT and excludes =DONE/=TODO', () => {
    const context = renderActiveContext(rawProgress);
    expect(context).toContain('## Ringkasan');
    expect(context).toContain('=ACT');
    expect(context).not.toContain('## Resume Pointer');
    expect(context).not.toMatch(/### .* =DONE/);
    expect(context).not.toMatch(/### .* =TODO/);
  });
});

describe('governance-loader', () => {
  test('live preflight passes and never leaks ROADMAP content', async () => {
    const result = await runPreflight(projectRoot);
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.agentsByRole.executor).toContain('Delta Aturan Node: Executor');
    expect(result.agentsByRole.executor).toContain('AGENTS: Global Rules');
    expect(result.agentsByRole.router).toBe('');
    const joined = Object.values(result.agentsByRole)
      .filter((value): value is string => typeof value === 'string')
      .join('\n');
    expect(joined).not.toContain('ROADMAP: project-sorche');
    expect(joined).not.toContain(DIGEST_HEADING);
    expect(joined).not.toContain('Dokumen milik user');
  });

  test('FlowConfigSchema validates v1.7 and rejects invalid variants', () => {
    const base = JSON.parse(rawFlow) as Record<string, any>;
    expect(FlowConfigSchema.safeParse(base).success).toBe(true);

    const v17 = JSON.parse(rawFlow) as Record<string, any>;
    v17.version = '1.7';
    delete v17.parallel;
    delete v17.governance.status_markers.wait;
    const parsedV17 = FlowConfigSchema.safeParse(v17);
    expect(parsedV17.success).toBe(true);
    if (parsedV17.success) {
      expect(parsedV17.data.parallel.enabled).toBe(false);
      expect(parsedV17.data.governance.status_markers.wait).toBe('=WAIT');
    }

    const check = (mutate: (flow: Record<string, any>) => void): boolean => {
      const flow = JSON.parse(rawFlow) as Record<string, any>;
      mutate(flow);
      return FlowConfigSchema.safeParse(flow).success;
    };

    expect(
      check((flow) => {
        flow.governance.roadmap.inject_into_ai_context = true;
      }),
    ).toBe(false);
    expect(
      check((flow) => {
        flow.error_recovery.fallback_router.enabled = true;
        flow.error_recovery.entry_node = null;
      }),
    ).toBe(false);
    expect(
      check((flow) => {
        flow.governance.agents.node_overrides.executor = { scope: 'node' };
      }),
    ).toBe(false);
    expect(
      check((flow) => {
        const group = {
          cluster: 'auth',
          layer: 'application-security',
          responsibility: 'auth',
          modules: ['apps/server/src/auth/a.ts'],
          external_gates: [],
          frozen_public_api: false,
        };
        flow.module_groups = [
          group,
          {
            ...group,
            modules: ['apps/server/src/auth/b.ts'],
          },
        ];
      }),
    ).toBe(false);
  });

  test('hasTemplatePlaceholders detects Blueprint §2 tags', () => {
    for (const tag of [
      '{{',
      'PETUNJUK',
      '[WAJIB]',
      '[OPSIONAL]',
      '[BOLEH-HAPUS]',
    ]) {
      expect(hasTemplatePlaceholders(`before ${tag} after`)).toBe(true);
    }
    expect(hasTemplatePlaceholders('clean document text')).toBe(false);
  });

  test('resolveAgentsScope uses node > roleFallback > default', () => {
    const flow = JSON.parse(rawFlow) as Record<string, any>;
    const config = flow.governance;
    expect(resolveAgentsScope('executor', config)).toEqual({
      scope: 'node',
      path: 'workspace/governance/nodes/executor.AGENTS.md',
    });
    expect(resolveAgentsScope('unknown-node', config, 'executor')).toEqual({
      scope: 'node',
      path: 'workspace/governance/nodes/executor.AGENTS.md',
    });
    expect(resolveAgentsScope('unknown-node', config)).toEqual({
      scope: 'global',
      path: 'workspace/governance/AGENTS.md',
    });
    expect(resolveAgentsScope('router', config)).toEqual({ scope: 'none' });

    const withNodeOverride = structuredClone(config);
    withNodeOverride.agents.node_overrides['custom-node'] = { scope: 'global' };
    expect(
      resolveAgentsScope('custom-node', withNodeOverride, 'executor'),
    ).toEqual({
      scope: 'global',
      path: 'workspace/governance/AGENTS.md',
    });

    const defaultNone = structuredClone(config);
    defaultNone.agents.default_scope = 'none';
    expect(resolveAgentsScope('unknown-node', defaultNone)).toEqual({
      scope: 'none',
    });
  });

  test('loadAgentsInstructions loads global + node delta and rejects traversal', async () => {
    const flow = JSON.parse(rawFlow) as Record<string, any>;
    const config = flow.governance;
    const executorText = await loadAgentsInstructions(
      'executor',
      config,
      projectRoot,
    );
    expect(executorText).toContain('AGENTS: Global Rules');
    expect(executorText).toContain('Delta Aturan Node: Executor');

    const bad = structuredClone(config);
    bad.agents.node_overrides.executor.path = '../outside.AGENTS.md';
    await expect(
      loadAgentsInstructions('executor', bad, projectRoot),
    ).rejects.toThrow();

    const missing = structuredClone(config);
    missing.agents.node_overrides.executor.path =
      'workspace/governance/nodes/missing.AGENTS.md';
    await expect(
      loadAgentsInstructions('executor', missing, projectRoot),
    ).rejects.toThrow();
  });

  test('preflight rejects executor missing tests/** deny', async () => {
    const root = makeTempProject((flow) => {
      flow.nodes[0].denied_paths = ['workspace/**'];
    });
    try {
      const result = await runPreflight(root);
      expect(result.ok).toBe(false);
      expect(
        result.issues.some(
          (issue) =>
            issue.severity === 'error' && issue.code === 'tests_lock_missing',
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('preflight rejects dual flow.json locations', async () => {
    const root = makeTempProject();
    try {
      mkdirSync(join(root, '.sorche'), { recursive: true });
      writeFileSync(
        join(root, '.sorche/flow.json'),
        readFileSync(join(root, 'workspace/flows/flow.json'), 'utf8'),
      );
      const result = await runPreflight(root);
      expect(result.ok).toBe(false);
      expect(result.agentsByRole).toEqual({});
      expect(result.issues.some((issue) => issue.code === 'flow_ambiguous')).toBe(
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('preflight rejects placeholder tags in governance artifacts', async () => {
    const root = makeTempProject(undefined, (project) => {
      const path = join(project, 'workspace/governance/AGENTS.md');
      writeFileSync(path, `${readFileSync(path, 'utf8')}\nPETUNJUK leftover\n`);
    });
    try {
      const result = await runPreflight(root);
      expect(result.ok).toBe(false);
      expect(
        result.issues.some(
          (issue) =>
            issue.severity === 'error' &&
            issue.code === 'template_placeholder',
        ),
      ).toBe(true);
      expect(
        result.issues.some((issue) => issue.message.includes('PETUNJUK leftover')),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('roadmap-digest', () => {
  test('formatDigestRow sanitizes pipes and newlines', () => {
    const formatted = formatDigestRow(sampleRow);
    expect(formatted).toBe(
      '| 2027-01-02 (`run-042`) | **T1** · `DRIFT` | plan \\| actual second line | blocked by something | rollback and retry | add rule |',
    );
    expect(formatted).not.toContain('\n');
  });

  test('appendDigestRow appends after the last table row only', () => {
    const base = [
      '# ROADMAP: test',
      '',
      `${DIGEST_HEADING} (append-only, otomatis)`,
      '',
      'Intro prose.',
      '',
      '| Tanggal / Ref | Tahap & Status | Rencana vs Aktual | Kendala | Penanganan | Improvement yang Dapat Dilakukan |',
      '|---|---|---|---|---|---|',
      '| 2027-01-01 (`run-001`) | **T0** · `=DONE` | a | b | c | d |',
      '',
      '## 12. Later Section',
      '',
      'keep this untouched',
      '',
    ].join('\n');
    const formatted = formatDigestRow(sampleRow);
    const appended = appendDigestRow(base, sampleRow);
    expect(appended).toContain(formatted);
    expect(appended.replace(`${formatted}\n`, '') === base).toBe(true);
    expect(appended).toContain('## 12. Later Section');
    expect(appendDigestRow(appended, sampleRow) === appended).toBe(true);
    expect(() => appendDigestRow('# no heading\n', sampleRow)).toThrow();
  });

  test('shouldAppendDigest and suggestImprovement', () => {
    const triggers: DigestTrigger[] = [
      'cache_drop_threshold',
      'cross_gate_request',
      'error_marked_stale',
      'scope_redirect_limit',
      'bootstrap_signoff_needed',
      'model_escalation',
      'budget_breach',
    ];
    expect(shouldAppendDigest('cache_drop_threshold', triggers)).toBe(true);
    expect(shouldAppendDigest('stage_transition', triggers)).toBe(false);
    for (const trigger of triggers) {
      const suggestion = suggestImprovement({ trigger, row: sampleRow });
      expect(typeof suggestion).toBe('string');
      expect(suggestion!.length).toBeGreaterThan(0);
    }
    expect(
      suggestImprovement({ trigger: 'stage_transition', row: sampleRow }),
    ).toBeNull();
  });

  test('watermark round-trips in a temp SQLite database', async () => {
    const tempDir = mkdtempSync(join('/tmp', 'sorche-wm-test-'));
    const dbPath = join(tempDir, 'sorche.db');
    try {
      expect(await readWatermark(tempDir, dbPath)).toEqual({});
      await writeWatermark(
        tempDir,
        { lastRef: 'run-042', lastDate: '2027-01-02' },
        dbPath,
      );
      expect(await readWatermark(tempDir, dbPath)).toEqual({
        lastRef: 'run-042',
        lastDate: '2027-01-02',
      });
      await writeWatermark(tempDir, { lastRef: 'run-043' }, dbPath);
      expect(await readWatermark(tempDir, dbPath)).toEqual({
        lastRef: 'run-043',
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('watermark default path resolves from flow.json layout mode', async () => {
    const customRoot = makeTempProject();
    try {
      await writeWatermark(customRoot, { lastRef: 'run-custom' });
      expect(existsSync(join(customRoot, 'sorche.db'))).toBe(true);
      expect(await readWatermark(customRoot)).toEqual({
        lastRef: 'run-custom',
      });
    } finally {
      rmSync(customRoot, { recursive: true, force: true });
    }

    const defaultRoot = mkdtempSync(join('/tmp', 'sorche-wm-default-'));
    try {
      mkdirSync(join(defaultRoot, '.sorche'), { recursive: true });
      const flow = JSON.parse(rawFlow) as Record<string, any>;
      flow.bootstrap.layout_mode = 'default_v1.7';
      flow.bootstrap.sorche_dir = '.sorche';
      writeFileSync(
        join(defaultRoot, '.sorche/flow.json'),
        JSON.stringify(flow, null, 2),
      );
      await writeWatermark(defaultRoot, { lastRef: 'run-default' });
      expect(existsSync(join(defaultRoot, '.sorche/sorche.db'))).toBe(true);
      expect(await readWatermark(defaultRoot)).toEqual({
        lastRef: 'run-default',
      });
    } finally {
      rmSync(defaultRoot, { recursive: true, force: true });
    }
  });
});

describe('hardening regressions', () => {
  test('loadAgentsInstructions rejects symlink escaping project root', async () => {
    const outsideDir = mkdtempSync(join('/tmp', 'sorche-outside-test-'));
    const outsideFile = join(outsideDir, 'outside.AGENTS.md');
    writeFileSync(outsideFile, 'OUTSIDE_SECRET\n');
    const root = makeTempProject();
    try {
      const deltaPath = join(
        root,
        'workspace/governance/nodes/executor.AGENTS.md',
      );
      rmSync(deltaPath, { force: true });
      symlinkSync(outsideFile, deltaPath);
      const flow = JSON.parse(rawFlow) as Record<string, any>;
      await expect(
        loadAgentsInstructions('executor', flow.governance, root),
      ).rejects.toThrow(/symlink|escapes/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('FlowConfigSchema rejects governance path collisions with roadmap.path', () => {
    const check = (mutate: (flow: Record<string, any>) => void): boolean => {
      const flow = JSON.parse(rawFlow) as Record<string, any>;
      mutate(flow);
      return FlowConfigSchema.safeParse(flow).success;
    };
    expect(
      check((flow) => {
        flow.governance.agents.global_path =
          `./${flow.governance.roadmap.path}`;
      }),
    ).toBe(false);
    expect(
      check((flow) => {
        flow.governance.agents.node_overrides.executor.path =
          flow.governance.roadmap.path;
      }),
    ).toBe(false);
    expect(
      check((flow) => {
        flow.governance.progress.path =
          'workspace/governance/docs/../ROADMAP.md';
      }),
    ).toBe(false);
  });

  test('preflight rejects tests/** in executor allowed_paths and accepts ./tests/** deny', async () => {
    const allowedRoot = makeTempProject((flow) => {
      flow.nodes[0].allowed_paths = ['apps/**', 'tests/**'];
    });
    try {
      const result = await runPreflight(allowedRoot);
      expect(result.ok).toBe(false);
      expect(
        result.issues.some((issue) => issue.code === 'tests_allowed_conflict'),
      ).toBe(true);
    } finally {
      rmSync(allowedRoot, { recursive: true, force: true });
    }

    const deniedRoot = makeTempProject((flow) => {
      flow.nodes[0].denied_paths = ['./tests/**'];
    });
    try {
      const result = await runPreflight(deniedRoot);
      expect(result.ok).toBe(true);
      expect(
        result.issues.some((issue) => issue.code === 'tests_lock_missing'),
      ).toBe(false);
    } finally {
      rmSync(deniedRoot, { recursive: true, force: true });
    }
  });

  test('preflight dual-mode progress validation for sequential and parallel', async () => {
    const runTemp = async (
      flowMutator: ((flow: Record<string, any>) => void) | undefined,
      progressContent: string,
    ): Promise<Awaited<ReturnType<typeof runPreflight>>> => {
      const root = makeTempProject(flowMutator, (project) => {
        writeFileSync(
          join(project, 'workspace/governance/docs/PROGRESS.md'),
          progressContent,
        );
      });
      try {
        return await runPreflight(root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    const zeroActive = SAMPLE_PROGRESS_MD.replace(
      '### Bagian 2: Governance Layer (v1.6) =ACT',
      '### Bagian 2: Governance Layer (v1.6) =TODO',
    );
    const twoActive = SAMPLE_PROGRESS_MD.replace(
      '### Bagian 3: Implementasi Knowledge Layer (v1.5) =TODO',
      '### Bagian 3: Implementasi Knowledge Layer (v1.5) =ACT',
    );
    const threeActive = twoActive.replace(
      '### Bagian 4: Core Engine & Frontend =TODO',
      '### Bagian 4: Core Engine & Frontend =ACT',
    );

    const sequentialZero = await runTemp(undefined, zeroActive);
    expect(sequentialZero.ok).toBe(false);
    const sequentialTwo = await runTemp(undefined, twoActive);
    expect(sequentialTwo.ok).toBe(false);

    const enableParallel = (flow: Record<string, any>): void => {
      flow.parallel.enabled = true;
      flow.parallel.max_parallel_lanes = 2;
    };
    const parallelZero = await runTemp(enableParallel, zeroActive);
    expect(parallelZero.ok).toBe(true);
    const parallelTwo = await runTemp(enableParallel, twoActive);
    expect(parallelTwo.ok).toBe(true);
    const parallelThree = await runTemp(enableParallel, threeActive);
    expect(parallelThree.ok).toBe(false);
    expect(
      parallelThree.issues.some(
        (issue) =>
          issue.code === 'progress_invalid' &&
          issue.message.includes('parallel mode'),
      ),
    ).toBe(true);
  });

  test('projectBoardToProgress preserves non-board sections across 50 updates and rejects malformed markers', () => {
    const lockedBlock = SAMPLE_PROGRESS_MD.slice(
      SAMPLE_PROGRESS_MD.indexOf('## Keputusan terkunci'),
      SAMPLE_PROGRESS_MD.indexOf('## Temuan'),
    );
    const findingsBlock = SAMPLE_PROGRESS_MD.slice(
      SAMPLE_PROGRESS_MD.indexOf('## Temuan'),
      SAMPLE_PROGRESS_MD.indexOf('### Bagian 1:'),
    );
    const manualNote = '\nManual note: preserve | pipe and spaces.\n';
    let document = `${SAMPLE_PROGRESS_MD}${manualNote}`;
    for (let index = 0; index < 50; index++) {
      document = projectBoardToProgress(document, [
        {
          scope: `scope-${index}`,
          status: index % 2 === 0 ? '=ACT' : '=WAIT',
          phaseOrReason: `phase ${index}|reason\nsecond line`,
          lane: index % 2,
          lastGate: 'PASS (exit 0)\nline',
        },
      ]);
    }
    expect(document.match(/<!-- SORCHE:BOARD:START -->/g)?.length).toBe(1);
    expect(document.match(/<!-- SORCHE:BOARD:END -->/g)?.length).toBe(1);
    expect(document).toContain(lockedBlock);
    expect(document).toContain(findingsBlock);
    expect(document).toContain(manualNote);
    expect(document).toContain('| Scope | Status | Phase / Reason | Lane | Last Gate |');
    expect(document).toContain('phase 49\\|reason second line');
    expect(document).toContain('PASS (exit 0) line');
    const boardIndex = document.indexOf('<!-- SORCHE:BOARD:START -->');
    expect(boardIndex).toBeGreaterThan(document.indexOf('## Resume Pointer'));
    expect(boardIndex).toBeLessThan(document.indexOf('## Keputusan terkunci'));

    const rows = [
      {
        scope: 'scope',
        status: '=ACT',
        phaseOrReason: 'phase',
        lane: 1,
        lastGate: 'PASS',
      },
    ];
    expect(() =>
      projectBoardToProgress(
        `${SAMPLE_PROGRESS_MD}\n<!-- SORCHE:BOARD:START -->\n`,
        rows,
      ),
    ).toThrow();
    expect(() =>
      projectBoardToProgress(
        `${SAMPLE_PROGRESS_MD}\n<!-- SORCHE:BOARD:END -->\n`,
        rows,
      ),
    ).toThrow();
    expect(() =>
      projectBoardToProgress(
        '<!-- SORCHE:BOARD:END -->\n\n<!-- SORCHE:BOARD:START -->\n',
        rows,
      ),
    ).toThrow();
  });

  test('writeResumePointer preserves heading suffix and CRLF line endings', () => {
    const crlf = SAMPLE_PROGRESS_MD.replace(/\n/g, '\r\n');
    const updated = writeResumePointer(crlf, { runId: 'run-crlf' });
    expect(updated).toContain('## Resume Pointer (disinkronkan mesin)\r\n');
    expect(updated).toContain('Run: `run-crlf`');
    expect(updated.replace(/\r\n/g, '')).not.toContain('\n');
    expect(updated).not.toContain('\r\r\n');
  });

  test('watermark database applies WAL, busy_timeout, and synchronous pragmas', () => {
    const tempDir = mkdtempSync(join('/tmp', 'sorche-pragma-test-'));
    const dbPath = join(tempDir, 'sorche.db');
    try {
      const db = openWatermarkDatabase(dbPath, true);
      expect(db).not.toBeNull();
      try {
        const busy = db!.query('PRAGMA busy_timeout').get() as Record<
          string,
          unknown
        >;
        expect(Object.values(busy)).toContain(5000);
        const sync = db!.query('PRAGMA synchronous').get() as Record<
          string,
          unknown
        >;
        expect(Object.values(sync)).toContain(1);
        const journal = db!.query('PRAGMA journal_mode').get() as Record<
          string,
          unknown
        >;
        expect(String(Object.values(journal)[0]).toLowerCase()).toBe('wal');
      } finally {
        db?.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('watermark default path supports default_v1.8 layout mode', async () => {
    const root = mkdtempSync(join('/tmp', 'sorche-wm-v18-'));
    try {
      mkdirSync(join(root, '.sorche'), { recursive: true });
      const flow = JSON.parse(rawFlow) as Record<string, any>;
      flow.version = '1.8';
      flow.bootstrap.layout_mode = 'default_v1.8';
      flow.bootstrap.sorche_dir = '.sorche';
      writeFileSync(
        join(root, '.sorche/flow.json'),
        JSON.stringify(flow, null, 2),
      );
      await writeWatermark(root, { lastRef: 'run-v18' });
      expect(existsSync(join(root, '.sorche/sorche.db'))).toBe(true);
      expect(await readWatermark(root)).toEqual({ lastRef: 'run-v18' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
