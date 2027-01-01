import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('bun test runs', () => {
  expect(true).toBe(true);
});

test('workspace/flows/flow.json is valid JSON with version 1.7', () => {
  const raw = readFileSync(
    join(projectRoot, 'workspace/flows/flow.json'),
    'utf8',
  );
  const flow: unknown = JSON.parse(raw);
  expect(flow).toBeObject();
  const parsed = flow as {
    version?: unknown;
    bootstrap?: { layout_mode?: unknown };
    governance?: { roadmap?: { inject_into_ai_context?: unknown } };
  };
  expect(parsed.version).toBe('1.7');
  expect(parsed.bootstrap?.layout_mode).toBe('custom_layout');
  expect(parsed.governance?.roadmap?.inject_into_ai_context).toBe(false);
});
