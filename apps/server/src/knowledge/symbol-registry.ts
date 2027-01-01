/**
 * Module & Symbol Registry (v1.5 / v1.8)
 *
 * One `<cluster>.registry.json` per cohesive module cluster (single layer,
 * single responsibility). Cluster membership comes deterministically from
 * `flow.json` → `module_groups` (keyed by `cluster`). `web-tree-sitter` plus
 * the TypeScript/TSX WASM grammars extract exported symbols, JSDoc summaries,
 * consumer relationships, and cross-cluster imports with zero LLM tokens.
 *
 * Size guard: when a registry exceeds `knowledge_limits`, mark it
 * `split_recommended`. When non-empty, a detached `<cluster>.requests.json`
 * is written alongside the preserved registry queue.
 */

import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { join, posix, resolve } from 'node:path';
import {
  Language,
  Parser,
  type Node as SyntaxNode,
  type Tree,
} from 'web-tree-sitter';
import { resolveContainedPath } from '../shared/safe-path';
import { atomicWriteJson, withWorkspaceLock } from './io-lock';

export type SizeStatus = 'ok' | 'split_recommended';

export type BreakingRisk = 'compatible' | 'breaking';

export type ExtensionQueueStatus =
  | 'pending_router'
  | 'in_progress'
  | 'human_queue'
  | 'done'
  | 'rejected';

export interface SymbolEntry {
  /** `<cluster>.<symbolName>` */
  id: string;
  /** Repo-relative path, e.g. `apps/server/src/auth/authn.ts`. */
  module: string;
  lang: string;
  signature: string;
  summary: string;
  consumers: string[];
}

export interface ExtensionQueueItem {
  id: string;
  target_symbol: string;
  /** Module that asked for the change (repo-relative path). */
  requested_by: string;
  proposed_change: string;
  /** Why the extension is requested (rationale for router/human review). */
  reason: string;
  breaking_risk: BreakingRisk;
  status: ExtensionQueueStatus;
  /** Optional ISO timestamp of enqueue. */
  created_at?: string;
}

export interface ClusterRegistry {
  cluster: string;
  layer: string;
  responsibility: string;
  modules: string[];
  /** Cluster/module names that must never be merged into this cluster. */
  external_gates: string[];
  size_status: SizeStatus;
  symbols: SymbolEntry[];
  extension_queue: ExtensionQueueItem[];
}

export interface ModuleGroupConfig {
  /** Cluster key matching `<cluster>.registry.json` and flow.module_groups. */
  cluster: string;
  modules: string[];
  layer: string;
  responsibility: string;
  external_gates: string[];
  frozen_public_api: boolean;
}

export interface KnowledgeLimits {
  max_registry_symbols: number;
  max_registry_bytes: number;
  max_registry_lines: number;
  max_error_matches_injected: number;
  max_fail_after_reuse: number;
}

export interface CrossClusterImport {
  from: string;
  to: string;
  fromCluster: string;
  toCluster: string;
  externalGate: boolean;
  violation: string | null;
}

const require = createRequire(import.meta.url);
let parserInitPromise: Promise<void> | null = null;
const languageCache = new Map<string, Promise<Language>>();

function ensureParserInit(): Promise<void> {
  if (!parserInitPromise) {
    const coreWasm = require.resolve('web-tree-sitter/web-tree-sitter.wasm');
    parserInitPromise = Parser.init({
      locateFile: (file: string) =>
        file.endsWith('web-tree-sitter.wasm') ? coreWasm : file,
    });
  }
  return parserInitPromise;
}

function wasmPathForLanguage(lang: 'ts' | 'tsx'): string {
  return lang === 'tsx'
    ? require.resolve('tree-sitter-typescript/tree-sitter-tsx.wasm')
    : require.resolve('tree-sitter-typescript/tree-sitter-typescript.wasm');
}

function getLanguage(lang: 'ts' | 'tsx'): Promise<Language> {
  let existing = languageCache.get(lang);
  if (!existing) {
    existing = ensureParserInit().then(() =>
      Language.load(wasmPathForLanguage(lang)),
    );
    languageCache.set(lang, existing);
  }
  return existing;
}

