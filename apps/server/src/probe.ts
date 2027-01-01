/**
 * Phase 0 environment probe (Step 2A).
 *
 * Read-only against the project repo. Any git worktree experiments happen in a
 * temporary directory under `/tmp` and are removed in `finally` blocks.
 *
 * Probes:
 *   1. OpenCode binary discovery + headless `serve` subcommand detection
 *   2. Bun SQLite FTS5 virtual table + filtered MATCH/bm25 query
 *   3. Marker tokenization (ASCII markers vs emoji) via js-tiktoken
 *   4. Git worktree + protected `tests/**` diff detection
 *   5. Child-process env scrubbing (master secret must not leak)
 *   6. bwrap sandbox isolation over a temp `/tmp/sorche-bwrap-*` root
 */

import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

type ProbeStatus = 'pass' | 'warn' | 'fail';

interface ProbeResult {
  name: string;
  status: ProbeStatus;
  details: string[];
}

interface RunOptions {
  env?: Record<string, string>;
  cwd?: string;
  input?: string;
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

function runCmd(cmd: string, args: string[], options: RunOptions = {}): RunResult {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 5000,
    env: options.env,
    cwd: options.cwd,
    input: options.input,
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    error: result.error?.message,
  };
}

function processEnvRecord(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

function minimalEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? homedir(),
  };
}

function probeOpencodeCli(): ProbeResult {
  const details: string[] = [];
  const foundByPath = new Map<string, string>();
  const addCandidate = (candidate: string): void => {
    if (!candidate || !existsSync(candidate)) return;
    let key = candidate;
    try {
      key = realpathSync(candidate);
    } catch {
      // keep original path
    }
    if (!foundByPath.has(key)) foundByPath.set(key, candidate);
  };

  const whichResult = runCmd('which', ['-a', 'opencode'], {
    env: minimalEnv(),
  });
  const whichLines = whichResult.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  details.push(
    `which -a opencode: ${whichLines.length > 0 ? whichLines.join(', ') : '(none)'}`,
  );
  for (const line of whichLines) addCandidate(line);
  for (const candidate of [
    join(homedir(), '.opencode/bin/opencode'),
    join(homedir(), '.bun/bin/opencode'),
    '/usr/local/bin/opencode',
  ]) {
    addCandidate(candidate);
  }

  if (foundByPath.size === 0) {
    details.push('no opencode binary found in PATH or common install paths');
    details.push('headless serve subcommand available: NO');
    return {
      name: 'opencode-cli',
      status: 'warn',
      details,
    };
  }

  let serveAvailable = false;
  for (const [realPath, displayPath] of foundByPath) {
    const versionResult = runCmd(realPath, ['--version'], {
      env: minimalEnv(),
    });
    const versionText =
      versionResult.stdout.trim() ||
      versionResult.stderr.trim() ||
      versionResult.error ||
      `exit ${versionResult.status ?? 'unknown'}`;
    const helpResult = runCmd(realPath, ['--help'], { env: minimalEnv() });
    const helpText = `${helpResult.stdout}${helpResult.stderr}`;
    const helpSnippet = helpText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(' | ');
    const hasServeCommand = /(^|\s)serve(\s|$)/m.test(helpText);
    if (hasServeCommand) serveAvailable = true;
    details.push(
      `${displayPath}${displayPath === realPath ? '' : ` -> ${realPath}`}: version=${versionText.split('\n')[0] ?? ''}`,
    );
    details.push(`${displayPath} --help snippet: ${helpSnippet || '(empty)'}`);
    details.push(
      `${displayPath}: serve subcommand=${hasServeCommand ? 'yes' : 'no'}`,
    );
  }
  details.push(
    `headless serve subcommand available: ${serveAvailable ? 'YES' : 'NO'}`,
  );
  return {
    name: 'opencode-cli',
    status: serveAvailable ? 'pass' : 'warn',
    details,
  };
}

