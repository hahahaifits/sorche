import { describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { DocsConfig } from '../apps/server/src/bootstrap/doc-ref-validator';
import {
  extractDocRefs,
  lookupIndexRefs,
  validateDocRefs,
} from '../apps/server/src/bootstrap/doc-ref-validator';

const baseConfig: DocsConfig = {
  index_path: 'docs/INDEX.md',
  modules_dir: 'docs/modules',
  validate_ref_links_in_gate: true,
  max_doc_hops: 2,
  human_only_tag: '[human-only]',
};

function withTempDocs(
  files: Record<string, string>,
  run: (root: string) => Promise<void> | void,
): Promise<void> | void {
  const root = mkdtempSync(join('/tmp', 'sorche-docref-test-'));
  const execute = async (): Promise<void> => {
    for (const [relativePath, content] of Object.entries(files)) {
      const absolute = join(root, relativePath);
      mkdirSync(join(absolute, '..'), { recursive: true });
      writeFileSync(absolute, content);
    }
    await run(root);
  };
  return execute().finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

describe('doc-ref-validator', () => {
  test('extractDocRefs extracts links, anchors, sections, line refs and skips fences/external', () => {
    const markdown = [
      '# Index',
      '[Guide](guide.md#Install)',
      '[Section](guide.md#§2)',
      '`docs/modules/a.md#§3`',
      '`src/app.ts:12`',
      '[External](https://example.com/x.md)',
      '[Mail](mailto:a@example.com)',
      '```md',
      '[Fake](missing.md)',
      '```',
      '- [Secret](secret.md) [human-only]',
    ].join('\n');
    const refs = extractDocRefs(markdown, 'docs/INDEX.md', '[human-only]');
    expect(refs.some((ref) => ref.targetPath === 'missing.md')).toBe(false);
    expect(refs.some((ref) => ref.raw.includes('https://'))).toBe(false);
    expect(refs.some((ref) => ref.raw.includes('mailto:'))).toBe(false);

    const anchorRef = refs.find(
      (ref) => ref.targetPath === 'guide.md' && ref.anchor === 'Install',
    );
    expect(anchorRef).toBeDefined();
    expect(anchorRef?.line).toBe(2);
    expect(anchorRef?.humanOnly).toBe(false);

    const sectionRef = refs.find(
      (ref) => ref.targetPath === 'guide.md' && ref.section === 2,
    );
    expect(sectionRef).toBeDefined();

    const structuredRef = refs.find(
      (ref) => ref.targetPath === 'docs/modules/a.md' && ref.section === 3,
    );
    expect(structuredRef).toBeDefined();

    const lineRef = refs.find((ref) => ref.targetPath === 'src/app.ts');
    expect(lineRef).toBeDefined();

    const secretRef = refs.find((ref) => ref.targetPath === 'secret.md');
    expect(secretRef?.humanOnly).toBe(true);
  });

  test('validateDocRefs detects missing targets, anchors, and sections', async () => {
    await withTempDocs(
      {
        'docs/INDEX.md': [
          '# Index',
          '- [Good](guide.md#install)',
          '- [Section](guide.md#§2)',
          '- [Missing](missing.md)',
          '- [Broken anchor](guide.md#nope)',
          '- [Broken section](guide.md#§9)',
          '- [External](https://example.com/x.md)',
        ].join('\n'),
        'docs/guide.md': ['# Guide', '', '## Install', '', '## 2. Usage'].join('\n'),
      },
      async (root) => {
        const result = await validateDocRefs(root, baseConfig, ['docs/INDEX.md']);
        expect(result.ok).toBe(false);
        const codes = result.issues.map((issue) => issue.code);
        expect(codes).toContain('missing_target');
        expect(codes).toContain('missing_anchor');
        expect(codes).toContain('missing_section');
        expect(
          result.issues.some(
            (issue) =>
              issue.code === 'missing_anchor' &&
              issue.target === 'guide.md#nope',
          ),
        ).toBe(true);
        expect(result.issues.some((issue) => issue.target === 'guide.md#install')).toBe(false);
      },
    );
  });

  test('validateDocRefs enforces max_doc_hops and handles cycles', async () => {
    await withTempDocs(
      {
        'docs/a.md': '[B](b.md)\n',
        'docs/b.md': '[C](c.md)\n',
        'docs/c.md': '# C\n',
      },
      async (root) => {
        const limited = await validateDocRefs(
          root,
          { ...baseConfig, max_doc_hops: 1 },
          ['docs/a.md'],
        );
        expect(limited.ok).toBe(false);
        expect(
          limited.issues.some((issue) => issue.code === 'max_doc_hops_exceeded'),
        ).toBe(true);
      },
    );

    await withTempDocs(
      {
        'docs/a.md': '[B](b.md)\n',
        'docs/b.md': '[A](a.md)\n',
      },
      async (root) => {
        const cyclic = await validateDocRefs(
          root,
          { ...baseConfig, max_doc_hops: 5 },
          ['docs/a.md'],
        );
        expect(
          cyclic.issues.some((issue) => issue.code === 'max_doc_hops_exceeded'),
        ).toBe(false);
      },
    );
  });

  test('validateDocRefs rejects absolute paths and traversal escapes', async () => {
    await withTempDocs(
      {
        'docs/index.md': [
          '# Index',
          '[Escape](../../outside.md)',
          '[Absolute](/etc/passwd)',
        ].join('\n'),
      },
      async (root) => {
        const result = await validateDocRefs(root, baseConfig, ['docs/index.md']);
        expect(result.ok).toBe(false);
        const codes = result.issues.map((issue) => issue.code);
        expect(codes).toContain('path_traversal');
        expect(codes).toContain('absolute_path');
      },
    );
  });

  test('human-only targets are existence-checked without reading content', async () => {
    const secretContent = [
      '# Secret',
      'TOP-SECRET-CONTENT-DO-NOT-LEAK',
      '[Broken](does-not-exist.md)',
    ].join('\n');

    await withTempDocs(
      {
        'docs/INDEX.md': [
          '# Index',
          '- [Public](public.md)',
          '- [Secret](secret.md) [human-only]',
        ].join('\n'),
        'docs/public.md': '# Public\n',
        'docs/secret.md': secretContent,
      },
      async (root) => {
        const result = await validateDocRefs(root, baseConfig, ['docs/INDEX.md']);
        expect(result.ok).toBe(true);
        expect(result.checkedRefs).toBe(2);
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain('TOP-SECRET-CONTENT-DO-NOT-LEAK');
        expect(serialized).not.toContain('does-not-exist.md');
      },
    );

    await withTempDocs(
      {
        'docs/INDEX.md': '- [Missing](missing-secret.md) [human-only]\n',
      },
      async (root) => {
        const result = await validateDocRefs(root, baseConfig, ['docs/INDEX.md']);
        expect(result.ok).toBe(false);
        expect(
          result.issues.some(
            (issue) => issue.code === 'missing_human_only_target',
          ),
        ).toBe(true);
      },
    );
  });

  test('lookupIndexRefs excludes human-only entries and handles missing index', async () => {
    await withTempDocs(
      {
        'docs/INDEX.md': [
          '# Index',
          '- [Alpha](alpha.md)',
          '- [Secret](secret.md) [human-only]',
          '- [Beta module](modules/beta.md#§1)',
        ].join('\n'),
      },
      async (root) => {
        const alpha = await lookupIndexRefs(root, baseConfig, 'alpha');
        expect(alpha.map((ref) => ref.targetPath)).toEqual(['alpha.md']);
        expect(alpha.every((ref) => !ref.humanOnly)).toBe(true);

        const secret = await lookupIndexRefs(root, baseConfig, 'secret');
        expect(secret).toEqual([]);

        const beta = await lookupIndexRefs(root, baseConfig, 'beta');
        expect(beta.map((ref) => ref.targetPath)).toEqual(['modules/beta.md']);

        const missing = await lookupIndexRefs(
          root,
          { ...baseConfig, index_path: 'docs/MISSING.md' },
          'alpha',
        );
        expect(missing).toEqual([]);
      },
    );
  });

  test('symlink targets escaping project root are rejected, including human-only', async () => {
    const outsideDir = mkdtempSync(join('/tmp', 'sorche-outside-test-'));
    const outsideSecret = join(outsideDir, 'outside.secret.md');
    writeFileSync(outsideSecret, 'OUTSIDE_SECRET_CONTENT\n');
    try {
      await withTempDocs(
        {
          'docs/INDEX.md': [
            '# Index',
            '- [Normal](escape-normal.md)',
            '- [Human](escape-human.md) [human-only]',
          ].join('\n'),
        },
        async (root) => {
          symlinkSync(outsideSecret, join(root, 'docs/escape-normal.md'));
          symlinkSync(outsideSecret, join(root, 'docs/escape-human.md'));
          const result = await validateDocRefs(root, baseConfig, [
            'docs/INDEX.md',
          ]);
          expect(result.ok).toBe(false);
          expect(
            result.issues.filter((issue) => issue.code === 'path_traversal')
              .length,
          ).toBeGreaterThanOrEqual(2);
          expect(
            result.issues.some(
              (issue) => issue.code === 'missing_human_only_target',
            ),
          ).toBe(false);
          const serialized = JSON.stringify(result);
          expect(serialized).not.toContain('OUTSIDE_SECRET_CONTENT');
          expect(serialized).not.toContain('outside.secret.md');
        },
      );
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('4-backtick fence is not closed by an inner 3-backtick fence', async () => {
    const markdown = [
      '# Index',
      '````md',
      '```ts',
      '[Inside](missing-inside.md)',
      '```',
      '```',
      '[Still inside](missing-still.md)',
      '````',
      '[Outside](missing-outside.md)',
    ].join('\n');
    const refs = extractDocRefs(markdown, 'docs/INDEX.md', '[human-only]');
    expect(refs.map((ref) => ref.targetPath)).toEqual(['missing-outside.md']);

    await withTempDocs(
      {
        'docs/INDEX.md': '[Target](target.md#hidden)\n',
        'docs/target.md': [
          '# Target',
          '````md',
          '```',
          '## Hidden',
          '```',
          '````',
          '## Visible',
        ].join('\n'),
      },
      async (root) => {
        const result = await validateDocRefs(root, baseConfig, [
          'docs/INDEX.md',
        ]);
        expect(result.ok).toBe(false);
        expect(
          result.issues.some((issue) => issue.code === 'missing_anchor'),
        ).toBe(true);
      },
    );
  });

  test('lookupIndexRefs excludes untagged refs matching excludeFiles', async () => {
    await withTempDocs(
      {
        'docs/INDEX.md': [
          '# Index',
          '- [Roadmap](workspace/governance/ROADMAP.md)',
          '- [Env](.env.local)',
          '- [Runs](workspace/runs/a.md)',
          '- [Guide](guide.md)',
        ].join('\n'),
      },
      async (root) => {
        const filtered = await lookupIndexRefs(
          root,
          baseConfig,
          '',
          ['ROADMAP.md', 'workspace/runs/**', '.env*'],
        );
        expect(filtered.map((ref) => ref.targetPath)).toEqual(['guide.md']);
      },
    );
  });
});