function languageKindForPath(modulePath: string): 'ts' | 'tsx' | null {
  const lower = modulePath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (
    lower.endsWith('.ts') ||
    lower.endsWith('.mts') ||
    lower.endsWith('.cts')
  ) {
    return 'ts';
  }
  return null;
}

function normalizeRepoKey(modulePath: string): string {
  let normalized = modulePath.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:\//.test(normalized)
  ) {
    throw new Error(`Module path must be repo-relative: ${modulePath}`);
  }
  normalized = posix.normalize(normalized);
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Module path traversal rejected: ${modulePath}`);
  }
  return normalized;
}

function deriveClusterName(modulePath: string): string {
  const normalized = normalizeRepoKey(modulePath);
  const parts = normalized.split('/').filter(Boolean);
  const srcIndex = parts.lastIndexOf('src');
  const relevant = srcIndex >= 0 ? parts.slice(srcIndex + 1) : parts;
  if (relevant.length >= 2) {
    return relevant[0]!.replace(/[^A-Za-z0-9_$-]/g, '_');
  }
  const base = relevant[0] ?? 'module';
  return base.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_$-]/g, '_') || 'module';
}

function normalizeSignatureText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function nodeText(node: SyntaxNode | null | undefined): string {
  return node ? node.text : '';
}

function stripJSDocSummary(rawLines: string[]): string {
  const joined = rawLines
    .join(' ')
    .replace(/\/\*\*/g, '')
    .replace(/\*\//g, '')
    .replace(/(^|\s)\*\s?/g, ' ');
  const cleaned = joined.replace(/\s+/g, ' ').trim();
  const beforeTag = cleaned.split(/\s+@\w+/)[0] ?? cleaned;
  return beforeTag.trim();
}

function extractJsDocSummary(sourceLines: string[], startRow: number): string {
  let row = startRow - 1;
  if (row < 0) return '';
  const line = (sourceLines[row] ?? '').trim();
  if (line === '') return '';
  if (line.endsWith('*/')) {
    const collected: string[] = [];
    while (row >= 0) {
      const current = (sourceLines[row] ?? '').trim();
      collected.unshift(current);
      if (current.includes('/**')) break;
      if (current.startsWith('//')) break;
      row--;
    }
    if (collected.some((entry) => entry.includes('/**'))) {
      return stripJSDocSummary(collected);
    }
  }
  if (line.startsWith('//')) {
    const collected: string[] = [];
    while (row >= 0) {
      const current = (sourceLines[row] ?? '').trim();
      if (!current.startsWith('//')) break;
      collected.unshift(current.replace(/^\/\/\s?/, ''));
      row--;
    }
    return collected.join(' ').replace(/\s+/g, ' ').trim();
  }
  return '';
}

function symbolNameFromId(cluster: string, id: string): string {
  const prefix = `${cluster}.`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

interface SymbolContext {
  cluster: string;
  module: string;
  lang: string;
  sourceLines: string[];
  symbols: SymbolEntry[];
  seen: Set<string>;
}

function addSymbol(
  context: SymbolContext,
  exportedName: string,
  signature: string,
  summary: string,
): void {
  if (!exportedName) return;
  const id = `${context.cluster}.${exportedName}`;
  if (context.seen.has(id)) return;
  context.seen.add(id);
  context.symbols.push({
    id,
    module: context.module,
    lang: context.lang,
    signature: normalizeSignatureText(signature),
    summary: summary.replace(/\s+/g, ' ').trim(),
    consumers: [],
  });
}

function processDeclaration(
  node: SyntaxNode,
  exportedNameOverride: string | null,
  context: SymbolContext,
): void {
  if (node.type === 'function_declaration' || node.type === 'function_expression') {
    const nameNode = node.childForFieldName('name');
    const name = exportedNameOverride ?? nodeText(nameNode).trim();
    const typeParams = nodeText(node.childForFieldName('type_parameters'));
    const params = nodeText(node.childForFieldName('parameters')) || '()';
    const returnType = nodeText(node.childForFieldName('return_type'));
    addSymbol(
      context,
      name,
      `function ${name}${typeParams}${params}${returnType}`,
      extractJsDocSummary(context.sourceLines, node.startPosition.row),
    );
    return;
  }
  if (node.type === 'class_declaration') {
    const name =
      exportedNameOverride ??
      nodeText(node.childForFieldName('name')).trim();
    const typeParams = nodeText(node.childForFieldName('type_parameters'));
    const heritage = nodeText(node.childForFieldName('class_heritage'));
    addSymbol(
      context,
      name,
      `class ${name}${typeParams}${heritage ? ` ${heritage}` : ''}`,
      extractJsDocSummary(context.sourceLines, node.startPosition.row),
    );
    return;
  }
  if (node.type === 'interface_declaration') {
    const name =
      exportedNameOverride ??
      nodeText(node.childForFieldName('name')).trim();
    const typeParams = nodeText(node.childForFieldName('type_parameters'));
    addSymbol(
      context,
      name,
      `interface ${name}${typeParams}`,
      extractJsDocSummary(context.sourceLines, node.startPosition.row),
    );
    return;
  }
  if (node.type === 'type_alias_declaration') {
    const name =
      exportedNameOverride ??
      nodeText(node.childForFieldName('name')).trim();
    addSymbol(
      context,
      name,
      normalizeSignatureText(node.text),
      extractJsDocSummary(context.sourceLines, node.startPosition.row),
    );
    return;
  }
  if (
    node.type === 'lexical_declaration' ||
    node.type === 'variable_declaration'
  ) {
    const declarators = node.namedChildren.filter(
      (child) => child.type === 'variable_declarator',
    );
    for (const declarator of declarators) {
      const nameNode = declarator.childForFieldName('name');
      const name =
        exportedNameOverride ?? nodeText(nameNode).trim();
      if (!name) continue;
      const typeNode = declarator.childForFieldName('type');
      const valueNode = declarator.childForFieldName('value');
      let signature: string;
      if (valueNode?.type === 'arrow_function') {
        const params = nodeText(valueNode.childForFieldName('parameters')) || '()';
        const returnType = nodeText(valueNode.childForFieldName('return_type'));
        signature = `const ${name} = ${params}${returnType} =>`;
      } else if (typeNode) {
        signature = `const ${name}${normalizeSignatureText(typeNode.text)}`;
      } else {
        const valueText = normalizeSignatureText(nodeText(valueNode));
        signature = valueText
          ? `const ${name} = ${valueText}`
          : `const ${name}`;
      }
      addSymbol(
        context,
        name,
        signature,
        extractJsDocSummary(context.sourceLines, declarator.startPosition.row),
      );
    }
  }
}

async function parseSource(
  lang: 'ts' | 'tsx',
  source: string,
): Promise<{ parser: Parser; tree: Tree }> {
  const language = await getLanguage(lang);
  const parser = new Parser();
  parser.setLanguage(language);
  const tree = parser.parse(source);
  if (!tree) {
    parser.delete();
    throw new Error('Tree-sitter failed to parse source');
  }
  return { parser, tree };
}

function collectTopLevelDeclarations(root: SyntaxNode): Map<string, SyntaxNode> {
  const declarations = new Map<string, SyntaxNode>();
  for (const child of root.namedChildren) {
    if (
      child.type === 'function_declaration' ||
      child.type === 'class_declaration' ||
      child.type === 'interface_declaration' ||
      child.type === 'type_alias_declaration'
    ) {
      const name = nodeText(child.childForFieldName('name')).trim();
      if (name) declarations.set(name, child);
    } else if (child.type === 'lexical_declaration') {
      for (const declarator of child.namedChildren) {
        if (declarator.type !== 'variable_declarator') continue;
        const name = nodeText(declarator.childForFieldName('name')).trim();
        if (name) declarations.set(name, declarator);
      }
    }
  }
  return declarations;
}

/** Parse a TS/TSX module AST and extract only public/exported declarations. */
export async function extractPublicSymbols(
  projectRoot: string,
  modulePath: string,
  clusterName?: string,
): Promise<SymbolEntry[]> {
  const normalizedModule = normalizeRepoKey(modulePath);
  const lang = languageKindForPath(normalizedModule);
  if (!lang) return [];
  const absolutePath = resolveContainedPath(projectRoot, normalizedModule, {
    mustExist: true,
  });
  const source = readFileSync(absolutePath, 'utf8');
  const cluster = clusterName ?? deriveClusterName(normalizedModule);
  const context: SymbolContext = {
    cluster,
    module: normalizedModule,
    lang: lang === 'tsx' ? 'tsx' : 'ts',
    sourceLines: source.split(/\r?\n/),
    symbols: [],
    seen: new Set<string>(),
  };

  const { parser, tree } = await parseSource(lang, source);
  try {
    const root = tree.rootNode;
    const topLevelDeclarations = collectTopLevelDeclarations(root);
    for (const statement of root.namedChildren) {
      if (statement.type !== 'export_statement') continue;
      const declaration = statement.childForFieldName('declaration');
      if (declaration) {
        processDeclaration(declaration, null, context);
        continue;
      }
      // Handle `export { foo, bar as baz }` clauses by resolving local declarations.
      const exportClauses: SyntaxNode[] = [];
      const stack: SyntaxNode[] = [...statement.namedChildren];
      while (stack.length > 0) {
        const current = stack.shift()!;
        if (current.type === 'export_clause') {
          exportClauses.push(current);
          continue;
        }
        stack.push(...current.namedChildren);
      }
      for (const clause of exportClauses) {
        for (const specifier of clause.namedChildren) {
          if (specifier.type !== 'export_specifier') continue;
          const nameNode = specifier.childForFieldName('name');
          const aliasNode = specifier.childForFieldName('alias');
          const localName = nodeText(nameNode).trim();
          const exportedName = nodeText(aliasNode).trim() || localName;
          const declarationNode = topLevelDeclarations.get(localName);
          if (!declarationNode) continue;
          if (declarationNode.type === 'variable_declarator') {
            processVariableDeclarator(
              declarationNode,
              exportedName,
              context,
            );
          } else {
            processDeclaration(declarationNode, exportedName, context);
          }
        }
      }
    }
  } finally {
    tree.delete();
    parser.delete();
  }
  return context.symbols;
}

function processVariableDeclarator(
  declarator: SyntaxNode,
  exportedName: string,
  context: SymbolContext,
): void {
  const valueNode = declarator.childForFieldName('value');
  const typeNode = declarator.childForFieldName('type');
  let signature: string;
  if (valueNode?.type === 'arrow_function') {
    const params = nodeText(valueNode.childForFieldName('parameters')) || '()';
    const returnType = nodeText(valueNode.childForFieldName('return_type'));
    signature = `const ${exportedName} = ${params}${returnType} =>`;
  } else if (typeNode) {
    signature = `const ${exportedName}${normalizeSignatureText(typeNode.text)}`;
  } else {
    const valueText = normalizeSignatureText(nodeText(valueNode));
    signature = valueText
      ? `const ${exportedName} = ${valueText}`
      : `const ${exportedName}`;
  }
  addSymbol(
    context,
    exportedName,
    signature,
    extractJsDocSummary(context.sourceLines, declarator.startPosition.row),
  );
}

function unquoteString(text: string): string {
  const trimmed = text.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function sourceTextOfImportOrExport(node: SyntaxNode): string | null {
  const sourceNode =
    node.childForFieldName('source') ??
    node.namedChildren.find((child) => child.type === 'string');
  if (!sourceNode) return null;
  const text = unquoteString(sourceNode.text);
  return text || null;
}

function collectModuleSpecifiers(root: SyntaxNode): string[] {
  const specifiers: string[] = [];
  const stack: SyntaxNode[] = [...root.namedChildren];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'import_statement' || node.type === 'export_statement') {
      const specifier = sourceTextOfImportOrExport(node);
      if (specifier) specifiers.push(specifier);
    }
    stack.push(...node.namedChildren);
  }
  return specifiers;
}

function extractImportBindings(
  importNode: SyntaxNode,
): { names: Set<string>; namespace: boolean } {
  const names = new Set<string>();
  let namespace = false;
  const clause = importNode.namedChildren.find(
    (child) => child.type === 'import_clause',
  );
  if (!clause) return { names, namespace };
  const stack: SyntaxNode[] = [clause];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'import_specifier') {
      const nameNode =
        node.childForFieldName('name') ??
        node.namedChildren.find((child) => child.type === 'identifier');
      const name = nodeText(nameNode).trim();
      if (name) names.add(name);
      continue;
    }
    if (node.type === 'namespace_import') {
      namespace = true;
      continue;
    }
    stack.push(...node.namedChildren);
  }
  return { names, namespace };
}

function collectImportStatements(root: SyntaxNode): SyntaxNode[] {
  const imports: SyntaxNode[] = [];
  const stack: SyntaxNode[] = [...root.namedChildren];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'import_statement') imports.push(node);
    stack.push(...node.namedChildren);
  }
  return imports;
}

function importCandidates(basePath: string): string[] {
  const candidates = [basePath];
  if (posix.extname(basePath) === '') {
    candidates.push(
      `${basePath}.ts`,
      `${basePath}.tsx`,
      `${basePath}/index.ts`,
      `${basePath}/index.tsx`,
    );
  } else if (basePath.endsWith('.js')) {
    candidates.push(
      basePath.replace(/\.js$/, '.ts'),
      basePath.replace(/\.js$/, '.tsx'),
    );
  } else if (basePath.endsWith('.mjs')) {
    candidates.push(basePath.replace(/\.mjs$/, '.mts'));
  }
  return candidates;
}

function resolveRelativeImportTarget(
  projectRoot: string,
  fromModule: string,
  specifier: string,
): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = posix.normalize(
    posix.join(posix.dirname(fromModule), specifier),
  );
  if (base === '..' || base.startsWith('../') || base.startsWith('/')) {
    return null;
  }
  for (const candidate of importCandidates(base)) {
    if (candidate.startsWith('../') || candidate.startsWith('/')) continue;
    try {
      resolveContainedPath(projectRoot, candidate, { mustExist: true });
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function discoverTypeScriptModules(projectRoot: string): string[] {
  const rootAbs = resolve(projectRoot);
  if (!existsSync(rootAbs)) return [];
  const results: string[] = [];
  const skippedDirs = new Set([
    'node_modules',
    '.git',
    'dist',
    'build',
    '.vite',
    '.sorche',
    'workspace',
    'coverage',
  ]);
  const walk = (absoluteDir: string, relativeDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const relativePath = relativeDir
        ? `${relativeDir}/${entry.name}`
        : entry.name;
      const absolutePath = `${absoluteDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (skippedDirs.has(entry.name)) continue;
        walk(absolutePath, relativePath);
      } else if (
        entry.isFile() &&
        (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
        !entry.name.endsWith('.d.ts')
      ) {
        results.push(relativePath);
      }
    }
  };
  walk(rootAbs, '');
  return results.sort();
}