function probeSqliteFts5(): ProbeResult {
  const details: string[] = [];
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE VIRTUAL TABLE errors_fts USING fts5(
        error_type,
        normalized_message,
        gate_cmd,
        signature_hash UNINDEXED
      );
    `);
    const insert = db.prepare(`
      INSERT INTO errors_fts (error_type, normalized_message, gate_cmd, signature_hash)
      VALUES (?, ?, ?, ?)
    `);
    insert.run(
      'RangeError',
      'Invalid time value in parseIsoOffset',
      'bun test',
      '4b7d01aa',
    );
    insert.run(
      'TypeError',
      'Cannot read properties of undefined',
      'bun test',
      '9f3a1c2e',
    );
    const rows = db
      .query(
        `
        SELECT signature_hash, bm25(errors_fts) AS score
        FROM errors_fts
        WHERE errors_fts MATCH ?
          AND gate_cmd = ?
        ORDER BY score
      `,
      )
      .all(
        'error_type:RangeError AND normalized_message:parseIsoOffset',
        'bun test',
      ) as Array<{ signature_hash: string; score: number }>;
    const ok =
      rows.length === 1 &&
      rows[0]?.signature_hash === '4b7d01aa' &&
      typeof rows[0]?.score === 'number';
    details.push(`FTS5 virtual table created with 2 sample error rows`);
    details.push(
      `filtered MATCH + bm25 returned ${rows.length} row(s): ${
        rows.map((row) => `${row.signature_hash}(${row.score.toFixed(4)})`).join(', ') ||
        '(none)'
      }`,
    );
    details.push(`fts5 query result: ${ok ? 'PASS' : 'FAIL'}`);
    return {
      name: 'bun-sqlite-fts5',
      status: ok ? 'pass' : 'fail',
      details,
    };
  } catch (error) {
    details.push(
      `FTS5 check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { name: 'bun-sqlite-fts5', status: 'fail', details };
  } finally {
    db.close();
  }
}

async function probeMarkerTokenization(): Promise<ProbeResult> {
  const details: string[] = [];
  try {
    const { getEncoding } = await import('js-tiktoken');
    details.push('js-tiktoken: installed');
    const encodings = [
      ['cl100k_base', getEncoding('cl100k_base')],
      ['o200k_base', getEncoding('o200k_base')],
    ] as const;
    const asciiMarkers = ['=ACT', '=DONE', '=TODO', '=BLK'];
    const emojiMarkers = ['▶', '✅', '⬜', '⛔'];
    for (const [name, encoding] of encodings) {
      const asciiCounts = asciiMarkers.map(
        (marker) => `${marker}=${encoding.encode(marker).length}`,
      );
      const emojiCounts = emojiMarkers.map(
        (marker) => `${marker}=${encoding.encode(marker).length}`,
      );
      const asciiTotal = asciiMarkers.reduce(
        (sum, marker) => sum + encoding.encode(marker).length,
        0,
      );
      const emojiTotal = emojiMarkers.reduce(
        (sum, marker) => sum + encoding.encode(marker).length,
        0,
      );
      details.push(
        `${name}: ASCII ${asciiCounts.join(', ')} (total ${asciiTotal})`,
      );
      details.push(
        `${name}: Emoji ${emojiCounts.join(', ')} (total ${emojiTotal})`,
      );
    }
    details.push('token counts computed for both encodings');
    return {
      name: 'marker-tokenization',
      status: 'pass',
      details,
    };
  } catch (error) {
    details.push(
      `js-tiktoken unavailable or failed: ${
        error instanceof Error ? error.message : String(error)
      }. Install with: bun add -d js-tiktoken`,
    );
    return {
      name: 'marker-tokenization',
      status: 'warn',
      details,
    };
  }
}

