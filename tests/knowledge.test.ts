import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  lookupPlaybook,
  normalizeSignature,
  recordReuseFailure,
  recordVerifiedFix,
  resolveOriginFile,
  type ErrorPlaybookEntry,
} from '../apps/server/src/knowledge/error-playbook';
import {
  createErrorFtsSearch,
  rebuildErrorFtsIndex,
  upsertErrorFtsEntry,
} from '../apps/server/src/knowledge/fts-index';
import {
  approveExtension,
  decideDispatch,
  enqueueExtension,
  type ExtensionPolicy,
} from '../apps/server/src/knowledge/queue-dispatcher';
import {
  checkSizeStatus,
  extractPublicSymbols,
  findCrossClusterImports,
  refreshClusterRegistry,
  type ClusterRegistry,
  type ModuleGroupConfig,
} from '../apps/server/src/knowledge/symbol-registry';

function createTempDir(prefix = 'sorche-knowledge-test-'): string {
  return mkdtempSync(join('/tmp', prefix));
}

function moduleStem(file: string): string {
  const normalized = file.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const directory = slash >= 0 ? normalized.slice(0, slash) : '';
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return directory ? `${directory}/${stem}` : stem;
}

function writeEntry(workspaceRoot: string, entry: ErrorPlaybookEntry): string {
  const path = join(
    workspaceRoot,
    'knowledge',
    'errors',
    moduleStem(entry.origin_file),
    `${entry.signature_hash}.json`,
  );
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
  return path;
}

function makeEntry(
  overrides: Partial<ErrorPlaybookEntry> &
    Pick<
      ErrorPlaybookEntry,
      'signature_hash' | 'origin_file' | 'error_type' | 'normalized_message'
    >,
): ErrorPlaybookEntry {
  return {
    gate_cmd: 'bun test',
    root_cause: 'stub root cause',
    verified_fix_summary: 'stub fix summary',
    fix_diff_ref: 'commit:abc1234',
    verified_count: 1,
    fail_after_reuse_count: 0,
    status: 'active',
    seen_from: [],
    external_source: null,
    ...overrides,
  };
}

