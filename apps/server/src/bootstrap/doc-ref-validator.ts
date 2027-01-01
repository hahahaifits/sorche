/**
 * Doc Reference Validator (v1.7)
 *
 * Validates links/references in Markdown docs without spending AI tokens:
 *  - file existence for referenced paths;
 *  - `#anchor` heading targets;
 *  - `#§N` section refs inside a target doc;
 *  - existence of `[human-only]` targets at 0 tokens WITHOUT reading or
 *    returning their content for AI injection;
 *  - anti-cycle traversal using a `visited` set bounded by `max_doc_hops`.
 *
 * `lookupIndexRefs` must exclude `[human-only]` entries so their content/links
 * never enter AI context.
 */

export interface DocsConfig {
  index_path: string;
  modules_dir: string;
  validate_ref_links_in_gate: boolean;
  max_doc_hops: number;
  human_only_tag: string;
}

export interface DocRef {
  /** Source doc that contains the reference (repo-root-relative). */
  sourceFile: string;
  /** 1-based line number in the source doc. */
  line: number;
  /** Raw reference text as written in Markdown. */
  raw: string;
  /** Referenced target path (repo-root-relative or relative to source). */
  targetPath: string;
  /** Optional `#anchor` on the target path. */
  anchor?: string;
  /** Optional `§N` section reference, e.g. `#§3`. */
  section?: number;
  /** True when the target doc/entry is tagged `[human-only]`. */
  humanOnly: boolean;
}

export interface DocRefIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  sourceFile: string;
  line?: number;
  target?: string;
}

export interface DocRefValidationResult {
  ok: boolean;
  checkedRefs: number;
  issues: DocRefIssue[];
}

/** Extract Markdown file/anchor/section refs from `markdown` for validation. */
export function extractDocRefs(
  _markdown: string,
  _sourceFile: string,
  _humanOnlyTag: string,
): DocRef[] {
  throw new Error('doc-ref-validator: not implemented');
}

/**
 * Validate extracted refs from `entryFiles`, enforcing existence, anchors,
 * `§N` sections, 0-token existence-only checks for `[human-only]` targets, and
 * `visited` + `max_doc_hops` anti-cycle limits.
 */
export function validateDocRefs(
  _projectRoot: string,
  _config: DocsConfig,
  _entryFiles: string[],
): Promise<DocRefValidationResult> {
  throw new Error('doc-ref-validator: not implemented');
}

/**
 * Resolve index/doc refs for a cluster or query. Must exclude `[human-only]`
 * entries so their content is never returned for AI injection.
 */
export function lookupIndexRefs(
  _projectRoot: string,
  _config: DocsConfig,
  _clusterOrQuery: string,
): Promise<DocRef[]> {
  throw new Error('doc-ref-validator: not implemented');
}
