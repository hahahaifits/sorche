import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { SharedRateLimiter } from '../apps/server/src/adapters/rate-limiter';
import {
  bootSOrcheDesktopServer,
  bootSOrcheServer,
  loadHostEnvFile,
  loadProvidersFromEnv,
  parseCliArgs,
  type BootSOrcheServerResult,
} from '../apps/server/src/index';

const REPO_ROOT = resolve(import.meta.dir, '..');
const ROADMAP_SENTINEL = 'ROADMAP_SECRET_SENTINEL_4D_NEVER_LEAK';

interface TempProject {
  baseDir: string;
  projectRoot: string;
}

function copyIfPresent(sourceRoot: string, targetRoot: string, relPath: string): void {
  const source = join(sourceRoot, relPath);
  const target = join(targetRoot, relPath);
  mkdirSync(dirname(target), { recursive: true });
  if (existsSync(source)) {
    writeFileSync(target, readFileSync(source, 'utf8'), 'utf8');
  } else {
    writeFileSync(target, `# ${relPath}\n`, 'utf8');
  }
}

function createValidProjectFixture(options?: {
  includeGovernanceFiles?: boolean;
}): TempProject {
  const baseDir = mkdtempSync('/tmp/sorche-entrypoint-');
  const projectRoot = join(baseDir, 'project');
  mkdirSync(projectRoot, { recursive: true });

  const flowSource = join(REPO_ROOT, 'workspace', 'flows', 'flow.json');
  const flowTarget = join(projectRoot, 'workspace', 'flows', 'flow.json');
  mkdirSync(dirname(flowTarget), { recursive: true });
  writeFileSync(flowTarget, readFileSync(flowSource, 'utf8'), 'utf8');

  if (options?.includeGovernanceFiles !== false) {
    copyIfPresent(
      REPO_ROOT,
      projectRoot,
      'workspace/governance/AGENTS.md',
    );
    copyIfPresent(
      REPO_ROOT,
      projectRoot,
      'workspace/governance/nodes/executor.AGENTS.md',
    );
    copyIfPresent(
      REPO_ROOT,
      projectRoot,
      'workspace/governance/nodes/tester.AGENTS.md',
    );
    copyIfPresent(
      REPO_ROOT,
      projectRoot,
      'workspace/governance/docs/PROGRESS.md',
    );
    const roadmapTarget = join(
      projectRoot,
      'workspace',
      'governance',
      'ROADMAP.md',
    );
    mkdirSync(dirname(roadmapTarget), { recursive: true });
    writeFileSync(
      roadmapTarget,
      `# ROADMAP\n${ROADMAP_SENTINEL}\n`,
      'utf8',
    );
  }

  return { baseDir, projectRoot };
}

function cleanupTempProject(temp: TempProject | undefined): void {
  if (!temp) return;
  rmSync(temp.baseDir, { recursive: true, force: true });
}

function waitForWsHello(url: string, timeoutMs = 2000): Promise<{
  ws: WebSocket;
  hello: Record<string, unknown>;
  close: () => Promise<void>;
}> {
  return new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      rejectPromise(new Error('Timed out waiting for board:hello'));
    }, timeoutMs);
    ws.onerror = () => {
      clearTimeout(timer);
      rejectPromise(new Error('WebSocket connection failed'));
    };
    ws.onmessage = (event) => {
      const raw =
        typeof event.data === 'string'
          ? event.data
          : Buffer.from(event.data as ArrayBuffer).toString('utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.type === 'board:hello') {
        clearTimeout(timer);
        ws.onmessage = null;
        const close = (): Promise<void> =>
          new Promise((resolveClose) => {
            if (ws.readyState === WebSocket.CLOSED) {
              resolveClose();
              return;
            }
            const closeTimer = setTimeout(() => resolveClose(), 500);
            ws.addEventListener(
              'close',
              () => {
                clearTimeout(closeTimer);
                resolveClose();
              },
              { once: true },
            );
            try {
              ws.close();
            } catch {
              clearTimeout(closeTimer);
              resolveClose();
            }
          });
        resolvePromise({ ws, hello: parsed, close });
      }
    };
  });
}