describe('error-playbook', () => {
  test('normalizes timestamps, worktree paths, host paths, hex, and line numbers stably', () => {
    const first = normalizeSignature(
      'RangeError',
      '2027-01-02T03:04:05.678Z failed at /home/alice/repo/workspace/worktrees/run-7/apps/server/src/a.ts:12:3 value 0xdeadbeef',
      'bun test',
    );
    const second = normalizeSignature(
      'RangeError',
      '2027-02-03T04:05:06Z failed at /other/machine/workspace/worktrees/run-9/apps/server/src/a.ts:99:1 value 0x1234',
      'bun test',
    );
    expect(first.signatureHash).toBe(second.signatureHash);
    expect(first.signatureHash).toMatch(/^[0-9a-f]{8}$/);
    expect(first.matchKey).toBe(second.matchKey);
    expect(first.matchKey.toLowerCase()).not.toContain('2027-');
    expect(first.matchKey.toLowerCase()).not.toContain('worktrees');
    expect(first.matchKey.toLowerCase()).not.toContain('0x');
    expect(first.matchKey).not.toContain(':12:3');
  });

  test('resolveOriginFile picks deepest in-repo frame and node_modules fallback', () => {
    const root = '/tmp/sorche-project';
    const stack = [
      'Error: bad date',
      '    at parse (/tmp/sorche-project/apps/server/src/core/date-parser.ts:12:3)',
      '    at login (/tmp/sorche-project/workspace/worktrees/run-1/apps/server/src/auth/authn.ts:30:1)',
    ].join('\n');
    expect(resolveOriginFile(stack, root)).toEqual({
      originFile: 'apps/server/src/core/date-parser.ts',
      externalSource: null,
    });

    const externalTop = [
      'Error: bad date',
      '    at lib (/tmp/sorche-project/node_modules/fake-lib/index.js:1:1)',
      '    at parse (/tmp/sorche-project/apps/server/src/core/date-parser.ts:12:3)',
      '    at login (/tmp/sorche-project/apps/server/src/auth/authn.ts:30:1)',
    ].join('\n');
    expect(resolveOriginFile(externalTop, root)).toEqual({
      originFile: 'apps/server/src/core/date-parser.ts',
      externalSource: 'node_modules/fake-lib/index.js',
    });

    const diagnostic = [
      'apps/server/src/auth/authn.ts(10,5): error TS2304: Cannot find name x',
    ].join('\n');
    expect(resolveOriginFile(diagnostic, root)).toEqual({
      originFile: 'apps/server/src/auth/authn.ts',
      externalSource: null,
    });

    expect(() =>
      resolveOriginFile('    at x (../../outside.ts:1:1)', root),
    ).toThrow(/traversal/i);
  });

  test('recordVerifiedFix writes repo-root mirror and cross-module refs atomically', async () => {
    const workspaceRoot = createTempDir();
    try {
      const origin = 'apps/server/src/core/date-parser.ts';
      const callerA = 'apps/server/src/auth/authn.ts';
      const callerB = 'apps/server/src/auth/z-auth.ts';
      const { signatureHash, matchKey } = normalizeSignature(
        'RangeError',
        'Invalid time value in parseIsoOffset',
        'bun test',
      );
      const baseInput = {
        signature_hash: signatureHash,
        origin_file: origin,
        gate_cmd: 'bun test',
        error_type: 'RangeError',
        normalized_message: 'Invalid time value in parseIsoOffset',
        root_cause: 'bad offset',
        verified_fix_summary: 'normalize offset',
        fix_diff_ref: 'commit:a81d9f2',
        seen_from: [callerA],
        external_source: null,
      };

      await Promise.all([
        recordVerifiedFix(baseInput, workspaceRoot),
        recordVerifiedFix({ ...baseInput, seen_from: [callerB] }, workspaceRoot),
      ]);

      const entryPath = join(
        workspaceRoot,
        'knowledge/errors/apps/server/src/core/date-parser',
        `${signatureHash}.json`,
      );
      expect(existsSync(entryPath)).toBe(true);
      const entry = JSON.parse(
        readFileSync(entryPath, 'utf8'),
      ) as ErrorPlaybookEntry;
      expect(entry.verified_count).toBe(2);
      expect(entry.seen_from.sort()).toEqual([callerA, callerB].sort());
      expect(entry.status).toBe('active');

      for (const caller of [callerA, callerB]) {
        const refsPath = join(
          workspaceRoot,
          'knowledge/errors',
          moduleStem(caller),
          '_refs.json',
        );
        const refs = JSON.parse(readFileSync(refsPath, 'utf8')) as Array<{
          signature_hash: string;
          match_key: string;
          origin_file: string;
          ref_path: string;
        }>;
        expect(refs).toHaveLength(1);
        expect(refs[0]).toEqual({
          signature_hash: signatureHash,
          match_key: matchKey,
          origin_file: origin,
          ref_path: `knowledge/errors/apps/server/src/core/date-parser/${signatureHash}.json`,
        });
      }

      const viaRef = lookupPlaybook({
        workspaceRoot,
        currentFile: callerA,
        gateCmd: 'bun test',
        errorType: 'RangeError',
        message: 'Invalid time value in parseIsoOffset',
        limit: 2,
      });
      expect(viaRef).toHaveLength(1);
      expect(viaRef[0]?.via_ref).toBe(true);
      expect(viaRef[0]?.entry.signature_hash).toBe(signatureHash);

      const localDir = join(
        workspaceRoot,
        'knowledge/errors',
        moduleStem(callerA),
      );
      mkdirSync(localDir, { recursive: true });
      writeFileSync(
        join(localDir, `${signatureHash}.json`),
        `${JSON.stringify(entry, null, 2)}\n`,
      );
      const localFirst = lookupPlaybook({
        workspaceRoot,
        currentFile: callerA,
        gateCmd: 'bun test',
        errorType: 'RangeError',
        message: 'Invalid time value in parseIsoOffset',
        limit: 2,
      });
      expect(localFirst).toHaveLength(1);
      expect(localFirst[0]?.via_ref).toBe(false);

      const staleLocal = { ...entry, status: 'stale' as const };
      writeFileSync(
        join(localDir, `${signatureHash}.json`),
        `${JSON.stringify(staleLocal, null, 2)}\n`,
      );
      const fallbackRef = lookupPlaybook({
        workspaceRoot,
        currentFile: callerA,
        gateCmd: 'bun test',
        errorType: 'RangeError',
        message: 'Invalid time value in parseIsoOffset',
        limit: 2,
      });
      expect(fallbackRef).toHaveLength(1);
      expect(fallbackRef[0]?.via_ref).toBe(true);

      const originLookup = lookupPlaybook({
        workspaceRoot,
        currentFile: 'apps/server/src/unrelated/caller.ts',
        originFile: origin,
        gateCmd: 'bun test',
        errorType: 'RangeError',
        message: 'Invalid time value in parseIsoOffset',
        limit: 2,
      });
      expect(originLookup).toHaveLength(1);
      expect(originLookup[0]?.entry.signature_hash).toBe(signatureHash);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  test('recordReuseFailure transitions to stale at >= maxFailAfterReuse', async () => {
    const workspaceRoot = createTempDir();
    try {
      const origin = 'apps/server/src/core/date-parser.ts';
      const { signatureHash } = normalizeSignature(
        'RangeError',
        'Invalid time value in parseIsoOffset',
        'bun test',
      );
      const entry = makeEntry({
        signature_hash: signatureHash,
        origin_file: origin,
        error_type: 'RangeError',
        normalized_message: 'Invalid time value in parseIsoOffset',
        seen_from: [origin],
      });
      writeEntry(workspaceRoot, entry);

      const first = await recordReuseFailure(
        signatureHash,
        origin,
        workspaceRoot,
        2,
      );
      expect(first.fail_after_reuse_count).toBe(1);
      expect(first.status).toBe('active');
      const second = await recordReuseFailure(
        signatureHash,
        origin,
        workspaceRoot,
        2,
      );
      expect(second.fail_after_reuse_count).toBe(2);
      expect(second.status).toBe('stale');

      const hits = lookupPlaybook({
        workspaceRoot,
        currentFile: origin,
        gateCmd: 'bun test',
        errorType: 'RangeError',
        message: 'Invalid time value in parseIsoOffset',
        limit: 2,
      });
      expect(hits).toEqual([]);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  test('FTS5 fallback ranks active rows by bm25, prefers gate_cmd, and filters stale/type', () => {
    const workspaceRoot = createTempDir();
    try {
      const dbPath = join(workspaceRoot, 'fts-mirror.db');
      const make = (
        errorType: string,
        message: string,
        gateCmd: string,
        origin: string,
        status: 'active' | 'stale' = 'active',
      ): ErrorPlaybookEntry => {
        const { signatureHash } = normalizeSignature(
          errorType,
          message,
          gateCmd,
        );
        return makeEntry({
          signature_hash: signatureHash,
          origin_file: origin,
          error_type: errorType,
          normalized_message: message,
          gate_cmd: gateCmd,
          status,
        });
      };
      const e1 = make(
        'RangeError',
        'Invalid time value in parseIsoOffset timezone offset',
        'bun test',
        'src/core/parser-one.ts',
      );
      const e2 = make(
        'RangeError',
        'Invalid time value in parseIsoOffset timezone offset extra filler words filler words filler',
        'bun test',
        'src/core/parser-two.ts',
      );
      const e3 = make(
        'RangeError',
        'Invalid time value in parseIsoOffset timezone offset',
        'bun test -- other-gate',
        'src/core/parser-three.ts',
      );
      const stale = make(
        'RangeError',
        'Invalid time value in parseIsoOffset timezone offset stale',
        'bun test',
        'src/core/parser-stale.ts',
        'stale',
      );
      const otherType = make(
        'TypeError',
        'Invalid time value in parseIsoOffset timezone offset',
        'bun test',
        'src/core/parser-other.ts',
      );
      const entries = [e1, e2, e3, stale, otherType];
      for (const entry of entries) writeEntry(workspaceRoot, entry);

      expect(rebuildErrorFtsIndex(workspaceRoot, dbPath)).toBe(5);
      const search = createErrorFtsSearch(workspaceRoot, dbPath);
      const hits = lookupPlaybook({
        workspaceRoot,
        currentFile: 'src/unrelated/caller.ts',
        gateCmd: 'bun test',
        errorType: 'RangeError',
        message: e1.normalized_message,
        limit: 10,
        searchFts: search,
      });
      const hashes = hits.map((hit) => hit.entry.signature_hash);
      expect(hashes).not.toContain(stale.signature_hash);
      expect(hashes).not.toContain(otherType.signature_hash);
      expect(hashes).toContain(e1.signature_hash);
      expect(hashes).toContain(e2.signature_hash);
      expect(hashes).toContain(e3.signature_hash);
      expect(hits[0]?.entry.signature_hash).toBe(e1.signature_hash);
      expect(hashes.indexOf(e3.signature_hash)).toBeGreaterThan(
        hashes.indexOf(e1.signature_hash),
      );

      const limited = lookupPlaybook({
        workspaceRoot,
        currentFile: 'src/unrelated/caller.ts',
        gateCmd: 'bun test',
        errorType: 'RangeError',
        message: e1.normalized_message,
        limit: 2,
        searchFts: search,
      });
      expect(limited).toHaveLength(2);

      const e4 = make(
        'RangeError',
        'Upserted collision failure parseIsoOffset',
        'bun test',
        'src/core/parser-four.ts',
      );
      writeEntry(workspaceRoot, e4);
      upsertErrorFtsEntry(e4, dbPath);
      const upsertHits = search({
        errorType: 'RangeError',
        matchKey: `RangeError:${e4.normalized_message}`,
        gateCmd: 'bun test',
        limit: 5,
      });
      expect(upsertHits.map((hit) => hit.entry.signature_hash)).toContain(
        e4.signature_hash,
      );
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  test('createErrorFtsSearch uses readonly DB and handles FTS operator punctuation safely', () => {
    const workspaceRoot = createTempDir();
    try {
      const dbPath = join(workspaceRoot, 'fts-readonly.db');
      const message = 'foo-bar NOT OR baz';
      const entry = makeEntry({
        signature_hash: normalizeSignature(
          'RangeError',
          message,
          'bun test',
        ).signatureHash,
        origin_file: 'src/core/parser-punct.ts',
        error_type: 'RangeError',
        normalized_message: message,
      });
      writeEntry(workspaceRoot, entry);
      expect(rebuildErrorFtsIndex(workspaceRoot, dbPath)).toBe(1);
      const search = createErrorFtsSearch(workspaceRoot, dbPath);
      const hits = search({
        errorType: 'RangeError',
        matchKey: 'RangeError: foo-bar (NOT OR *) "baz"',
        gateCmd: 'bun test',
        limit: 5,
      });
      expect(hits.map((hit) => hit.entry.signature_hash)).toContain(
        entry.signature_hash,
      );
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});

describe('symbol-registry', () => {
  const groups: ModuleGroupConfig[] = [
    {
      cluster: 'auth',
      modules: ['src/auth/authn.ts', 'src/auth/authz.ts'],
      layer: 'application-security',
      responsibility: 'identity and access',
      external_gates: ['crypto'],
      frozen_public_api: false,
    },
    {
      cluster: 'crypto',
      modules: ['src/crypto/hash.ts'],
      layer: 'crypto',
      responsibility: 'hashing',
      external_gates: [],
      frozen_public_api: false,
    },
    {
      cluster: 'api',
      modules: ['src/api/routes.ts'],
      layer: 'api',
      responsibility: 'routes',
      external_gates: [],
      frozen_public_api: false,
    },
  ];

  function createSymbolRepo(): string {
    const root = createTempDir('sorche-symbol-test-');
    mkdirSync(join(root, 'src/auth'), { recursive: true });
    mkdirSync(join(root, 'src/crypto'), { recursive: true });
    mkdirSync(join(root, 'src/api'), { recursive: true });
    mkdirSync(join(root, 'src/ui'), { recursive: true });
    writeFileSync(
      join(root, 'src/auth/authn.ts'),
      [
        '/** Verify a raw token. */',
        'export function verifyToken(raw: string): boolean { return !!raw; }',
        'function internalHelper() { return 1; }',
        'export class Session { id = "x"; }',
        'export interface Identity { id: string }',
        "export type Role = 'admin' | 'user';",
        '/** Check access for a resource. */',
        'export const canAccess = (identity: Identity, resource: string): boolean => true;',
        'const privateValue = 1;',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'src/auth/authz.ts'),
      [
        "import { verifyToken } from './authn';",
        "import { hash } from '../crypto/hash';",
        'export function canRead(token: string): boolean {',
        '  return verifyToken(token) && !!hash(token);',
        '}',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'src/crypto/hash.ts'),
      'export function hash(value: string): string { return value; }\n',
    );
    writeFileSync(
      join(root, 'src/api/routes.ts'),
      "import { verifyToken } from '../auth/authn';\nexport function route(token: string): boolean { return verifyToken(token); }\n",
    );
    writeFileSync(
      join(root, 'src/ui/Button.tsx'),
      '/** Button label component. */\nexport const Button = (props: { label: string }) => null;\n',
    );
    return root;
  }

  test('extracts exported TS/TSX symbols, signatures, and JSDoc summaries only', async () => {
    const root = createSymbolRepo();
    try {
      const symbols = await extractPublicSymbols(
        root,
        'src/auth/authn.ts',
        'auth',
      );
      const ids = symbols.map((symbol) => symbol.id);
      expect(ids).toContain('auth.verifyToken');
      expect(ids).toContain('auth.Session');
      expect(ids).toContain('auth.Identity');
      expect(ids).toContain('auth.Role');
      expect(ids).toContain('auth.canAccess');
      expect(ids).not.toContain('auth.internalHelper');
      expect(ids).not.toContain('auth.privateValue');
      const verify = symbols.find((symbol) => symbol.id === 'auth.verifyToken');
      expect(verify?.lang).toBe('ts');
      expect(verify?.summary).toBe('Verify a raw token.');
      expect(verify?.signature).toBe(
        'function verifyToken(raw: string): boolean',
      );
      const canAccess = symbols.find(
        (symbol) => symbol.id === 'auth.canAccess',
      );
      expect(canAccess?.summary).toBe('Check access for a resource.');
      expect(canAccess?.signature).toContain('=>');

      const tsx = await extractPublicSymbols(
        root,
        'src/ui/Button.tsx',
        'ui',
      );
      expect(tsx).toHaveLength(1);
      expect(tsx[0]?.id).toBe('ui.Button');
      expect(tsx[0]?.lang).toBe('tsx');
      expect(tsx[0]?.summary).toBe('Button label component.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('findCrossClusterImports detects crossings and flags external_gates', async () => {
    const root = createSymbolRepo();
    try {
      const crossings = await findCrossClusterImports(root, groups);
      expect(
        crossings.some(
          (crossing) =>
            crossing.from === 'src/auth/authz.ts' &&
            crossing.to === 'src/crypto/hash.ts' &&
            crossing.fromCluster === 'auth' &&
            crossing.toCluster === 'crypto' &&
            crossing.externalGate === true &&
            crossing.violation !== null,
        ),
      ).toBe(true);
      expect(
        crossings.some(
          (crossing) =>
            crossing.from === 'src/api/routes.ts' &&
            crossing.to === 'src/auth/authn.ts' &&
            crossing.fromCluster === 'api' &&
            crossing.toCluster === 'auth' &&
            crossing.externalGate === false,
        ),
      ).toBe(true);
      expect(
        crossings.some(
          (crossing) =>
            crossing.from === 'src/auth/authz.ts' &&
            crossing.to === 'src/auth/authn.ts',
        ),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('checkSizeStatus checks symbols, bytes, and lines limits', () => {
    const registry: ClusterRegistry = {
      cluster: 'auth',
      layer: 'l',
      responsibility: 'r',
      modules: ['src/auth/authn.ts'],
      external_gates: [],
      size_status: 'ok',
      symbols: [
        {
          id: 'auth.foo',
          module: 'src/auth/authn.ts',
          lang: 'ts',
          signature: 'function foo()',
          summary: '',
          consumers: [],
        },
      ],
      extension_queue: [],
    };
    const high = {
      max_registry_symbols: 10,
      max_registry_bytes: 100000,
      max_registry_lines: 1000,
      max_error_matches_injected: 2,
      max_fail_after_reuse: 2,
    };
    expect(checkSizeStatus(registry, high)).toBe('ok');
    expect(
      checkSizeStatus(registry, { ...high, max_registry_symbols: 0 }),
    ).toBe('split_recommended');
    expect(
      checkSizeStatus(registry, { ...high, max_registry_bytes: 10 }),
    ).toBe('split_recommended');
    expect(
      checkSizeStatus(registry, { ...high, max_registry_lines: 1 }),
    ).toBe('split_recommended');
  });

  test('refreshClusterRegistry computes consumers, preserves queue, and writes detached requests', async () => {
    const root = createSymbolRepo();
    const workspaceRoot = createTempDir('sorche-symbol-ws-');
    try {
      const registryDir = join(workspaceRoot, 'knowledge/registries');
      mkdirSync(registryDir, { recursive: true });
      const existingQueue = [
        {
          id: 'req-001',
          target_symbol: 'auth.verifyToken',
          requested_by: 'src/api/routes.ts',
          proposed_change: 'add optional scope',
          reason: 'scope check',
          breaking_risk: 'compatible' as const,
          status: 'pending_router' as const,
          created_at: '2027-01-02T00:00:00.000Z',
        },
      ];
      writeFileSync(
        join(registryDir, 'auth.registry.json'),
        `${JSON.stringify(
          {
            cluster: 'auth',
            layer: 'application-security',
            responsibility: 'identity and access',
            modules: ['src/auth/authn.ts', 'src/auth/authz.ts'],
            external_gates: ['crypto'],
            size_status: 'ok',
            symbols: [],
            extension_queue: existingQueue,
          },
          null,
          2,
        )}\n`,
      );
      const highLimits = {
        max_registry_symbols: 30,
        max_registry_bytes: 50000,
        max_registry_lines: 500,
        max_error_matches_injected: 2,
        max_fail_after_reuse: 2,
      };
      const registry = await refreshClusterRegistry(
        root,
        'auth',
        groups,
        highLimits,
        workspaceRoot,
      );
      expect(registry.size_status).toBe('ok');
      expect(registry.extension_queue).toEqual(existingQueue);
      const verify = registry.symbols.find(
        (symbol) => symbol.id === 'auth.verifyToken',
      );
      expect(verify?.consumers).toContain('src/auth/authz.ts');
      expect(verify?.consumers).toContain('src/api/routes.ts');
      const registryPath = join(registryDir, 'auth.registry.json');
      expect(
        JSON.parse(readFileSync(registryPath, 'utf8')).extension_queue,
      ).toEqual(existingQueue);
      expect(existsSync(join(registryDir, 'auth.requests.json'))).toBe(false);

      const splitLimits = { ...highLimits, max_registry_symbols: 1 };
      const splitRegistry = await refreshClusterRegistry(
        root,
        'auth',
        groups,
        splitLimits,
        workspaceRoot,
      );
      expect(splitRegistry.size_status).toBe('split_recommended');
      expect(splitRegistry.extension_queue).toEqual([]);
      const requestsPath = join(registryDir, 'auth.requests.json');
      expect(existsSync(requestsPath)).toBe(true);
      const requests = JSON.parse(
        readFileSync(requestsPath, 'utf8'),
      ) as Array<{ id: string }>;
      expect(requests.map((item) => item.id)).toContain('req-001');
      const postSplitRegistry = JSON.parse(
        readFileSync(registryPath, 'utf8'),
      ) as ClusterRegistry;
      expect(postSplitRegistry.extension_queue).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  test('overflow lifecycle detaches, enqueues/approves in requests.json, and refresh preserves', async () => {
    const root = createSymbolRepo();
    const workspaceRoot = createTempDir('sorche-symbol-overflow-');
    try {
      const registryDir = join(workspaceRoot, 'knowledge/registries');
      mkdirSync(registryDir, { recursive: true });
      const registryPath = join(registryDir, 'auth.registry.json');
      const requestsPath = join(registryDir, 'auth.requests.json');
      const initialQueue = [
        {
          id: 'req-001',
          target_symbol: 'auth.verifyToken',
          requested_by: 'src/api/routes.ts',
          proposed_change: 'add optional scope',
          reason: 'scope check',
          breaking_risk: 'compatible' as const,
          status: 'pending_router' as const,
          created_at: '2027-01-02T00:00:00.000Z',
        },
      ];
      writeFileSync(
        registryPath,
        `${JSON.stringify(
          {
            cluster: 'auth',
            layer: 'application-security',
            responsibility: 'identity and access',
            modules: ['src/auth/authn.ts', 'src/auth/authz.ts'],
            external_gates: ['crypto'],
            size_status: 'ok',
            symbols: [],
            extension_queue: initialQueue,
          },
          null,
          2,
        )}\n`,
      );
      const highLimits = {
        max_registry_symbols: 30,
        max_registry_bytes: 50000,
        max_registry_lines: 500,
        max_error_matches_injected: 2,
        max_fail_after_reuse: 2,
      };
      const split = await refreshClusterRegistry(
        root,
        'auth',
        groups,
        { ...highLimits, max_registry_symbols: 1 },
        workspaceRoot,
      );
      expect(split.size_status).toBe('split_recommended');
      expect(split.extension_queue).toEqual([]);
      expect(
        (JSON.parse(readFileSync(registryPath, 'utf8')) as ClusterRegistry)
          .extension_queue,
      ).toEqual([]);
      expect(
        (JSON.parse(readFileSync(requestsPath, 'utf8')) as Array<{ id: string }>).map(
          (item) => item.id,
        ),
      ).toEqual(['req-001']);

      const request2 = {
        id: 'req-002',
        requestedBy: 'src/auth/authn.ts',
        targetSymbol: 'auth.canAccess',
        proposedChange: 'change signature',
        reason: 'needs human approval',
        breakingRisk: 'breaking' as const,
      };
      const policy = {
        intra_cluster_compatible: 'auto_branch' as const,
        cross_gate_or_breaking: 'human_queue' as const,
      };
      const decision = decideDispatch(request2, groups, policy);
      expect(decision.kind).toBe('human_queue');
      const queued = await enqueueExtension(
        workspaceRoot,
        request2,
        decision,
      );
      expect(queued.status).toBe('human_queue');
      const requestsAfterEnqueue = JSON.parse(
        readFileSync(requestsPath, 'utf8'),
      ) as Array<{ id: string; status: string }>;
      expect(requestsAfterEnqueue.map((item) => item.id)).toEqual([
        'req-001',
        'req-002',
      ]);
      expect(
        (JSON.parse(readFileSync(registryPath, 'utf8')) as ClusterRegistry)
          .extension_queue,
      ).toEqual([]);

      await approveExtension(workspaceRoot, 'req-002');
      const requestsAfterApprove = JSON.parse(
        readFileSync(requestsPath, 'utf8'),
      ) as Array<{ id: string; status: string }>;
      expect(
        requestsAfterApprove.find((item) => item.id === 'req-002')?.status,
      ).toBe('pending_router');

      const refreshed = await refreshClusterRegistry(
        root,
        'auth',
        groups,
        highLimits,
        workspaceRoot,
      );
      expect(refreshed.size_status).toBe('ok');
      expect(refreshed.extension_queue).toEqual([]);
      expect(
        (JSON.parse(readFileSync(registryPath, 'utf8')) as ClusterRegistry)
          .extension_queue,
      ).toEqual([]);
      const finalRequests = JSON.parse(
        readFileSync(requestsPath, 'utf8'),
      ) as Array<{ id: string; status: string }>;
      expect(finalRequests.map((item) => item.id)).toEqual([
        'req-001',
        'req-002',
      ]);
      expect(
        finalRequests.find((item) => item.id === 'req-002')?.status,
      ).toBe('pending_router');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});

describe('queue-dispatcher', () => {
  const groups: ModuleGroupConfig[] = [
    {
      cluster: 'auth',
      modules: ['src/auth/authn.ts', 'src/auth/authz.ts'],
      layer: 'application-security',
      responsibility: 'auth',
      external_gates: ['crypto'],
      frozen_public_api: false,
    },
    {
      cluster: 'crypto',
      modules: ['src/crypto/hash.ts'],
      layer: 'crypto',
      responsibility: 'hashing',
      external_gates: [],
      frozen_public_api: false,
    },
    {
      cluster: 'vault',
      modules: ['src/vault/store.ts'],
      layer: 'secrets',
      responsibility: 'vault',
      external_gates: [],
      frozen_public_api: true,
    },
  ];
  const policy: ExtensionPolicy = {
    intra_cluster_compatible: 'auto_branch',
    cross_gate_or_breaking: 'human_queue',
  };

  test('decideDispatch routes same-cluster, cross-gate, breaking, frozen, policy, and unmapped', () => {
    const same = decideDispatch(
      {
        id: 'req-1',
        requestedBy: 'src/auth/authn.ts',
        targetSymbol: 'auth.canAccess',
        proposedChange: 'add optional scope',
        reason: 'scope check',
        breakingRisk: 'compatible',
      },
      groups,
      policy,
    );
    expect(same).toEqual({ kind: 'same_cluster_auto', cluster: 'auth' });

    const cross = decideDispatch(
      {
        id: 'req-2',
        requestedBy: 'src/auth/authn.ts',
        targetSymbol: 'crypto.hash',
        proposedChange: 'add algorithm option',
        reason: 'auth needs hash',
        breakingRisk: 'compatible',
      },
      groups,
      policy,
    );
    expect(cross.kind).toBe('human_queue');
    if (cross.kind === 'human_queue') {
      expect(cross.targetCluster).toBe('crypto');
      expect(cross.reason.toLowerCase()).toContain('cross-cluster');
    }

    const breaking = decideDispatch(
      {
        id: 'req-3',
        requestedBy: 'src/auth/authn.ts',
        targetSymbol: 'auth.canAccess',
        proposedChange: 'rename parameter',
        reason: 'cleanup',
        breakingRisk: 'breaking',
      },
      groups,
      policy,
    );
    expect(breaking.kind).toBe('human_queue');
    if (breaking.kind === 'human_queue') {
      expect(breaking.reason.toLowerCase()).toContain('breaking');
    }

    const frozen = decideDispatch(
      {
        id: 'req-4',
        requestedBy: 'src/vault/store.ts',
        targetSymbol: 'vault.put',
        proposedChange: 'add option',
        reason: 'extend vault',
        breakingRisk: 'compatible',
      },
      groups,
      policy,
    );
    expect(frozen.kind).toBe('human_queue');
    if (frozen.kind === 'human_queue') {
      expect(frozen.targetCluster).toBe('vault');
      expect(frozen.reason.toLowerCase()).toContain('frozen_public_api');
    }

    const policyBlocked = decideDispatch(
      {
        id: 'req-5',
        requestedBy: 'src/auth/authn.ts',
        targetSymbol: 'auth.canAccess',
        proposedChange: 'add option',
        reason: 'policy check',
        breakingRisk: 'compatible',
      },
      groups,
      { ...policy, intra_cluster_compatible: 'human_queue' },
    );
    expect(policyBlocked.kind).toBe('human_queue');

    expect(() =>
      decideDispatch(
        {
          id: 'req-6',
          requestedBy: 'src/unknown/file.ts',
          targetSymbol: 'auth.canAccess',
          proposedChange: 'x',
          reason: 'x',
          breakingRisk: 'compatible',
        },
        groups,
        policy,
      ),
    ).toThrow(/Unmapped caller/);
    expect(() =>
      decideDispatch(
        {
          id: 'req-7',
          requestedBy: 'src/auth/authn.ts',
          targetSymbol: 'missing.symbol',
          proposedChange: 'x',
          reason: 'x',
          breakingRisk: 'compatible',
        },
        groups,
        policy,
      ),
    ).toThrow(/Unmapped target/);
    expect(() =>
      decideDispatch(
        {
          id: 'req-8',
          requestedBy: 'src/auth/authn.ts',
          targetSymbol: 'authcanAccess',
          proposedChange: 'x',
          reason: 'x',
          breakingRisk: 'compatible',
        },
        groups,
        policy,
      ),
    ).toThrow(/Unmapped targetSymbol/);
  });

  test('enqueueExtension persists atomically and approveExtension flips human_queue', async () => {
    const workspaceRoot = createTempDir('sorche-queue-test-');
    try {
      const registryDir = join(workspaceRoot, 'knowledge/registries');
      mkdirSync(registryDir, { recursive: true });
      for (const cluster of ['auth', 'crypto']) {
        writeFileSync(
          join(registryDir, `${cluster}.registry.json`),
          `${JSON.stringify(
            {
              cluster,
              layer: 'l',
              responsibility: 'r',
              modules: [],
              external_gates: [],
              size_status: 'ok',
              symbols: [],
              extension_queue: [],
            },
            null,
            2,
          )}\n`,
        );
      }
      const sameDecision = {
        kind: 'same_cluster_auto' as const,
        cluster: 'auth',
      };
      const sameRequest = {
        id: 'req-101',
        requestedBy: 'src/auth/authn.ts',
        targetSymbol: 'auth.canAccess',
        proposedChange: 'add option',
        reason: 'needed by authz',
        breakingRisk: 'compatible' as const,
      };
      const pending = await enqueueExtension(
        workspaceRoot,
        sameRequest,
        sameDecision,
      );
      expect(pending.status).toBe('pending_router');
      expect(pending.reason).toBe('needed by authz');
      expect(pending.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const authRegistryPath = join(registryDir, 'auth.registry.json');
      await enqueueExtension(
        workspaceRoot,
        {
          ...sameRequest,
          proposedChange: 'updated option',
          reason: 'updated reason',
        },
        sameDecision,
      );
      const updatedAuthRegistry = JSON.parse(
        readFileSync(authRegistryPath, 'utf8'),
      ) as ClusterRegistry;
      expect(updatedAuthRegistry.extension_queue).toHaveLength(1);
      expect(updatedAuthRegistry.extension_queue[0]?.id).toBe('req-101');
      expect(updatedAuthRegistry.extension_queue[0]?.proposed_change).toBe(
        'updated option',
      );
      expect(updatedAuthRegistry.extension_queue[0]?.reason).toBe(
        'updated reason',
      );

      const crossRequest = {
        id: 'req-102',
        requestedBy: 'src/auth/authn.ts',
        targetSymbol: 'crypto.hash',
        proposedChange: 'add algorithm',
        reason: 'auth needs hash options',
        breakingRisk: 'compatible' as const,
      };
      const crossDecision = decideDispatch(
        crossRequest,
        groups,
        policy,
      );
      const queued = await enqueueExtension(
        workspaceRoot,
        crossRequest,
        crossDecision,
      );
      expect(queued.status).toBe('human_queue');
      const cryptoRegistryPath = join(
        registryDir,
        'crypto.registry.json',
      );
      const cryptoRegistry = JSON.parse(
        readFileSync(cryptoRegistryPath, 'utf8'),
      ) as ClusterRegistry;
      expect(cryptoRegistry.extension_queue[0]?.id).toBe('req-102');
      expect(cryptoRegistry.extension_queue[0]?.status).toBe('human_queue');

      await approveExtension(workspaceRoot, 'req-102');
      const approvedRegistry = JSON.parse(
        readFileSync(cryptoRegistryPath, 'utf8'),
      ) as ClusterRegistry;
      expect(approvedRegistry.extension_queue[0]?.status).toBe(
        'pending_router',
      );
      await expect(
        approveExtension(workspaceRoot, 'missing-id'),
      ).rejects.toThrow(/not found/i);

      await expect(
        enqueueExtension(
          workspaceRoot,
          {
            ...sameRequest,
            id: 'req-103',
            targetSymbol: 'missing.symbol',
          },
          { kind: 'human_queue', targetCluster: 'missing', reason: 'x' },
        ),
      ).rejects.toThrow(/Registry not found/);
      expect(
        existsSync(join(registryDir, 'missing.registry.json')),
      ).toBe(false);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  test('concurrent enqueueExtension preserves all items without clobbering', async () => {
    const workspaceRoot = createTempDir('sorche-queue-concurrent-');
    try {
      const registryDir = join(workspaceRoot, 'knowledge/registries');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        join(registryDir, 'auth.registry.json'),
        `${JSON.stringify(
          {
            cluster: 'auth',
            layer: 'l',
            responsibility: 'r',
            modules: [],
            external_gates: [],
            size_status: 'ok',
            symbols: [],
            extension_queue: [],
          },
          null,
          2,
        )}\n`,
      );
      const sameDecision = {
        kind: 'same_cluster_auto' as const,
        cluster: 'auth',
      };
      const requests = Array.from({ length: 8 }, (_, index) => ({
        id: `req-concurrent-${index}`,
        requestedBy: 'src/auth/authn.ts',
        targetSymbol: 'auth.canAccess',
        proposedChange: `change ${index}`,
        reason: `reason ${index}`,
        breakingRisk: 'compatible' as const,
      }));
      await Promise.all(
        requests.map((request) =>
          enqueueExtension(workspaceRoot, request, sameDecision),
        ),
      );
      const registry = JSON.parse(
        readFileSync(join(registryDir, 'auth.registry.json'), 'utf8'),
      ) as ClusterRegistry;
      expect(registry.extension_queue).toHaveLength(requests.length);
      expect(
        registry.extension_queue.map((item) => item.id).sort(),
      ).toEqual(requests.map((item) => item.id).sort());
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