/**
 * Detect imports crossing cluster boundaries across mapped modules. Uses AST
 * import/export-from statements and relative import resolution inside the
 * project root.
 */
export async function findCrossClusterImports(
  projectRoot: string,
  groups: ModuleGroupConfig[],
): Promise<CrossClusterImport[]> {
  const moduleToGroup = new Map<string, ModuleGroupConfig>();
  const moduleWithoutExtension = new Map<string, ModuleGroupConfig>();
  for (const group of groups) {
    for (const modulePath of group.modules) {
      const normalized = normalizeRepoKey(modulePath);
      moduleToGroup.set(normalized, group);
      moduleWithoutExtension.set(
        normalized.replace(/\.(?:[cm]?[jt]sx?)$/i, ''),
        group,
      );
    }
  }
  const results: CrossClusterImport[] = [];
  const seenPairs = new Set<string>();
  const processed = new Set<string>();

  for (const group of groups) {
    for (const modulePath of group.modules) {
      const fromModule = normalizeRepoKey(modulePath);
      if (processed.has(fromModule)) continue;
      processed.add(fromModule);
      const lang = languageKindForPath(fromModule);
      if (!lang) continue;
      let source: string;
      try {
        const absolutePath = resolveContainedPath(
          projectRoot,
          fromModule,
          { mustExist: true },
        );
        source = readFileSync(absolutePath, 'utf8');
      } catch {
        continue;
      }
      const { parser, tree } = await parseSource(lang, source);
      try {
        const specifiers = collectModuleSpecifiers(tree.rootNode);
        for (const specifier of specifiers) {
          const target = resolveRelativeImportTarget(
            projectRoot,
            fromModule,
            specifier,
          );
          if (!target || target === fromModule) continue;
          const targetGroup =
            moduleToGroup.get(target) ??
            moduleWithoutExtension.get(
              target.replace(/\.(?:[cm]?[jt]sx?)$/i, ''),
            );
          if (!targetGroup || targetGroup.cluster === group.cluster) continue;
          const pairKey = `${fromModule}|${target}`;
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);
          const externalGate =
            group.external_gates.includes(targetGroup.cluster);
          results.push({
            from: fromModule,
            to: target,
            fromCluster: group.cluster,
            toCluster: targetGroup.cluster,
            externalGate,
            violation: externalGate
              ? `${group.cluster} must not import external_gate cluster ${targetGroup.cluster} (${fromModule} -> ${target})`
              : null,
          });
        }
      } finally {
        tree.delete();
        parser.delete();
      }
    }
  }
  return results;
}

