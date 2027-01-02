import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  OpenAICompatWorkerAdapter,
  buildCacheSafeMessages,
  createOpenAICompatAdapter,
  parseRetryAfterMs,
  resolveProviderAndModel,
  type OpenAICompatAdapterOptions,
  type ProviderEndpointConfig,
} from '../apps/server/src/adapters/openai-compat-adapter';
import { SharedRateLimiter } from '../apps/server/src/adapters/rate-limiter';
import { assembleCacheSafePrompt } from '../apps/server/src/adapters/worker-adapter';
import type { SandboxConfig } from '../apps/server/src/sandbox/shell-sandbox';

const sandboxConfig: SandboxConfig = {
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

function makeFixture(): { base: string; worktreeRoot: string } {
  const base = mkdtempSync(join('/tmp', 'sorche-openai-test-'));
  const worktreeRoot = join(base, 'wt');
  mkdirSync(join(worktreeRoot, 'src'), { recursive: true });
  mkdirSync(join(worktreeRoot, 'tests'), { recursive: true });
  mkdirSync(join(worktreeRoot, 'docs'), { recursive: true });
  mkdirSync(join(worktreeRoot, 'workspace/runs/run-1'), { recursive: true });
  mkdirSync(join(worktreeRoot, 'workspace/governance'), { recursive: true });
  writeFileSync(
    join(worktreeRoot, 'src/feature.ts'),
    'export const value = 1;\n',
  );
  writeFileSync(
    join(worktreeRoot, 'tests/feature.test.ts'),
    'export const testValue = 1;\n',
  );
  writeFileSync(join(worktreeRoot, 'docs/PROGRESS.md'), '# PROGRESS: test\n');
  writeFileSync(join(worktreeRoot, 'ROADMAP.md'), 'SECRET ROADMAP CONTENT\n');
  writeFileSync(join(worktreeRoot, '.env'), 'API_SECRET=super-secret-env\n');
  writeFileSync(
    join(worktreeRoot, 'workspace/runs/run-1/events.jsonl'),
    '{"secret":"hidden-run-event"}\n',
  );
  writeFileSync(
    join(worktreeRoot, 'workspace/governance/ROADMAP.md'),
    'SECRET WORKSPACE ROADMAP\n',
  );
  return { base, worktreeRoot };
}

function withTempEnv(
  values: Record<string, string | undefined>,
): () => void {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(values)) {
    previous.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function finalCompletion(
  content: string,
  usage?: Record<string, unknown>,
): Response {
  return jsonResponse({
    id: 'chatcmpl-test',
    choices: [
      { message: { role: 'assistant', content }, finish_reason: 'stop' },
    ],
    ...(usage ? { usage } : {}),
  });
}

function makePrompt() {
  return assembleCacheSafePrompt({
    role: 'executor',
    agentsInstructions: '# AGENTS\nSLOT1_MARKER static rules',
    progressActiveSlice: '## Ringkasan\nSLOT2_MARKER active slice',
    resumePointer: 'SLOT3_MARKER resume pointer',
    handoff: 'SLOT3B_MARKER handoff',
  });
}

function makeClock() {
  let current = 0;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleep: async (ms: number): Promise<void> => {
      sleeps.push(ms);
      current += ms;
    },
    sleeps,
  };
}

describe('openai-compat-adapter', () => {
  test('resolves multi-provider/key routes and rejects missing env vars without leaking keys', async () => {
    const restoreEnv = withTempEnv({
      SORCHE_TEST_OR_KEY: 'or-key-1',
      SORCHE_TEST_OR_B_KEY: 'or-b-key-2',
      SORCHE_TEST_DS_KEY: 'ds-key-3',
      SORCHE_TEST_NV_KEY: 'nv-key-4',
      SORCHE_TEST_MISSING_KEY: undefined,
    });
    const { base, worktreeRoot } = makeFixture();
    try {
      const providers: Record<string, ProviderEndpointConfig> = {
        openrouter: {
          id: 'openrouter',
          baseUrl: 'https://openrouter.mock/v1',
          apiKeyEnv: 'SORCHE_TEST_OR_KEY',
          cacheControlMode: 'anthropic_breakpoints',
        },
        openrouter_b: {
          id: 'openrouter_b',
          baseUrl: 'https://openrouter-b.mock/v1',
          apiKeyEnv: 'SORCHE_TEST_OR_B_KEY',
        },
        deepseek: {
          id: 'deepseek',
          baseUrl: 'https://deepseek.mock/v1',
          apiKeyEnv: 'SORCHE_TEST_DS_KEY',
        },
        nvidia: {
          id: 'nvidia',
          baseUrl: 'https://nvidia.mock/v1',
          apiKeyEnv: 'SORCHE_TEST_NV_KEY',
          extraHeaders: { 'X-Provider-Tag': 'nvidia-nim' },
        },
        local_llamacpp: {
          id: 'local_llamacpp',
          baseUrl: 'http://127.0.0.1:8080/v1',
          cacheControlMode: 'none',
        },
        broken: {
          id: 'broken',
          baseUrl: 'https://broken.mock/v1',
          apiKeyEnv: 'SORCHE_TEST_MISSING_KEY',
        },
      };

      // Direct resolution keeps multi-segment model ids intact.
      const direct = resolveProviderAndModel(
        'deepseek/deepseek-chat',
        providers,
      );
      expect(direct.providerId).toBe('deepseek');
      expect(direct.modelId).toBe('deepseek-chat');
      expect(direct.apiKey).toBe('ds-key-3');

      const multiSegment = resolveProviderAndModel(
        'openrouter/deepseek/deepseek-v4.1-flash',
        providers,
      );
      expect(multiSegment.providerId).toBe('openrouter');
      expect(multiSegment.modelId).toBe('deepseek/deepseek-v4.1-flash');

      const calls: Array<{
        url: string;
        headers: Record<string, string>;
        body: Record<string, unknown>;
      }> = [];
      const fetcher = async (
        url: string,
        init: {
          method: string;
          headers: Record<string, string>;
          body: string;
          signal: AbortSignal;
        },
      ): Promise<Response> => {
        calls.push({
          url,
          headers: init.headers,
          body: JSON.parse(init.body) as Record<string, unknown>,
        });
        return finalCompletion('ok');
      };
      const adapter = createOpenAICompatAdapter({
        name: 'multi-provider',
        providers,
        sandboxConfig,
        fetcher,
        worktreeRoot,
        activeScope: 'src',
        role: 'executor',
      });
      try {
        const refs = [
          'openrouter/deepseek/v4.1-flash',
          'openrouter_b/deepseek/v4.1-flash',
          'nvidia/nemotron-3-ultra',
          'local_llamacpp/qwen2.5-coder',
        ];
        for (const ref of refs) {
          const result = await adapter.runTurn({
            runId: `run-${ref}`,
            model: ref,
            worktreePath: worktreeRoot,
            role: 'executor',
            cacheSafePrompt: makePrompt(),
          });
          expect(result.ok).toBe(true);
        }
        expect(calls.length).toBe(4);
        expect(calls[0]?.url).toBe('https://openrouter.mock/v1/chat/completions');
        expect(calls[0]?.headers.Authorization).toBe('Bearer or-key-1');
        expect(calls[0]?.body.model).toBe('deepseek/v4.1-flash');
        expect(calls[1]?.url).toBe(
          'https://openrouter-b.mock/v1/chat/completions',
        );
        expect(calls[1]?.headers.Authorization).toBe('Bearer or-b-key-2');
        expect(calls[1]?.body.model).toBe('deepseek/v4.1-flash');
        expect(calls[2]?.url).toBe('https://nvidia.mock/v1/chat/completions');
        expect(calls[2]?.headers.Authorization).toBe('Bearer nv-key-4');
        expect(calls[2]?.headers['X-Provider-Tag']).toBe('nvidia-nim');
        expect(calls[2]?.body.model).toBe('nemotron-3-ultra');
        expect(calls[3]?.url).toBe(
          'http://127.0.0.1:8080/v1/chat/completions',
        );
        expect(calls[3]?.headers.Authorization).toBeUndefined();
        expect(calls[3]?.body.model).toBe('qwen2.5-coder');

        // Unknown provider and missing env var fail cleanly, never echoing keys.
        expect(() =>
          resolveProviderAndModel('nonexistent/model', providers),
        ).toThrow(/Unknown provider/);
        let missingMessage = '';
        try {
          resolveProviderAndModel('broken/model-x', providers);
        } catch (error) {
          missingMessage = error instanceof Error ? error.message : String(error);
        }
        expect(missingMessage).toContain('SORCHE_TEST_MISSING_KEY');
        expect(missingMessage).not.toContain('or-key-1');
        expect(missingMessage).not.toContain('or-b-key-2');
        expect(missingMessage).not.toContain('nv-key-4');
        await expect(
          adapter.runTurn({
            runId: 'run-broken',
            model: 'broken/model-x',
            worktreePath: worktreeRoot,
            role: 'executor',
            cacheSafePrompt: makePrompt(),
          }),
        ).rejects.toThrow(/SORCHE_TEST_MISSING_KEY/);
      } finally {
        await adapter.close();
      }
    } finally {
      restoreEnv();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('sends stable per-session x-opencode-session across tool turns and distinct across sessions', async () => {
    const { base, worktreeRoot } = makeFixture();
    try {
      const prompts = {
        A: assembleCacheSafePrompt({
          role: 'executor',
          agentsInstructions: '# AGENTS\nSESSION_MARKER_A',
          progressActiveSlice: 'slice A',
          resumePointer: 'pointer A',
          handoff: 'handoff A',
        }),
        B: assembleCacheSafePrompt({
          role: 'executor',
          agentsInstructions: '# AGENTS\nSESSION_MARKER_B',
          progressActiveSlice: 'slice B',
          resumePointer: 'pointer B',
          handoff: 'handoff B',
        }),
      };
      const calls: Array<{ session: string; header: string | undefined }> = [];
      const turnCounts = new Map<string, number>();
      const fetcher = async (
        _url: string,
        init: { headers: Record<string, string>; body: string },
      ): Promise<Response> => {
        const body = JSON.parse(init.body) as {
          messages: Array<Record<string, unknown>>;
        };
        const serialized = JSON.stringify(body.messages);
        const session = serialized.includes('SESSION_MARKER_A')
          ? 'A'
          : serialized.includes('SESSION_MARKER_B')
            ? 'B'
            : 'unknown';
        calls.push({
          session,
          header: init.headers['x-opencode-session'],
        });
        const count = (turnCounts.get(session) ?? 0) + 1;
        turnCounts.set(session, count);
        if (count === 1) {
          return jsonResponse({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Reading scoped source.',
                  tool_calls: [
                    {
                      id: `call-${session}`,
                      type: 'function',
                      function: {
                        name: 'read_file',
                        arguments: JSON.stringify({ path: 'src/feature.ts' }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        return finalCompletion(`done-${session}`);
      };
      const adapter = createOpenAICompatAdapter({
        providers: {
          'opencode-go': {
            id: 'opencode-go',
            baseUrl: 'https://opencode.example/inference/go/openai/v1',
            apiKey: 'sk-test-go',
            sessionHeader: 'x-opencode-session',
          },
        },
        sandboxConfig,
        fetcher,
        worktreeRoot,
        activeScope: 'src',
        role: 'executor',
      });
      try {
        const [resA, resB] = await Promise.all([
          adapter.runTurn({
            runId: 'run-a',
            sessionId: 'lane-session-a',
            model: 'opencode-go/deepseek-v4.1-flash',
            worktreePath: worktreeRoot,
            role: 'executor',
            cacheSafePrompt: prompts.A,
          }),
          adapter.runTurn({
            runId: 'run-b',
            sessionId: 'lane-session-b',
            model: 'opencode-go/deepseek-v4.1-flash',
            worktreePath: worktreeRoot,
            role: 'executor',
            cacheSafePrompt: prompts.B,
          }),
        ]);
        expect(resA.ok).toBe(true);
        expect(resB.ok).toBe(true);
        const headersA = calls
          .filter((call) => call.session === 'A')
          .map((call) => call.header);
        const headersB = calls
          .filter((call) => call.session === 'B')
          .map((call) => call.header);
        expect(headersA.length).toBe(2);
        expect(headersB.length).toBe(2);
        expect(new Set(headersA)).toEqual(new Set(['lane-session-a']));
        expect(new Set(headersB)).toEqual(new Set(['lane-session-b']));
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('uses OpenCode Go list_cost telemetry when local pricing is absent', async () => {
    const { base, worktreeRoot } = makeFixture();
    try {
      const fetcher = async (): Promise<Response> =>
        finalCompletion('done', {
          prompt_tokens: 120,
          completion_tokens: 30,
          opencode: { list_cost: 0.012345 },
          cost: 0.5,
        });
      const adapter = createOpenAICompatAdapter({
        providers: {
          'opencode-go': {
            id: 'opencode-go',
            baseUrl: 'https://opencode.example/inference/go/openai/v1',
            apiKey: 'sk-test-go',
          },
        },
        sandboxConfig,
        fetcher,
        worktreeRoot,
        activeScope: 'src',
        role: 'executor',
      });
      try {
        const result = await adapter.runTurn({
          runId: 'run-go-cost',
          model: 'opencode-go/deepseek-v4.1-flash',
          worktreePath: worktreeRoot,
          role: 'executor',
          cacheSafePrompt: makePrompt(),
        });
        expect(result.ok).toBe(true);
        const usage = result.usage as Record<string, unknown>;
        expect(usage.estimated_cost_usd).toBeCloseTo(0.012345, 10);
        expect(usage.providerId).toBe('opencode-go');
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('Retry-After 429 backoff + retry is isolated per provider limiter', async () => {
    const { base, worktreeRoot } = makeFixture();
    try {
      const clockA = makeClock();
      const clockB = makeClock();
      const limiterA = new SharedRateLimiter({
        laneStartStaggerMs: 0,
        maxRequestsPerWindow: 100,
        windowMs: 60_000,
        baseBackoffMs: 1000,
        maxBackoffMs: 60_000,
        now: clockA.now,
        sleep: clockA.sleep,
      });
      const limiterB = new SharedRateLimiter({
        laneStartStaggerMs: 0,
        maxRequestsPerWindow: 100,
        windowMs: 60_000,
        baseBackoffMs: 1000,
        maxBackoffMs: 60_000,
        now: clockB.now,
        sleep: clockB.sleep,
      });
      const providers: Record<string, ProviderEndpointConfig> = {
        openrouter: {
          id: 'openrouter',
          baseUrl: 'https://rate-a.mock/v1',
          apiKey: 'sk-rate-a',
          rateLimiter: limiterA,
        },
        nvidia: {
          id: 'nvidia',
          baseUrl: 'https://rate-b.mock/v1',
          apiKey: 'sk-rate-b',
          rateLimiter: limiterB,
        },
      };
      let callsA = 0;
      let callsB = 0;
      const fetcher = async (url: string): Promise<Response> => {
        if (url.includes('rate-a')) {
          callsA += 1;
          if (callsA === 1) {
            return jsonResponse(
              { error: { message: 'rate limited' } },
              429,
              { 'retry-after': '2' },
            );
          }
          return finalCompletion('A done');
        }
        callsB += 1;
        return finalCompletion('B done');
      };
      const adapter = new OpenAICompatWorkerAdapter({
        name: 'rate-isolation',
        providers,
        sandboxConfig,
        fetcher,
        worktreeRoot,
        activeScope: 'src',
        role: 'executor',
      });
      try {
        const [resultA, resultB] = await Promise.all([
          adapter.runTurn({
            runId: 'run-a',
            model: 'openrouter/model-a',
            worktreePath: worktreeRoot,
            role: 'executor',
            cacheSafePrompt: makePrompt(),
          }),
          adapter.runTurn({
            runId: 'run-b',
            model: 'nvidia/model-b',
            worktreePath: worktreeRoot,
            role: 'executor',
            cacheSafePrompt: makePrompt(),
          }),
        ]);
        expect(resultA.ok).toBe(true);
        expect(resultA.output).toBe('A done');
        expect(resultB.ok).toBe(true);
        expect(resultB.output).toBe('B done');
        expect(callsA).toBe(2);
        expect(callsB).toBe(1);
        // Provider A waited exactly the 2s Retry-After via its own limiter.
        expect(clockA.sleeps).toEqual([2000]);
        expect(clockA.now()).toBe(2000);
        // Provider B proceeded immediately on its isolated limiter clock.
        expect(clockB.sleeps).toEqual([]);
        expect(clockB.now()).toBe(0);
        expect(parseRetryAfterMs('2')).toBe(2000);
        expect(parseRetryAfterMs('')).toBeUndefined();
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('cache-safe prompt order and anthropic_breakpoints payload stay byte-stable', async () => {
    const { base, worktreeRoot } = makeFixture();
    try {
      const prompt = makePrompt();
      const bodies: Array<Record<string, unknown>> = [];
      const fetcher = async (
        _url: string,
        init: { body: string },
      ): Promise<Response> => {
        bodies.push(JSON.parse(init.body) as Record<string, unknown>);
        return finalCompletion('done');
      };
      const adapter = new OpenAICompatWorkerAdapter({
        name: 'cache-prompt',
        providers: {
          openrouter: {
            id: 'openrouter',
            baseUrl: 'https://breakpoints.mock/v1',
            apiKey: 'sk-breakpoints',
            cacheControlMode: 'anthropic_breakpoints',
          },
        },
        sandboxConfig,
        fetcher,
        worktreeRoot,
        activeScope: 'src',
        role: 'executor',
      });
      try {
        for (const runId of ['run-slot-a', 'run-slot-b']) {
          const result = await adapter.runTurn({
            runId,
            model: 'openrouter/deepseek/v4.1-flash',
            worktreePath: worktreeRoot,
            role: 'executor',
            cacheSafePrompt: prompt,
          });
          expect(result.ok).toBe(true);
        }
        expect(bodies.length).toBe(2);
        const firstBody = bodies[0] as {
          messages: Array<{ role: string; content: unknown }>;
          tools: Array<{ function: { name: string; parameters: { additionalProperties?: boolean } } }>;
        };
        const secondBody = bodies[1] as typeof firstBody;
        expect(firstBody.messages[0]?.role).toBe('system');
        const systemBlocks = firstBody.messages[0]?.content as Array<{
          type: string;
          text: string;
          cache_control?: { type: string };
        }>;
        expect(Array.isArray(systemBlocks)).toBe(true);
        expect(systemBlocks.length).toBe(2);
        expect(systemBlocks[0]?.text).toBe(prompt.staticPrefix);
        expect(systemBlocks[0]?.cache_control).toEqual({ type: 'ephemeral' });
        expect(systemBlocks[1]?.text).toBe(prompt.semiStatic);
        expect(systemBlocks[1]?.cache_control).toEqual({ type: 'ephemeral' });
        expect(firstBody.messages[1]?.role).toBe('user');
        expect(firstBody.messages[1]?.content).toBe(prompt.dynamicTail);
        // Slot 1 -> Slot 2 -> Slot 3 order in the serialized payload.
        const serialized = JSON.stringify(firstBody.messages);
        const i1 = serialized.indexOf('SLOT1_MARKER');
        const i2 = serialized.indexOf('SLOT2_MARKER');
        const i3 = serialized.indexOf('SLOT3_MARKER');
        expect(i1).toBeGreaterThanOrEqual(0);
        expect(i1).toBeLessThan(i2);
        expect(i2).toBeLessThan(i3);
        // Slot 1/2 bytes are identical across turns.
        expect(secondBody.messages[0]).toEqual(firstBody.messages[0]);
        expect(prompt.staticPrefix).toContain('SLOT1_MARKER');
        expect(prompt.semiStatic).toContain('SLOT2_MARKER');
        // Tools are exposed with strict schemas.
        const toolNames = firstBody.tools.map((tool) => tool.function.name);
        expect(toolNames).toEqual(['read_file', 'write_file', 'run_shell']);
        expect(
          firstBody.tools.every(
            (tool) => tool.function.parameters.additionalProperties === false,
          ),
        ).toBe(true);
        // Implicit mode keeps order as plain strings; PROGRESS shift only
        // changes Slot 2/user bytes, never Slot 1.
        const shifted = assembleCacheSafePrompt({
          role: 'executor',
          agentsInstructions: '# AGENTS\nSLOT1_MARKER static rules',
          progressActiveSlice: '## Ringkasan\nSLOT2_MARKER shifted',
          resumePointer: 'SLOT3_MARKER resume pointer',
        });
        const implicit = buildCacheSafeMessages(prompt, 'implicit');
        expect(implicit[0]?.content).toBe(
          `${prompt.staticPrefix}\n\n${prompt.semiStatic}`,
        );
        expect(implicit[1]?.content).toBe(prompt.dynamicTail);
        const explicit = buildCacheSafeMessages(prompt, 'anthropic_breakpoints');
        const shiftedExplicit = buildCacheSafeMessages(
          shifted,
          'anthropic_breakpoints',
        );
        const explicitBlocks = explicit[0]?.content as Array<{ text: string }>;
        const shiftedBlocks = shiftedExplicit[0]?.content as Array<{
          text: string;
        }>;
        expect(shiftedBlocks[0]).toEqual(explicitBlocks[0]);
        expect(shiftedBlocks[1]?.text).not.toBe(explicitBlocks[1]?.text);
        expect(shiftedExplicit[1]?.content).not.toBe(explicit[1]?.content);
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('tool loop enforces read/write policy, runs bwrap without leaking keys, and emits normalized events', async () => {
    const restoreEnv = withTempEnv({
      SORCHE_TEST_HTTP_KEY: 'sk-http-secret-value',
      SORCHE_TEST_LEAK_KEY: 'sk-leak-secret-value',
    });
    const { base, worktreeRoot } = makeFixture();
    try {
      const prompt = makePrompt();
      const toolCalls = [
        {
          id: 'c1',
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ path: '.env' }),
          },
        },
        {
          id: 'c2',
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ path: 'ROADMAP.md' }),
          },
        },
        {
          id: 'c3',
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ path: 'src/feature.ts' }),
          },
        },
        {
          id: 'c4',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({
              path: 'src/feature.ts',
              content: 'export const value = 2;\n',
            }),
          },
        },
        {
          id: 'c5',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({
              path: 'tests/feature.test.ts',
              content: 'hacked tests\n',
            }),
          },
        },
        {
          id: 'c6',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({
              path: 'docs/PROGRESS.md',
              content: 'hacked progress\n',
            }),
          },
        },
        {
          id: 'c7',
          type: 'function',
          function: {
            name: 'run_shell',
            arguments: JSON.stringify({
              command: 'sh',
              args: [
                '-c',
                'printf "%s|%s|%s" "${SORCHE_TEST_HTTP_KEY:-unset}" "${SORCHE_TEST_LEAK_KEY:-unset}" "${OPENAI_API_KEY:-unset}"',
              ],
            }),
          },
        },
        {
          id: 'c8',
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({
              path: 'workspace/runs/run-1/events.jsonl',
            }),
          },
        },
      ];
      const bodies: Array<{
        messages: Array<Record<string, unknown>>;
        tools?: Array<{ function: { name: string } }>;
      }> = [];
      let callCount = 0;
      const fetcher = async (
        _url: string,
        init: { body: string },
      ): Promise<Response> => {
        bodies.push(
          JSON.parse(init.body) as {
            messages: Array<Record<string, unknown>>;
          },
        );
        callCount += 1;
        if (callCount === 1) {
          return jsonResponse({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Inspecting workspace.',
                  tool_calls: toolCalls,
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 10,
            },
          });
        }
        return jsonResponse({
          choices: [
            {
              message: { role: 'assistant', content: 'All done.' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 1000,
            prompt_tokens_details: { cached_tokens: 400 },
            completion_tokens: 200,
            completion_tokens_details: { reasoning_tokens: 50 },
          },
        });
      };
      const observedEvents: string[] = [];
      const options: OpenAICompatAdapterOptions = {
        name: 'tool-loop',
        providers: {
          local_llamacpp: {
            id: 'local_llamacpp',
            baseUrl: 'http://127.0.0.1:9999/v1',
            apiKeyEnv: 'SORCHE_TEST_HTTP_KEY',
          },
        },
        sandboxConfig,
        fetcher,
        worktreeRoot,
        activeScope: 'src',
        role: 'executor',
        pricing: {
          'qwen2.5-coder': {
            modelId: 'qwen2.5-coder',
            promptPerMillionUsd: 3,
            cachedReadPerMillionUsd: 0.3,
            completionPerMillionUsd: 15,
            reasoningPerMillionUsd: 6,
            fetchedAt: new Date().toISOString(),
          },
        },
        onEvent: (event) => {
          observedEvents.push(event.type);
        },
      };
      const adapter = new OpenAICompatWorkerAdapter(options);
      try {
        const result = await adapter.runTurn({
          runId: 'run-tools',
          model: 'local_llamacpp/qwen2.5-coder',
          worktreePath: worktreeRoot,
          role: 'executor',
          cacheSafePrompt: prompt,
        });
        expect(result.ok).toBe(true);
        expect(result.status).toBe('completed');
        expect(result.output).toBe('All done.');
        expect(callCount).toBe(2);
        expect(observedEvents).toContain('read');
        expect(observedEvents).toContain('edit');
        expect(observedEvents).toContain('shell');
        expect(observedEvents).toContain('usage');
        expect(observedEvents).toContain('thought');
        expect(observedEvents).toContain('status');

        const firstBody = bodies[0];
        expect(firstBody?.tools?.map((t) => t.function.name)).toEqual([
          'read_file',
          'write_file',
          'run_shell',
        ]);
        const secondBody = bodies[1];
        expect(secondBody).toBeDefined();
        const toolResults = new Map<string, Record<string, unknown>>();
        for (const message of secondBody!.messages) {
          if (message.role === 'tool') {
            toolResults.set(
              String(message.tool_call_id),
              JSON.parse(String(message.content)) as Record<string, unknown>,
            );
          }
        }
        expect(toolResults.get('c1')?.error).toBeDefined();
        expect(JSON.stringify(toolResults.get('c1'))).not.toContain(
          'super-secret-env',
        );
        expect(toolResults.get('c2')?.error).toBeDefined();
        expect(JSON.stringify(toolResults.get('c2'))).not.toContain(
          'SECRET ROADMAP CONTENT',
        );
        expect(toolResults.get('c3')?.error).toBeUndefined();
        expect(String(toolResults.get('c3')?.content)).toContain(
          'export const value = 1;',
        );
        expect(toolResults.get('c4')?.error).toBeUndefined();
        expect(toolResults.get('c5')?.error).toBeDefined();
        expect(toolResults.get('c6')?.error).toBeDefined();
        expect(toolResults.get('c7')?.exitCode).toBe(0);
        expect(toolResults.get('c7')?.stdout).toBe('unset|unset|unset');
        expect(toolResults.get('c8')?.error).toBeDefined();
        expect(JSON.stringify(toolResults.get('c8'))).not.toContain(
          'hidden-run-event',
        );

        // Disk state: only the activeScope write landed.
        expect(readFileSync(join(worktreeRoot, 'src/feature.ts'), 'utf8'))
          .toBe('export const value = 2;\n');
        expect(
          readFileSync(join(worktreeRoot, 'tests/feature.test.ts'), 'utf8'),
        ).toBe('export const testValue = 1;\n');
        expect(readFileSync(join(worktreeRoot, 'docs/PROGRESS.md'), 'utf8'))
          .toBe('# PROGRESS: test\n');

        // Normalized events.
        const events = result.events;
        expect(events.filter((e) => e.type === 'read').length).toBe(1);
        expect(events.filter((e) => e.type === 'edit').length).toBe(1);
        expect(events.filter((e) => e.type === 'shell').length).toBe(1);
        const usageEvents = events.filter((e) => e.type === 'usage');
        const finalUsage = usageEvents[usageEvents.length - 1]?.payload as Record<string, unknown>;
        expect(finalUsage.prompt_tokens).toBe(1000);
        expect(finalUsage.cached_tokens).toBe(400);
        expect(finalUsage.uncached_tokens).toBe(600);
        expect(finalUsage.completion_tokens).toBe(200);
        expect(finalUsage.reasoning_tokens).toBe(50);
        expect(finalUsage.cache_hit_ratio).toBeCloseTo(0.4, 10);
        expect(finalUsage.estimated_cost_usd).toBeCloseTo(0.00447, 10);
        expect(finalUsage.providerId).toBe('local_llamacpp');
        expect(finalUsage.staticPrefixHash).toBe(prompt.staticPrefixHash);

        // No API key or secret content leaks into events, bodies, or outputs.
        const transcript = JSON.stringify({
          events,
          bodies,
          result,
        });
        expect(transcript).not.toContain('sk-http-secret-value');
        expect(transcript).not.toContain('sk-leak-secret-value');
        expect(transcript).not.toContain('super-secret-env');
        expect(transcript).not.toContain('SECRET ROADMAP CONTENT');
      } finally {
        await adapter.close();
      }
    } finally {
      restoreEnv();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('interrupt(sessionId) aborts an in-flight fetch cleanly', async () => {
    const { base, worktreeRoot } = makeFixture();
    try {
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      let observedSignal: AbortSignal | undefined;
      const fetcher = async (
        _url: string,
        init: { signal: AbortSignal },
      ): Promise<Response> => {
        observedSignal = init.signal;
        startedResolve();
        return new Promise<Response>((_resolve, reject) => {
          const onAbort = (): void => {
            reject(new DOMException('Aborted', 'AbortError'));
          };
          if (init.signal.aborted) onAbort();
          else init.signal.addEventListener('abort', onAbort, { once: true });
        });
      };
      const adapter = new OpenAICompatWorkerAdapter({
        name: 'interrupt',
        providers: {
          local_llamacpp: {
            id: 'local_llamacpp',
            baseUrl: 'http://127.0.0.1:9998/v1',
          },
        },
        sandboxConfig,
        fetcher,
        worktreeRoot,
        activeScope: 'src',
        role: 'executor',
      });
      try {
        await adapter.startSession({ runId: 'sess-interrupt' });
        const pendingTurn = adapter.runTurn({
          runId: 'sess-interrupt',
          model: 'local_llamacpp/qwen2.5-coder',
          worktreePath: worktreeRoot,
          role: 'executor',
          cacheSafePrompt: makePrompt(),
        });
        await started;
        expect(observedSignal?.aborted).toBe(false);
        const abortStartedAt = Date.now();
        await adapter.interrupt('sess-interrupt');
        const result = await pendingTurn;
        expect(Date.now() - abortStartedAt).toBeLessThan(1000);
        expect(observedSignal?.aborted).toBe(true);
        expect(result.ok).toBe(false);
        expect(result.interrupted).toBe(true);
        expect(result.status).toBe('interrupted');
        expect(result.error).toBe('interrupted');
        const lastEvent = result.events[result.events.length - 1];
        expect(lastEvent?.type).toBe('status');
        expect((lastEvent?.payload as { status?: string })?.status).toBe(
          'interrupted',
        );
        expect(result.events.some((event) => event.type === 'usage')).toBe(
          false,
        );
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('blocks read_file through symlinks to ROADMAP.md and .env', async () => {
    const { base, worktreeRoot } = makeFixture();
    try {
      symlinkSync('../ROADMAP.md', join(worktreeRoot, 'src/link-roadmap'));
      symlinkSync('../.env', join(worktreeRoot, 'src/link-env'));
      const toolCalls = [
        {
          id: 'r1',
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ path: 'src/link-roadmap' }),
          },
        },
        {
          id: 'r2',
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ path: 'src/link-env' }),
          },
        },
        {
          id: 'r3',
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ path: 'src/feature.ts' }),
          },
        },
      ];
      const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
      let call = 0;
      const fetcher = async (
        _url: string,
        init: { body: string },
      ): Promise<Response> => {
        bodies.push(
          JSON.parse(init.body) as {
            messages: Array<Record<string, unknown>>;
          },
        );
        call += 1;
        if (call === 1) {
          return jsonResponse({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'checking links',
                  tool_calls: toolCalls,
                },
              },
            ],
          });
        }
        return finalCompletion('done');
      };
      const adapter = new OpenAICompatWorkerAdapter({
        providers: {
          local: { id: 'local', baseUrl: 'http://127.0.0.1:9997/v1' },
        },
        sandboxConfig,
        fetcher,
        worktreeRoot,
        activeScope: 'src',
        role: 'executor',
      });
      try {
        const result = await adapter.runTurn({
          runId: 'run-symlink-read',
          model: 'local/m',
          worktreePath: worktreeRoot,
          role: 'executor',
          cacheSafePrompt: makePrompt(),
        });
        expect(result.ok).toBe(true);
        const toolMessages = new Map<string, Record<string, unknown>>();
        for (const message of bodies[1]!.messages) {
          if (message.role === 'tool') {
            toolMessages.set(
              String(message.tool_call_id),
              JSON.parse(String(message.content)) as Record<string, unknown>,
            );
          }
        }
        expect(toolMessages.get('r1')?.error).toBeDefined();
        expect(JSON.stringify(toolMessages.get('r1'))).not.toContain(
          'SECRET ROADMAP CONTENT',
        );
        expect(toolMessages.get('r2')?.error).toBeDefined();
        expect(JSON.stringify(toolMessages.get('r2'))).not.toContain(
          'super-secret-env',
        );
        expect(toolMessages.get('r3')?.error).toBeUndefined();
        expect(String(toolMessages.get('r3')?.content)).toContain(
          'export const value = 1;',
        );
        expect(result.events.filter((event) => event.type === 'read').length)
          .toBe(1);
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('blocks write_file through a symlinked directory and [human-only] overwrite', async () => {
    const { base, worktreeRoot } = makeFixture();
    try {
      mkdirSync(join(worktreeRoot, 'other'), { recursive: true });
      symlinkSync('../other', join(worktreeRoot, 'src/link-dir'));
      writeFileSync(
        join(worktreeRoot, 'src/human.md'),
        '[human-only]\nsecret notes\n',
      );
      const toolCalls = [
        {
          id: 'w1',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({
              path: 'src/link-dir/escaped.ts',
              content: 'escaped\n',
            }),
          },
        },
        {
          id: 'w2',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({
              path: 'src/human.md',
              content: 'overwritten\n',
            }),
          },
        },
        {
          id: 'w3',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({
              path: 'src/feature.ts',
              content: 'export const value = 4;\n',
            }),
          },
        },
      ];
      const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
      let call = 0;
      const fetcher = async (
        _url: string,
        init: { body: string },
      ): Promise<Response> => {
        bodies.push(
          JSON.parse(init.body) as {
            messages: Array<Record<string, unknown>>;
          },
        );
        call += 1;
        if (call === 1) {
          return jsonResponse({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'writing',
                  tool_calls: toolCalls,
                },
              },
            ],
          });
        }
        return finalCompletion('done');
      };
      const adapter = new OpenAICompatWorkerAdapter({
        providers: {
          local: { id: 'local', baseUrl: 'http://127.0.0.1:9996/v1' },
        },
        sandboxConfig,
        fetcher,
        worktreeRoot,
        activeScope: 'src',
        role: 'executor',
      });
      try {
        const result = await adapter.runTurn({
          runId: 'run-symlink-write',
          model: 'local/m',
          worktreePath: worktreeRoot,
          role: 'executor',
          cacheSafePrompt: makePrompt(),
        });
        expect(result.ok).toBe(true);
        const toolMessages = new Map<string, Record<string, unknown>>();
        for (const message of bodies[1]!.messages) {
          if (message.role === 'tool') {
            toolMessages.set(
              String(message.tool_call_id),
              JSON.parse(String(message.content)) as Record<string, unknown>,
            );
          }
        }
        expect(toolMessages.get('w1')?.error).toBeDefined();
        expect(toolMessages.get('w2')?.error).toBeDefined();
        expect(toolMessages.get('w3')?.error).toBeUndefined();
        expect(existsSync(join(worktreeRoot, 'other/escaped.ts'))).toBe(false);
        expect(readFileSync(join(worktreeRoot, 'src/human.md'), 'utf8')).toBe(
          '[human-only]\nsecret notes\n',
        );
        expect(readFileSync(join(worktreeRoot, 'src/feature.ts'), 'utf8')).toBe(
          'export const value = 4;\n',
        );
        expect(result.events.filter((event) => event.type === 'edit').length)
          .toBe(1);
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('accumulates cumulative usage and cost across multiple tool turns', async () => {
    const { base, worktreeRoot } = makeFixture();
    try {
      const prompt = makePrompt();
      const toolCalls = [
        {
          id: 'u1',
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ path: 'src/feature.ts' }),
          },
        },
      ];
      let call = 0;
      const fetcher = async (): Promise<Response> => {
        call += 1;
        if (call === 1) {
          return jsonResponse({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Step one.',
                  tool_calls: toolCalls,
                },
              },
            ],
            usage: {
              prompt_tokens: 100,
              prompt_tokens_details: { cached_tokens: 20 },
              completion_tokens: 30,
              completion_tokens_details: { reasoning_tokens: 40 },
            },
          });
        }
        return jsonResponse({
          choices: [
            {
              message: { role: 'assistant', content: 'Final answer.' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 200,
            prompt_tokens_details: { cached_tokens: 100 },
            completion_tokens: 50,
            completion_tokens_details: { reasoning_tokens: 10 },
          },
        });
      };
      const adapter = new OpenAICompatWorkerAdapter({
        providers: {
          local: { id: 'local', baseUrl: 'http://127.0.0.1:9995/v1' },
        },
        sandboxConfig,
        fetcher,
        worktreeRoot,
        activeScope: 'src',
        role: 'executor',
        pricing: {
          m: {
            modelId: 'm',
            promptPerMillionUsd: 10,
            cachedReadPerMillionUsd: 1,
            completionPerMillionUsd: 20,
            reasoningPerMillionUsd: 5,
            fetchedAt: new Date().toISOString(),
          },
        },
      });
      try {
        const result = await adapter.runTurn({
          runId: 'run-usage',
          model: 'local/m',
          worktreePath: worktreeRoot,
          role: 'executor',
          cacheSafePrompt: prompt,
        });
        expect(result.ok).toBe(true);
        expect(result.output).toBe('Final answer.');
        expect(call).toBe(2);
        const usageEvents = result.events.filter(
          (event) => event.type === 'usage',
        );
        expect(usageEvents.length).toBe(2);
        expect(usageEvents[0]?.payload?.prompt_tokens).toBe(100);
        expect(usageEvents[0]?.payload?.reasoning_tokens).toBe(30);
        expect(usageEvents[1]?.payload?.prompt_tokens).toBe(200);
        expect(usageEvents[1]?.payload?.reasoning_tokens).toBe(10);
        const usage = result.usage as Record<string, unknown>;
        expect(usage.prompt_tokens).toBe(300);
        expect(usage.cached_tokens).toBe(120);
        expect(usage.uncached_tokens).toBe(180);
        expect(usage.completion_tokens).toBe(80);
        expect(usage.reasoning_tokens).toBe(40);
        expect(Number(usage.reasoning_tokens)).toBeLessThanOrEqual(
          Number(usage.completion_tokens),
        );
        expect(usage.cache_hit_ratio).toBeCloseTo(0.4, 10);
        expect(usage.estimated_cost_usd).toBeCloseTo(0.00292, 10);
        expect(usage.providerId).toBe('local');
        expect(usage.staticPrefixHash).toBe(prompt.staticPrefixHash);
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('rejects HTTP 200 with error string, empty choices, or malformed tool_calls', async () => {
    const { base, worktreeRoot } = makeFixture();
    try {
      const cases: Array<{ body: unknown; expected: RegExp }> = [
        { body: { error: 'upstream boom' }, expected: /upstream boom/ },
        { body: { choices: [] }, expected: /no choices/ },
        {
          body: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'x',
                  tool_calls: { not: 'array' },
                },
              },
            ],
          },
          expected: /malformed tool_calls/,
        },
      ];
      for (const testCase of cases) {
        const adapter = new OpenAICompatWorkerAdapter({
          providers: {
            local: { id: 'local', baseUrl: 'http://127.0.0.1:9994/v1' },
          },
          sandboxConfig,
          fetcher: async () => jsonResponse(testCase.body),
          worktreeRoot,
          activeScope: 'src',
          role: 'executor',
        });
        try {
          const result = await adapter.runTurn({
            runId: 'run-bad-http-200',
            model: 'local/m',
            worktreePath: worktreeRoot,
            role: 'executor',
            cacheSafePrompt: makePrompt(),
          });
          expect(result.ok).toBe(false);
          expect(result.status).toBe('error');
          expect(String(result.error)).toMatch(testCase.expected);
        } finally {
          await adapter.close();
        }
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('per-attempt requestTimeoutMs aborts a hung fetch cleanly', async () => {
    const { base, worktreeRoot } = makeFixture();
    try {
      let observedSignal: AbortSignal | undefined;
      let calls = 0;
      const fetcher = async (
        _url: string,
        init: { signal: AbortSignal },
      ): Promise<Response> => {
        calls += 1;
        observedSignal = init.signal;
        return new Promise<Response>((_resolve, reject) => {
          const onAbort = (): void => {
            reject(new DOMException('Aborted', 'AbortError'));
          };
          if (init.signal.aborted) onAbort();
          else init.signal.addEventListener('abort', onAbort, { once: true });
        });
      };
      const adapter = new OpenAICompatWorkerAdapter({
        providers: {
          local: { id: 'local', baseUrl: 'http://127.0.0.1:9993/v1' },
        },
        sandboxConfig,
        fetcher,
        worktreeRoot,
        activeScope: 'src',
        role: 'executor',
        requestTimeoutMs: 30,
      });
      try {
        const startedAt = Date.now();
        const result = await adapter.runTurn({
          runId: 'run-timeout',
          model: 'local/m',
          worktreePath: worktreeRoot,
          role: 'executor',
          cacheSafePrompt: makePrompt(),
        });
        const elapsed = Date.now() - startedAt;
        expect(calls).toBe(1);
        expect(elapsed).toBeLessThan(1000);
        expect(result.ok).toBe(false);
        expect(result.status).toBe('error');
        expect(String(result.error)).toContain('timed out');
        expect(observedSignal?.aborted).toBe(true);
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
