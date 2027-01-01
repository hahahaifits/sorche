import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('bun test runs', () => {
  expect(true).toBe(true);
});

test('workspace/flows/flow.json is valid JSON with version 1.6', () => {
  const raw = readFileSync(
    join(projectRoot, 'workspace/flows/flow.json'),
    'utf8',
  );
  const flow: unknown = JSON.parse(raw);
  expect(flow).toBeObject();
  expect((flow as { version?: unknown }).version).toBe('1.6');
});