/**
 * Evaluate registry size against limits and set `split_recommended` if needed.
 * When triggered, overflow target is `<cluster>.requests.json` first, then
 * sub-cluster split.
 */
export function checkSizeStatus(
  registry: ClusterRegistry,
  limits: KnowledgeLimits,
): SizeStatus {
  const json = JSON.stringify(registry, null, 2);
  const bytes = Buffer.byteLength(json, 'utf8');
  const lines = json.split('\n').length;
  if (
    registry.symbols.length > limits.max_registry_symbols ||
    bytes > limits.max_registry_bytes ||
    lines > limits.max_registry_lines
  ) {
    return 'split_recommended';
  }
  return 'ok';
}

async function computeConsumers(
  projectRoot: string,
  groups: ModuleGroupConfig[],
  cluster: string,
  symbols: SymbolEntry[],
): Promise<void> {
  const symbolNames = new Map<string, string>();
  for (const symbol of symbols) {
    symbolNames.set(symbol.id, symbolNameFromId(cluster, symbol.id));
  }
  const candidateModules = new Set<string>();
  for (const group of groups) {
    for (const modulePath of group.modules) {
      try {
        candidateModules.add(normalizeRepoKey(modulePath));
      } catch {
        // ignore invalid mapping
      }
    }
  }
  for (const discovered of discoverTypeScriptModules(projectRoot)) {
    candidateModules.add(discovered);
  }

  const importsByModule = new Map<
    string,
    Array<{ target: string; names: Set<string>; namespace: boolean }>
  >();
  for (const candidate of candidateModules) {
    const lang = languageKindForPath(candidate);
    if (!lang) continue;
    try {
      const absolutePath = resolveContainedPath(projectRoot, candidate, {
        mustExist: true,
      });
      const source = readFileSync(absolutePath, 'utf8');
      const { parser, tree } = await parseSource(lang, source);
      try {
        const imports: Array<{
          target: string;
          names: Set<string>;
          namespace: boolean;
        }> = [];
        for (const importNode of collectImportStatements(tree.rootNode)) {
          const specifier = sourceTextOfImportOrExport(importNode);
          if (!specifier) continue;
          const target = resolveRelativeImportTarget(
            projectRoot,
            candidate,
            specifier,
          );
          if (!target) continue;
          const bindings = extractImportBindings(importNode);
          imports.push({
            target,
            names: bindings.names,
            namespace: bindings.namespace,
          });
        }
        importsByModule.set(candidate, imports);
      } finally {
        tree.delete();
        parser.delete();
      }
    } catch {
      // skip unreadable/unparseable consumer candidates
    }
  }

  for (const symbol of symbols) {
    const symbolName = symbolNames.get(symbol.id) ?? symbol.id;
    const consumers = new Set<string>();
    for (const [candidate, imports] of importsByModule.entries()) {
      if (candidate === symbol.module) continue;
      for (const importEntry of imports) {
        if (importEntry.target !== symbol.module) continue;
        if (importEntry.namespace || importEntry.names.has(symbolName)) {
          consumers.add(candidate);
        }
      }
    }
    symbol.consumers = Array.from(consumers).sort();
  }
}