describe('Stage 4D entrypoint', () => {
  test('loadProvidersFromEnv registers multiple sources with distinct rate limiters and redacts bad JSON', () => {
    const env = {
      OPENROUTER_API_KEY: 'sk-or-primary-secret',
      OPENROUTER_API_KEY_2: 'sk-or-secondary-secret',
      NVIDIA_API_KEY: 'nvapi-test-secret',
      LLAMACPP_BASE_URL: 'http://127.0.0.1:8080/v1',
      SORCHE_PROVIDERS_JSON: JSON.stringify({
        custom_ep: {
          baseUrl: 'https://custom.example/v1',
          apiKey: 'custom-secret',
        },
      }),
    };
    const loaded = loadProvidersFromEnv(env, { laneStartStaggerMs: 25 });
    expect(loaded.providerIds).toEqual(
      expect.arrayContaining([
        'openrouter',
        'openrouter_2',
        'nvidia',
        'local_llamacpp',
        'custom_ep',
      ]),
    );
    expect(loaded.adapters.openai_compat).toBeDefined();
    expect(loaded.adapters.opencode).toBeUndefined();
    expect(loaded.providers.openrouter?.baseUrl).toBe(
      'https://openrouter.ai/api/v1',
    );
    expect(loaded.providers.openrouter_2?.baseUrl).toBe(
      'https://openrouter.ai/api/v1',
    );
    expect(loaded.providers.nvidia?.baseUrl).toBe(
      'https://integrate.api.nvidia.com/v1',
    );
    expect(loaded.providers.local_llamacpp?.baseUrl).toBe(
      'http://127.0.0.1:8080/v1',
    );
    expect(loaded.providers.custom_ep?.baseUrl).toBe(
      'https://custom.example/v1',
    );

    const limiterInstances = loaded.providerIds.map(
      (id) => loaded.rateLimiters[id],
    );
    for (const limiter of limiterInstances) {
      expect(limiter).toBeInstanceOf(SharedRateLimiter);
    }
    expect(new Set(limiterInstances).size).toBe(loaded.providerIds.length);
    expect(loaded.rateLimiters.openrouter).not.toBe(
      loaded.rateLimiters.openrouter_2,
    );
    expect(loaded.providers.openrouter?.rateLimiter).toBe(
      loaded.rateLimiters.openrouter,
    );

    const withOpencode = loadProvidersFromEnv({
      ...env,
      OPENCODE_SERVER_URL: 'http://127.0.0.1:4999',
    });
    expect(withOpencode.adapters.opencode).toBeDefined();
    expect(withOpencode.opencodeBaseUrl).toBe('http://127.0.0.1:4999');
    expect(() =>
      loadProvidersFromEnv({ SORCHE_OPENCODE_URL: 'not-a-url' }),
    ).toThrow('Invalid OpenCode server URL');
    expect(() => parseCliArgs(['--unknown-flag'])).toThrow(
      'Unknown CLI argument: --unknown-flag',
    );

    const leakedSecret = 'sk-manual-secret-key-987654321';
    let malformedMessage = '';
    try {
      loadProvidersFromEnv({
        SORCHE_PROVIDERS_JSON: `{"custom":{"baseUrl":"not-a-url","apiKey":"${leakedSecret}"`,
      });
    } catch (error) {
      malformedMessage = error instanceof Error ? error.message : String(error);
    }
    expect(malformedMessage.length).toBeGreaterThan(0);
    expect(malformedMessage).not.toContain(leakedSecret);
    expect(malformedMessage).not.toContain('sk-');

    let invalidConfigMessage = '';
    try {
      loadProvidersFromEnv({
        SORCHE_PROVIDERS_JSON: JSON.stringify([
          {
            id: 'bad id',
            baseUrl: 'https://example.com/v1',
            apiKey: leakedSecret,
          },
        ]),
      });
    } catch (error) {
      invalidConfigMessage =
        error instanceof Error ? error.message : String(error);
    }
    expect(invalidConfigMessage.length).toBeGreaterThan(0);
    expect(invalidConfigMessage).not.toContain(leakedSecret);
    expect(invalidConfigMessage).not.toContain('sk-');
  });

  test('loadProvidersFromEnv registers opencode-go with Go base URL, session header, and isolated rate limiter', () => {
    const loaded = loadProvidersFromEnv({ OPENCODE_API_KEY: 'sk-test-go' });
    expect(loaded.providerIds).toEqual(['opencode-go']);
    const provider = loaded.providers['opencode-go'];
    expect(provider?.baseUrl).toBe(
      'https://opencode.ai/inference/go/openai/v1',
    );
    expect(provider?.apiKeyEnv).toBe('OPENCODE_API_KEY');
    expect(provider?.sessionHeader).toBe('x-opencode-session');
    expect(provider?.rateLimiter).toBeInstanceOf(SharedRateLimiter);
    expect(provider?.rateLimiter).toBe(loaded.rateLimiters['opencode-go']);
    expect(loaded.adapters.openai_compat).toBeDefined();

    const pref = loadProvidersFromEnv({
      OPENCODE_GO_API_KEY: 'sk-go-primary',
      OPENCODE_API_KEY: 'sk-go-fallback',
      OPENCODE_GO_API_KEY_2: 'sk-go-two',
    });
    expect(pref.providers['opencode-go']?.apiKeyEnv).toBe(
      'OPENCODE_GO_API_KEY',
    );
    expect(pref.providers['opencode-go']?.apiKey).toBe('sk-go-primary');
    expect(pref.providers['opencode-go_2']?.apiKeyEnv).toBe(
      'OPENCODE_GO_API_KEY_2',
    );
    expect(pref.providers['opencode-go_2']?.sessionHeader).toBe(
      'x-opencode-session',
    );
    expect(pref.rateLimiters['opencode-go']).not.toBe(
      pref.rateLimiters['opencode-go_2'],
    );

    const custom = loadProvidersFromEnv({
      SORCHE_PROVIDERS_JSON: JSON.stringify({
        custom_go: {
          baseUrl: 'https://custom.example/v1',
          apiKey: 'sk-custom',
          session_header: 'x-custom-session',
        },
      }),
    });
    expect(custom.providers.custom_go?.sessionHeader).toBe('x-custom-session');
  });

  test('loadHostEnvFile parses dotenv syntax, preserves baseEnv, and reads parent ../.env', () => {
    const baseDir = mkdtempSync(join('/tmp', 'sorche-envfile-'));
    try {
      const envPath = join(baseDir, 'explicit.env');
      writeFileSync(
        envPath,
        [
          '# comment line',
          '',
          "export KEY='val'",
          'KEY2="val2"',
          'PLAIN=plain value',
          'EXISTING=from-file',
          'EMPTY_FROM_BASE=from-file',
          'CRLF_KEY=crlf\r',
        ].join('\n'),
        'utf8',
      );
      const merged = loadHostEnvFile({
        envFile: envPath,
        baseEnv: {
          EXISTING: 'from-base',
          EMPTY_FROM_BASE: '',
          SECRET_BASE: 'sk-base-secret',
        },
      });
      expect(merged.KEY).toBe('val');
      expect(merged.KEY2).toBe('val2');
      expect(merged.PLAIN).toBe('plain value');
      expect(merged.EXISTING).toBe('from-base');
      expect(merged.EMPTY_FROM_BASE).toBe('from-file');
      expect(merged.CRLF_KEY).toBe('crlf');
      expect(merged.SECRET_BASE).toBe('sk-base-secret');

      const repoRoot = join(baseDir, 'Project_Sorche');
      mkdirSync(repoRoot, { recursive: true });
      writeFileSync(join(baseDir, '.env'), 'PARENT_KEY=from-parent\n', 'utf8');
      const parentPreserved = loadHostEnvFile({
        sorcheRepoRoot: repoRoot,
        baseEnv: { PARENT_KEY: 'already-set' },
      });
      expect(parentPreserved.PARENT_KEY).toBe('already-set');
      const parentFresh = loadHostEnvFile({
        sorcheRepoRoot: repoRoot,
        baseEnv: {},
      });
      expect(parentFresh.PARENT_KEY).toBe('from-parent');
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  test('loadHostEnvFile fails loud on missing --env-file without leaking secrets', () => {
    const missing = join('/tmp', `sorche-missing-env-${Date.now()}.env`);
    const secret = 'sk-super-secret-value';
    let message = '';
    try {
      loadHostEnvFile({
        envFile: missing,
        baseEnv: { OPENCODE_API_KEY: secret },
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('Env file not found');
    expect(message).not.toContain(secret);
  });

  test('parseCliArgs parses --env-file flag', () => {
    const args = parseCliArgs(['--env-file', '../.env']);
    expect(args.envFile).toBe('../.env');
    expect(() => parseCliArgs(['--env-file'])).toThrow(
      '--env-file requires a path',
    );
  });

  test('bootSOrcheServer boots on 127.0.0.1, serves API + WS, hides ROADMAP text and shuts down twice', async () => {
    const temp = createValidProjectFixture();
    let booted: BootSOrcheServerResult | undefined;
    let wsHandle: Awaited<ReturnType<typeof waitForWsHello>> | undefined;
    try {
      booted = await bootSOrcheServer({
        projectRoot: temp.projectRoot,
        port: 0,
        env: {},
      });
      expect(booted.url.startsWith('http://127.0.0.1:')).toBe(true);
      expect(booted.wsUrl.startsWith('ws://127.0.0.1:')).toBe(true);
      expect(booted.port).toBeGreaterThan(0);

      const healthResponse = await fetch(`${booted.url}/api/health`);
      expect(healthResponse.status).toBe(200);
      const health = (await healthResponse.json()) as Record<string, unknown>;
      expect(health.ok).toBe(true);
      expect(health.version).toBe('0.19.0');

      const preflightResponse = await fetch(
        `${booted.url}/api/governance/preflight`,
      );
      expect(preflightResponse.status).toBe(200);
      const preflight = (await preflightResponse.json()) as {
        ok: boolean;
      };
      expect(preflight.ok).toBe(true);
      const preflightRaw = JSON.stringify(preflight);
      expect(preflightRaw).not.toContain(ROADMAP_SENTINEL);
      expect(preflightRaw).not.toContain('ROADMAP_SECRET');

      wsHandle = await waitForWsHello(booted.wsUrl);
      expect(wsHandle.hello.type).toBe('board:hello');
      expect(typeof wsHandle.hello.latestSeq).toBe('number');
      await wsHandle.close();
      wsHandle = undefined;

      const runnerRun = await booted.runner.run();
      expect(runnerRun.ok).toBe(true);
      const preflightAgents = (
        booted.runner as unknown as {
          preflightAgents?: Record<string, string>;
        }
      ).preflightAgents;
      expect(preflightAgents?.executor).toBeTruthy();

      await booted.shutdown();
      await booted.shutdown();
      const closed = () => fetch(`${booted!.url}/api/health`);
      await expect(closed()).rejects.toThrow();
    } finally {
      if (wsHandle) await wsHandle.close();
      if (booted) await booted.shutdown();
      cleanupTempProject(temp);
    }
  });

  test('bootSOrcheServer fails loud on missing flow.json and on preflight failure without opening DB/port', async () => {
    const missing = createValidProjectFixture();
    try {
      rmSync(join(missing.projectRoot, 'workspace', 'flows', 'flow.json'));
      await expect(
        bootSOrcheServer({
          projectRoot: missing.projectRoot,
          skipPreflight: true,
          env: {},
        }),
      ).rejects.toThrow(/flow\.json not found/i);
      expect(existsSync(join(missing.projectRoot, 'sorche.db'))).toBe(false);
    } finally {
      cleanupTempProject(missing);
    }

    const failing = createValidProjectFixture({
      includeGovernanceFiles: false,
    });
    try {
      await expect(
        bootSOrcheServer({
          projectRoot: failing.projectRoot,
          env: {},
        }),
      ).rejects.toThrow(/Preflight failed/i);
      expect(existsSync(join(failing.projectRoot, 'sorche.db'))).toBe(false);
    } finally {
      cleanupTempProject(failing);
    }
  });

  test('idle boot, workspace open/close, local-only CORS, and --idle flag', async () => {
    const temp = createValidProjectFixture();
    const recentDir = mkdtempSync('/tmp/sorche-recent-');
    const recentProjectsPath = join(recentDir, 'recent.json');
    const parentSecret = 'sk-parent-env-secret-never-leak';
    writeFileSync(
      join(temp.baseDir, '.env'),
      `OPENCODE_API_KEY=${parentSecret}\n`,
      'utf8',
    );
    expect(parseCliArgs(['--idle']).idle).toBe(true);
    expect(parseCliArgs(['--idle']).projectRoot.length).toBeGreaterThan(0);

    let booted: BootSOrcheServerResult | undefined;
    try {
      booted = await bootSOrcheDesktopServer({
        port: 0,
        env: {},
        recentProjectsPath,
      });
      expect(booted.opened).toBe(false);
      expect(booted.projectRoot).toBeNull();
      expect(booted.url.startsWith('http://127.0.0.1:')).toBe(true);

      const idleWorkspaceResponse = await fetch(
        `${booted.url}/api/workspace`,
      );
      expect(idleWorkspaceResponse.status).toBe(200);
      const idleWorkspace = (await idleWorkspaceResponse.json()) as {
        opened: boolean;
        projectRoot: string | null;
        layoutMode: string | null;
        providerIds: string[];
        preflight: unknown;
        recentProjects: string[];
      };
      expect(idleWorkspace.opened).toBe(false);
      expect(idleWorkspace.projectRoot).toBeNull();
      expect(idleWorkspace.layoutMode).toBeNull();
      expect(idleWorkspace.providerIds).toEqual([]);
      expect(idleWorkspace.preflight).toBeNull();
      expect(idleWorkspace.recentProjects).toEqual([]);

      const preflightResponse = await fetch(`${booted.url}/api/health`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'tauri://localhost',
          'Access-Control-Request-Method': 'GET',
        },
      });
      expect(preflightResponse.status).toBe(204);
      expect(
        preflightResponse.headers.get('access-control-allow-origin'),
      ).toBe('tauri://localhost');

      const tauriGet = await fetch(`${booted.url}/api/health`, {
        headers: { Origin: 'tauri://localhost' },
      });
      expect(tauriGet.status).toBe(200);
      expect(tauriGet.headers.get('access-control-allow-origin')).toBe(
        'tauri://localhost',
      );

      const localhostPreflight = await fetch(`${booted.url}/api/health`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://localhost:1420',
          'Access-Control-Request-Method': 'POST',
        },
      });
      expect(localhostPreflight.status).toBe(204);
      expect(
        localhostPreflight.headers.get('access-control-allow-origin'),
      ).toBe('http://localhost:1420');

      const evilPreflight = await fetch(`${booted.url}/api/health`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.example',
          'Access-Control-Request-Method': 'GET',
        },
      });
      expect(evilPreflight.status).toBe(403);
      expect(
        evilPreflight.headers.get('access-control-allow-origin'),
      ).toBeNull();

      const evilGet = await fetch(`${booted.url}/api/health`, {
        headers: { Origin: 'https://evil.example' },
      });
      expect(evilGet.status).toBe(200);
      expect(evilGet.headers.get('access-control-allow-origin')).toBeNull();

      const openResponse = await fetch(`${booted.url}/api/workspace/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectRoot: temp.projectRoot }),
      });
      expect(openResponse.status).toBe(200);
      const openRaw = await openResponse.text();
      expect(openRaw).not.toContain(parentSecret);
      expect(openRaw).not.toContain(ROADMAP_SENTINEL);
      const opened = JSON.parse(openRaw) as {
        ok: boolean;
        opened: boolean;
        projectRoot: string | null;
        providerIds: string[];
        recentProjects: string[];
      };
      expect(opened.ok).toBe(true);
      expect(opened.opened).toBe(true);
      expect(opened.projectRoot).toBe(temp.projectRoot);
      expect(opened.providerIds).toContain('opencode-go');
      expect(opened.recentProjects).toContain(temp.projectRoot);
      expect(existsSync(recentProjectsPath)).toBe(true);
      expect(readFileSync(recentProjectsPath, 'utf8')).toContain(
        temp.projectRoot,
      );

      const workspaceAfterOpen = (await (
        await fetch(`${booted.url}/api/workspace`)
      ).json()) as {
        opened: boolean;
        projectRoot: string | null;
        recentProjects: string[];
      };
      expect(workspaceAfterOpen.opened).toBe(true);
      expect(workspaceAfterOpen.projectRoot).toBe(temp.projectRoot);
      expect(workspaceAfterOpen.recentProjects).toContain(temp.projectRoot);

      const boardResponse = await fetch(`${booted.url}/api/board/scopes`);
      expect(boardResponse.status).toBe(200);
      const board = (await boardResponse.json()) as {
        scopes: Array<{ scope_id: string }>;
        latestSeq: number;
      };
      expect(Array.isArray(board.scopes)).toBe(true);
      expect(typeof board.latestSeq).toBe('number');

      const [simultaneousOpenA, simultaneousOpenB] = await Promise.all([
        fetch(`${booted.url}/api/workspace/open`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectRoot: temp.projectRoot }),
        }),
        fetch(`${booted.url}/api/workspace/open`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectRoot: temp.projectRoot }),
        }),
      ]);
      expect(simultaneousOpenA.status).toBe(200);
      expect(simultaneousOpenB.status).toBe(200);
      const openedA = (await simultaneousOpenA.json()) as {
        ok: boolean;
        opened: boolean;
      };
      const openedB = (await simultaneousOpenB.json()) as {
        ok: boolean;
        opened: boolean;
      };
      expect(openedA.ok && openedB.ok).toBe(true);
      expect(openedA.opened && openedB.opened).toBe(true);
      const workspaceAfterConcurrent = (await (
        await fetch(`${booted.url}/api/workspace`)
      ).json()) as { opened: boolean; projectRoot: string | null };
      expect(workspaceAfterConcurrent.opened).toBe(true);
      expect(workspaceAfterConcurrent.projectRoot).toBe(temp.projectRoot);

      const missingDirResponse = await fetch(
        `${booted.url}/api/workspace/open`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            projectRoot: join(temp.baseDir, 'missing-project'),
          }),
        },
      );
      expect(missingDirResponse.status).toBe(400);
      const healthAfterBadOpen = await fetch(`${booted.url}/api/health`);
      expect(healthAfterBadOpen.status).toBe(200);

      const emptyDir = join(temp.baseDir, 'empty-project');
      mkdirSync(emptyDir, { recursive: true });
      const noFlowResponse = await fetch(
        `${booted.url}/api/workspace/open`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectRoot: emptyDir }),
        },
      );
      expect(noFlowResponse.status).toBe(400);
      expect((await fetch(`${booted.url}/api/health`)).status).toBe(200);

      const closeResponse = await fetch(
        `${booted.url}/api/workspace/close`,
        { method: 'POST' },
      );
      expect(closeResponse.status).toBe(200);
      const closed = (await closeResponse.json()) as {
        ok: boolean;
        opened: boolean;
      };
      expect(closed.ok).toBe(true);
      expect(closed.opened).toBe(false);
      const workspaceAfterClose = (await (
        await fetch(`${booted.url}/api/workspace`)
      ).json()) as { opened: boolean; projectRoot: string | null };
      expect(workspaceAfterClose.opened).toBe(false);
      expect(workspaceAfterClose.projectRoot).toBeNull();
    } finally {
      if (booted) await booted.shutdown();
      cleanupTempProject(temp);
      rmSync(recentDir, { recursive: true, force: true });
    }
  });
});