function probeGitWorktreeAndTestLock(): ProbeResult {
  const details: string[] = [];
  const tempRoot = mkdtempSync(join('/tmp', 'sorche-probe-'));
  const repoPath = join(tempRoot, 'repo');
  const worktreePath = join(tempRoot, 'worktree');
  let worktreeAdded = false;
  const env = processEnvRecord();
  try {
    mkdirSync(join(repoPath, 'src'), { recursive: true });
    mkdirSync(join(repoPath, 'tests'), { recursive: true });
    writeFileSync(join(repoPath, 'src', 'app.ts'), 'export const value = 1;\n');
    writeFileSync(
      join(repoPath, 'tests', 'app.test.ts'),
      'export const smoke = true;\n',
    );

    const requireOk = (result: RunResult, label: string): void => {
      if (result.status !== 0) {
        throw new Error(
          `${label} failed (exit ${result.status}): ${
            result.stderr.trim() || result.stdout.trim() || result.error || ''
          }`,
        );
      }
    };

    requireOk(
      runCmd('git', ['init', '-q'], { cwd: repoPath, env }),
      'git init',
    );
    requireOk(
      runCmd('git', ['config', 'user.name', 'SOrche Probe'], {
        cwd: repoPath,
        env,
      }),
      'git config user.name',
    );
    requireOk(
      runCmd('git', ['config', 'user.email', 'probe@sorche.local'], {
        cwd: repoPath,
        env,
      }),
      'git config user.email',
    );
    requireOk(
      runCmd('git', ['config', 'commit.gpgsign', 'false'], {
        cwd: repoPath,
        env,
      }),
      'git config commit.gpgsign',
    );
    requireOk(
      runCmd('git', ['add', '.'], { cwd: repoPath, env }),
      'git add',
    );
    requireOk(
      runCmd('git', ['commit', '-q', '-F', '-'], {
        cwd: repoPath,
        env,
        input: 'chore: init probe repo\n',
      }),
      'git commit',
    );
    requireOk(
      runCmd('git', ['worktree', 'add', '-q', '-b', 'probe-worktree', worktreePath], {
        cwd: repoPath,
        env,
      }),
      'git worktree add',
    );
    worktreeAdded = true;

    writeFileSync(
      join(worktreePath, 'tests', 'app.test.ts'),
      'export const smoke = true;\nexport const edited = true;\n',
    );
    const diffResult = runCmd('git', ['diff', '--name-only'], {
      cwd: worktreePath,
      env,
    });
    requireOk(diffResult, 'git diff');
    const changedFiles = diffResult.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const protectedTouched = changedFiles.some(
      (file) => file === 'tests' || file.startsWith('tests/'),
    );
    details.push(`temp repo: ${tempRoot}`);
    details.push(
      `worktree diff --name-only: ${changedFiles.join(', ') || '(none)'}`,
    );
    details.push(
      `protected tests/** path detected: ${protectedTouched ? 'YES' : 'NO'}`,
    );

    requireOk(
      runCmd('git', ['worktree', 'remove', '--force', worktreePath], {
        cwd: repoPath,
        env,
      }),
      'git worktree remove',
    );
    worktreeAdded = false;
    details.push(
      `worktree removed cleanly: ${!existsSync(worktreePath) ? 'YES' : 'NO'}`,
    );
    return {
      name: 'git-worktree-test-lock',
      status: protectedTouched ? 'pass' : 'fail',
      details,
    };
  } catch (error) {
    details.push(
      `git worktree check failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { name: 'git-worktree-test-lock', status: 'fail', details };
  } finally {
    if (worktreeAdded) {
      runCmd('git', ['worktree', 'remove', '--force', worktreePath], {
        cwd: repoPath,
        env,
      });
    }
    runCmd('git', ['worktree', 'prune'], { cwd: repoPath, env });
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function probeEnvScrubbing(): ProbeResult {
  const details: string[] = [];
  const secretKey = 'SORCHE_MASTER_SECRET';
  const secretValue = 'dummy-master-secret-should-not-leak';
  const previousSecret = process.env[secretKey];
  process.env[secretKey] = secretValue;
  try {
    const childEnv: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? homedir(),
      SORCHE_WORKER_KEY: 'dummy-worker-key',
    };
    const child = runCmd(
      process.execPath,
      [
        '-e',
        "console.log(Object.keys(process.env).sort().join(','))",
      ],
      { env: childEnv },
    );
    const keys = child.stdout
      .trim()
      .split(',')
      .map((key) => key.trim())
      .filter(Boolean);
    const leaked = keys.includes(secretKey);
    const workerKeyPresent = keys.includes('SORCHE_WORKER_KEY');
    const ok = child.status === 0 && !leaked && workerKeyPresent;
    details.push(`parent env has ${secretKey} set (dummy value)`);
    details.push(`child env keys: ${keys.join(', ')}`);
    details.push(
      `${secretKey} leaked to child: ${leaked ? 'YES' : 'NO'}`,
    );
    details.push(
      `dummy SORCHE_WORKER_KEY present: ${workerKeyPresent ? 'YES' : 'NO'}`,
    );
    return {
      name: 'env-scrubbing',
      status: ok ? 'pass' : 'fail',
      details,
    };
  } catch (error) {
    details.push(
      `env scrub check failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { name: 'env-scrubbing', status: 'fail', details };
  } finally {
    if (previousSecret === undefined) {
      delete process.env[secretKey];
    } else {
      process.env[secretKey] = previousSecret;
    }
  }
}

function probeBwrapSandbox(): ProbeResult {
  const details: string[] = [];
  const whichResult = runCmd('which', ['bwrap'], { env: minimalEnv() });
  const bwrapPath = whichResult.stdout
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  if (!bwrapPath) {
    details.push('which bwrap: (not found)');
    details.push(
      'bwrap unavailable: missing bubblewrap package (e.g. install bubblewrap)',
    );
    return { name: 'bwrap-sandbox', status: 'warn', details };
  }
  details.push(`which bwrap: ${bwrapPath}`);
  const versionResult = runCmd(bwrapPath, ['--version'], {
    env: minimalEnv(),
  });
  details.push(
    `bwrap --version: ${
      (
        versionResult.stdout ||
        versionResult.stderr ||
        versionResult.error ||
        `exit ${versionResult.status ?? 'unknown'}`
      ).trim()
    }`,
  );

  const bunRealPath = realpathSync(process.execPath);
  const bunDir = dirname(bunRealPath);
  const bunName = basename(bunRealPath);
  const sandboxBun = `/opt/bun-ro/${bunName}`;
  const systemBinds: string[] = [
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--symlink',
    'usr/sbin',
    '/sbin',
  ];
  if (existsSync('/etc/ld.so.cache')) {
    systemBinds.push(
      '--dir',
      '/etc',
      '--ro-bind',
      '/etc/ld.so.cache',
      '/etc/ld.so.cache',
    );
  }
  const baseArgs = [
    '--unshare-net',
    '--clearenv',
    '--setenv',
    'PATH',
    '/opt/bun-ro:/usr/local/bin:/usr/bin:/bin',
    '--setenv',
    'HOME',
    '/tmp',
    '--setenv',
    'TERM',
    'dumb',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    ...systemBinds,
    '--dir',
    '/opt/bun-ro',
    '--ro-bind',
    bunDir,
    '/opt/bun-ro',
  ];

  const usernsResult = runCmd(
    bwrapPath,
    [...baseArgs, '/usr/bin/sh', '-c', 'exit 0'],
    { env: minimalEnv() },
  );
  if (usernsResult.status !== 0) {
    const reason =
      usernsResult.stderr.trim() ||
      usernsResult.stdout.trim() ||
      usernsResult.error ||
      `exit ${usernsResult.status}`;
    details.push(`bwrap user namespace check failed: ${reason}`);
    details.push(
      'possible cause: unprivileged user namespaces blocked (AppArmor/userns sysctl)',
    );
    return { name: 'bwrap-sandbox', status: 'warn', details };
  }
  details.push('bwrap user namespace: OK');

  const tempRoot = mkdtempSync(join('/tmp', 'sorche-bwrap-'));
  try {
    mkdirSync(join(tempRoot, 'tests'), { recursive: true });
    mkdirSync(join(tempRoot, 'scope'), { recursive: true });
    writeFileSync(join(tempRoot, 'tests', 'x.test.ts'), 'export const x = 1;\n');
    writeFileSync(
      join(tempRoot, 'scope', 'ok.ts'),
      'export const ok = 1;\n',
    );
    writeFileSync(join(tempRoot, '.env'), 'DUMMY_SECRET=do-not-leak\n');

    const networkScript = `
      const net = require("node:net");
      const os = require("node:os");
      const ifaces = Object.keys(os.networkInterfaces());
      const socket = net.connect({ host: "1.1.1.1", port: 80 });
      socket.setTimeout(800);
      socket.on("connect", () => {
        console.log(JSON.stringify({ ifaces, connected: true }));
        process.exit(2);
      });
      socket.on("error", (error) => {
        console.log(JSON.stringify({ ifaces, connected: false, code: error.code || String(error) }));
        process.exit(0);
      });
      socket.on("timeout", () => {
        console.log(JSON.stringify({ ifaces, connected: false, code: "ETIMEDOUT" }));
        process.exit(0);
      });
    `;
    const networkResult = runCmd(
      bwrapPath,
      [...baseArgs, sandboxBun, '-e', networkScript],
      { env: minimalEnv() },
    );
    let networkInfo: {
      ifaces?: string[];
      connected?: boolean;
      code?: string;
    } = {};
    try {
      const lastLine =
        networkResult.stdout.trim().split('\n').at(-1) ?? '{}';
      networkInfo = JSON.parse(lastLine) as typeof networkInfo;
    } catch {
      // leave networkInfo empty
    }
    const networkBlocked =
      networkResult.status === 0 && networkInfo.connected === false;
    details.push(
      `--unshare-net: interfaces=${JSON.stringify(networkInfo.ifaces ?? [])}, external connect=${
        networkInfo.connected
          ? 'CONNECTED'
          : `blocked (${networkInfo.code ?? 'unknown'})`
      }`,
    );

    const envResult = runCmd(
      bwrapPath,
      [
        ...baseArgs,
        sandboxBun,
        '-e',
        'console.log(Object.keys(process.env).sort().join(","))',
      ],
      {
        env: {
          ...minimalEnv(),
          SORCHE_MASTER_SECRET: 'dummy-master-secret',
        },
      },
    );
    const envKeys = envResult.stdout
      .trim()
      .split(',')
      .map((key) => key.trim())
      .filter(Boolean);
    const secretLeaked = envKeys.includes('SORCHE_MASTER_SECRET');
    const envCleanOk = envResult.status === 0 && !secretLeaked;
    details.push(`--clearenv child env keys: ${envKeys.join(', ') || '(none)'}`);
    details.push(
      `dummy parent SORCHE_MASTER_SECRET leaked to sandbox child: ${secretLeaked ? 'YES' : 'NO'}`,
    );

    const roBefore = readFileSync(join(tempRoot, 'tests', 'x.test.ts'), 'utf8');
    const roResult = runCmd(
      bwrapPath,
      [
        ...baseArgs,
        '--dir',
        '/work',
        '--dir',
        '/work/tests',
        '--ro-bind',
        join(tempRoot, 'tests'),
        '/work/tests',
        '/usr/bin/sh',
        '-c',
        'echo hacked >> /work/tests/x.test.ts',
      ],
      { env: minimalEnv() },
    );
    const roError = `${roResult.stderr}${roResult.stdout}`;
    const roBlocked =
      roResult.status !== 0 &&
      /read-only|permission denied/i.test(roError);
    const roUnchanged =
      readFileSync(join(tempRoot, 'tests', 'x.test.ts'), 'utf8') === roBefore;
    details.push(
      `--ro-bind tests/ write: ${roBlocked ? 'DENIED' : 'ALLOWED'} (exit ${roResult.status}${
        roResult.stderr.trim() ? `: ${roResult.stderr.trim()}` : ''
      }); host file unchanged=${roUnchanged ? 'YES' : 'NO'}`,
    );

    const rwResult = runCmd(
      bwrapPath,
      [
        ...baseArgs,
        '--dir',
        '/work',
        '--dir',
        '/work/scope',
        '--bind',
        join(tempRoot, 'scope'),
        '/work/scope',
        '/usr/bin/sh',
        '-c',
        'echo "// ok" >> /work/scope/ok.ts',
      ],
      { env: minimalEnv() },
    );
    const rwOk =
      rwResult.status === 0 &&
      readFileSync(join(tempRoot, 'scope', 'ok.ts'), 'utf8').includes('// ok');
    details.push(
      `--bind scope/ write: ${rwOk ? 'ALLOWED' : 'FAILED'} (exit ${rwResult.status}${
        rwResult.stderr.trim() ? `: ${rwResult.stderr.trim()}` : ''
      })`,
    );

    const maskResult = runCmd(
      bwrapPath,
      [
        ...baseArgs,
        '--dir',
        '/work',
        '--bind',
        tempRoot,
        '/work',
        '--ro-bind',
        '/dev/null',
        '/work/.env',
        '/usr/bin/sh',
        '-c',
        'wc -c < /work/.env',
      ],
      { env: minimalEnv() },
    );
    const maskError = `${maskResult.stderr}${maskResult.stdout}`;
    const maskDeniedOrZero =
      (maskResult.status === 0 && maskResult.stdout.trim() === '0') ||
      (maskResult.status !== 0 &&
        /permission denied|read-only/i.test(maskError));
    details.push(
      `--ro-bind /dev/null on dummy .env: ${
        maskResult.status === 0
          ? `reads ${maskResult.stdout.trim()} bytes`
          : `open denied (${maskResult.stderr.trim() || `exit ${maskResult.status}`}); 0 bytes readable`
      }`,
    );

    const emptyMask = join(tempRoot, 'empty-mask');
    writeFileSync(emptyMask, '');
    const regularMaskResult = runCmd(
      bwrapPath,
      [
        ...baseArgs,
        '--dir',
        '/work',
        '--bind',
        tempRoot,
        '/work',
        '--ro-bind',
        emptyMask,
        '/work/.env',
        '/usr/bin/sh',
        '-c',
        'wc -c < /work/.env',
      ],
      { env: minimalEnv() },
    );
    const regularMaskZero =
      regularMaskResult.status === 0 &&
      regularMaskResult.stdout.trim() === '0';
    details.push(
      `--ro-bind zero-byte mask on dummy .env: ${
        regularMaskZero ? 'reads 0 bytes' : 'FAILED'
      }`,
    );

    const bunResult = runCmd(
      bwrapPath,
      [...baseArgs, sandboxBun, '--version'],
      { env: minimalEnv() },
    );
    const bunOk =
      bunResult.status === 0 && /\d+\.\d+/.test(bunResult.stdout.trim());
    details.push(
      `bun inside RO-bound runtime dir (${sandboxBun}): ${
        bunOk
          ? `executable (${bunResult.stdout.trim()})`
          : `FAILED (exit ${bunResult.status}: ${bunResult.stderr.trim() || bunResult.stdout.trim()})`
      }`,
    );

    rmSync(tempRoot, { recursive: true, force: true });
    details.push(
      `temp sandbox cleaned: ${!existsSync(tempRoot) ? 'YES' : 'NO'}`,
    );
    const ok =
      networkBlocked &&
      envCleanOk &&
      roBlocked &&
      roUnchanged &&
      rwOk &&
      maskDeniedOrZero &&
      regularMaskZero &&
      bunOk;
    return {
      name: 'bwrap-sandbox',
      status: ok ? 'pass' : 'fail',
      details,
    };
  } catch (error) {
    details.push(
      `bwrap sandbox check failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { name: 'bwrap-sandbox', status: 'fail', details };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

const results: ProbeResult[] = [
  probeOpencodeCli(),
  probeSqliteFts5(),
  await probeMarkerTokenization(),
  probeGitWorktreeAndTestLock(),
  probeEnvScrubbing(),
  probeBwrapSandbox(),
];

for (const [index, result] of results.entries()) {
  console.log(`\n[${index + 1}/6] ${result.name}: ${result.status.toUpperCase()}`);
  for (const detail of result.details) {
    console.log(`  - ${detail}`);
  }
}

const passed = results.filter((result) => result.status === 'pass').length;
const warned = results.filter((result) => result.status === 'warn').length;
const failed = results.filter((result) => result.status === 'fail').length;
console.log(
  `\nProbe summary: ${passed} pass, ${warned} warn, ${failed} fail`,
);
for (const result of results) {
  console.log(`  - ${result.name}: ${result.status}`);
}

if (failed > 0) {
  process.exit(1);
}