/**
 * Refresh the cluster registry from AST extraction, compute consumers, preserve
 * existing extension queue, set size status, and atomically write the registry.
 *
 * Queue overflow lifecycle: existing queue items are merged/deduplicated by id
 * from `<cluster>.requests.json` (when present) and the registry's
 * `extension_queue`. If the registry is `split_recommended` with a non-empty
 * queue, OR a detached `<cluster>.requests.json` already exists with a
 * non-empty queue, the queue is written to `<cluster>.requests.json` and
 * `extension_queue` is cleared in `<cluster>.registry.json`. `size_status` is
 * then recomputed against the post-detach registry so callers know whether the
 * smaller registry file still exceeds limits (symbols alone may keep it
 * `split_recommended`). All disk reads/writes are serialized per workspace.
 */
export async function refreshClusterRegistry(
  projectRoot: string,
  clusterName: string,
  groups: ModuleGroupConfig[],
  limits: KnowledgeLimits,
  workspaceRoot?: string,
): Promise<ClusterRegistry> {
  const group = groups.find((candidate) => candidate.cluster === clusterName);
  if (!group) {
    throw new Error(`Cluster group not found: ${clusterName}`);
  }
  const stateRoot = workspaceRoot ?? join(projectRoot, 'workspace');
  return withWorkspaceLock(stateRoot, async () => {
    mkdirSync(stateRoot, { recursive: true });
    const registryRelative = posix.join(
      'knowledge',
      'registries',
      `${clusterName}.registry.json`,
    );
    const requestsRelative = posix.join(
      'knowledge',
      'registries',
      `${clusterName}.requests.json`,
    );
    const registryAbsolute = resolveContainedPath(stateRoot, registryRelative);
    const requestsAbsolute = resolveContainedPath(stateRoot, requestsRelative);

    const readQueue = (absolutePath: string): ExtensionQueueItem[] => {
      if (!existsSync(absolutePath)) return [];
      try {
        const parsed = JSON.parse(readFileSync(absolutePath, 'utf8'));
        return Array.isArray(parsed)
          ? (parsed as ExtensionQueueItem[])
          : [];
      } catch {
        return [];
      }
    };
    const readRegistryQueue = (): ExtensionQueueItem[] => {
      if (!existsSync(registryAbsolute)) return [];
      try {
        const parsed = JSON.parse(
          readFileSync(registryAbsolute, 'utf8'),
        ) as Partial<ClusterRegistry>;
        return Array.isArray(parsed.extension_queue)
          ? parsed.extension_queue
          : [];
      } catch {
        return [];
      }
    };

    const requestsExists = existsSync(requestsAbsolute);
    const mergedQueue = new Map<string, ExtensionQueueItem>();
    const mergeQueueItems = (items: ExtensionQueueItem[]): void => {
      for (const item of items) {
        if (
          !item ||
          typeof item !== 'object' ||
          typeof item.id !== 'string' ||
          item.id === ''
        ) {
          continue;
        }
        if (!mergedQueue.has(item.id)) mergedQueue.set(item.id, item);
      }
    };
    if (requestsExists) mergeQueueItems(readQueue(requestsAbsolute));
    mergeQueueItems(readRegistryQueue());
    const existingQueue = Array.from(mergedQueue.values());

    const symbols: SymbolEntry[] = [];
    for (const modulePath of group.modules) {
      const extracted = await extractPublicSymbols(
        projectRoot,
        modulePath,
        clusterName,
      );
      symbols.push(...extracted);
    }
    await computeConsumers(projectRoot, groups, clusterName, symbols);

    const registry: ClusterRegistry = {
      cluster: group.cluster,
      layer: group.layer,
      responsibility: group.responsibility,
      modules: group.modules.map((modulePath) => normalizeRepoKey(modulePath)),
      external_gates: [...group.external_gates],
      size_status: 'ok',
      symbols,
      extension_queue: existingQueue,
    };
    registry.size_status = checkSizeStatus(registry, limits);

    const detachQueue =
      existingQueue.length > 0 &&
      (registry.size_status === 'split_recommended' || requestsExists);
    if (detachQueue) {
      atomicWriteJson(requestsAbsolute, existingQueue);
      registry.extension_queue = [];
      // Recompute after detaching so size_status reflects the actual
      // post-detach registry file (symbols alone may still exceed limits).
      registry.size_status = checkSizeStatus(registry, limits);
    }
    atomicWriteJson(registryAbsolute, registry);
    return registry;
  });
}
