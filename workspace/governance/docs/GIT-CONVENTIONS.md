# Git Conventions: Project SOrche

Self-contained and authoritative for any AI agent (or human) performing Git
operations on `project-sorche`. Use this file directly; no chat history is
required. This reference is on-demand only and is not part of the `AGENTS.md`
static prefix (do not auto-inject it; optional tail-injected skill for
Git-handling agents).

## 1. Scope & Audience

- Applies to staging, branching, committing, and pushing in this repository.
- Runtime context: Bun repo (gates: `bun test` and `bun run typecheck`); LF line
  endings are enforced via `.gitattributes` (`* text=auto eol=lf`).
- Applies to any AI agent role or human touching Git state.

## 2. Hard Rules (Non-Negotiable)

- Commit messages MUST be written in **English**.
- **NEVER use `git commit -m`**. Always pass the message via stdin
  (`git commit -F - <<'EOF' ... EOF`) or a temporary file removed right after
  committing.
- Commit every logical checkpoint and **push after every commit/update**.
- Create a **new branch for each new stage**, especially when switching
  frameworks (e.g., Bun/TS backend vs React/Vite web UI).
- Never commit secrets, databases, runtime logs, or worktree scratch dirs.

## 3. Commit Message Format & Types

Exact layout:

```text
<type>: <short imperative summary>

- <detailed point 1>
- <detailed point 2>
- <detailed point 3>
```

Optional scope form: `<type>(<scope>): <summary>`.

Types (SOrche examples):

- `feat`: new behavior (e.g. `feat(governance): add zero-token preflight`)
- `fix`: bug fix (e.g. `fix(knowledge): resolve error mirror path lookup`)
- `docs`: documentation only (e.g. `docs(governance): add git conventions reference`)
- `refactor`: restructuring without behavior change (e.g. `refactor(server): extract flow schema loader`)
- `test`: tests only (e.g. `test(smoke): assert flow.json version 1.6`)
- `chore`: maintenance, deps, tooling (e.g. `chore: add LF line-ending policy`)
- `build`: build system or dependency config (e.g. `build: configure Bun workspace`)
- `ci`: CI configuration (e.g. `ci: run bun test on pull requests`)
- `perf`: performance improvement (e.g. `perf(knowledge): cache registry lookups`)
- `style`: formatting only (e.g. `style(server): normalize import order`)
- `revert`: revert previous commit (e.g. `revert: undo registry schema change`)

Keep the summary concise and imperative. Bullets must be factual and concrete:
state files, behavior, or contracts changed; no prose filler.

Copy-pasteable examples (stdin only):

```sh
git commit -F - <<'EOF'
feat(governance): add zero-token preflight checker

- Validate flow.json and governance artifacts before any LLM call
- Enforce a single =ACT section consistent with Ringkasan and Resume Pointer
- Reject unresolved template markers in static-prefix files
EOF
```

```sh
git commit -F - <<'EOF'
docs(governance): add git conventions reference

- Document branch, commit, and push rules for Git-handling agents
- Add GIT-CONVENTIONS.md row to governance README
- Keep reference on-demand outside the AGENTS static prefix
EOF
```

## 4. Branch Naming & Stage Map

Pattern: `stage/<id>-<slug>`. Outside stage progression, use `fix/<slug>` or
`chore/<slug>` when needed.

| Branch | Scope |
| --- | --- |
| `main` | Stable baseline |
| `stage/2a-probe-contracts` | Bun probe & contract stub alignment |
| `stage/2b-governance` | Governance Layer (`apps/server/src/governance/`) |
| `stage/3-knowledge` | Knowledge Layer (`apps/server/src/knowledge/`, `tree-sitter`, FTS5) |
| `stage/4-engine` | Core engine, sandbox, adapters, telemetry, API (`apps/server/src/`) |
| `stage/5-web-ui` | React + Vite + Tailwind + `@xyflow/react` frontend (`apps/web/`) |

Always branch off cleanly when moving between the Bun server, native/Tauri
shell, and React/Vite frontend.

## 5. Pre-Commit Checklist (Zero-Waste Audit)

- Run `git branch --show-current`, `git status --short`, and `git diff --stat`.
- Verify no ignored or sensitive files are force-added or staged: `node_modules/`,
  `dist/`, `build/`, `.vite/`, `sorche.db`, `sorche.db-shm`, `sorche.db-wal`,
  `workspace/runs/*` (except `.gitkeep`), `workspace/worktrees/*` (except
  `.gitkeep`), `*.log`, `.env`, `.env.*`.
- Verify LF line endings; reject unexpected CRLF churn.
- Verify test-lock awareness: inspect `git diff --name-only` and flag or reject
  any `executor`-only change that unexpectedly edits `tests/**`.
- Verify relevant gates passed before committing code changes
  (`bun run typecheck` and `bun test` exit 0); docs-only commits still confirm a
  clean diff.
- Do not copy raw telemetry (`events.jsonl`) or `ROADMAP.md` brainstorming into
  commit bodies.

## 6. Remote & Push Policy

- First-time remote push or intentional overwrite only:
  `git push -u -f origin <branch>`.
- Routine updates on existing branches: `git push` (never force-push routinely).
- Newly created stage branch: `git push -u origin <branch>`.
- If a push is rejected or `origin` is missing: STOP and ask the user for the
  exact remote URL or authorization before using force options. Prefer
  `--force-with-lease` when a rewrite is explicitly approved.

## 7. Quick Copy-Paste Command Sequence (for Git AI)

```sh
# 1. Inspect
git branch --show-current
git status --short
git diff --stat

# 2. Stage explicit paths only
git add path/to/file-a path/to/file-b

# 3. Verify staged diff
git diff --cached --stat
git diff --cached --name-only

# 4. Commit via stdin (never git commit -m)
git commit -F - <<'EOF'
<type>(<scope>): <short imperative summary>

- <detailed point 1>
- <detailed point 2>
- <detailed point 3>
EOF

# 5. Push (use `git push -u origin <branch>` on first push of a new branch)
git push

# 6. Verify
git log -1
git status --short
```

## 8. AI Self-Check Before Finishing

- [ ] Commit message is in English?
- [ ] No `-m` flag used (multiline stdin or temporary file)?
- [ ] Body has concrete `-` bullet points?
- [ ] Staged files are clean (no secrets, databases, logs, or worktree scratch)?
- [ ] Commit pushed to the correct branch (or user notified if remote is missing)?
