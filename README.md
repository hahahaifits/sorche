# Project Sorche (v1.6)

Control plane for orchestrating multi-step agent runs on isolated git worktrees.
Three layers sit outside the core execution engine:

| Layer | Location | Purpose | In AI prompt? |
| --- | --- | --- | --- |
| **Telemetry** (v1.0) | `apps/server/src/telemetry/`, `workspace/runs/` | Raw audit: thoughts, reads, edits, shell, tokens, cost, cache hits | **No** (UI/humans only) |
| **Knowledge & Reuse** (v1.5) | `apps/server/src/knowledge/`, `workspace/knowledge/` | Verified error playbooks + cluster symbol registries + extension queue | Yes, tail injection (max 1–2 errors, 1 active cluster) |
| **Governance** (v1.6) | `apps/server/src/governance/`, `workspace/governance/` | AGENTS scope, PROGRESS resume pointer, ROADMAP digest, 0-token preflight | AGENTS (prefix) + Ringkasan/`=ACT`/Resume Pointer; **ROADMAP never** |

## Structure

```text
Project_Sorche/
├── apps/
│   ├── web/src/
│   │   ├── canvas/               # React Flow GNS3-style graph (nodes, edges, status lights)
│   │   ├── inspector/            # Sandbox, model pin, module_groups, AGENTS scope
│   │   ├── telemetry/            # Live trace, diff viewer, token/cache/waste graphs
│   │   ├── knowledge/            # [v1.5] Error Tree Explorer & Cluster Registry Panel
│   │   ├── governance/           # [v1.6] Resume Pointer Viewer & Roadmap Digest Feed
│   │   └── store/                # UI state (Zustand)
│   └── server/src/
│       ├── engine/               # router.ts, gate.ts, runner.ts (+ preflight), handoff.ts
│       ├── knowledge/            # [v1.5] verified knowledge & anti-duplication
│       │   ├── error-playbook.ts # normalize, mirror src/, origin ref, FTS5 lookup
│       │   ├── symbol-registry.ts# tree-sitter AST, cluster mapper, split guard
│       │   └── queue-dispatcher.ts# route extension requests within/cross gate
│       ├── governance/           # [v1.6] governance layer (temporary -> permanent)
│       │   ├── governance-loader.ts # AGENTS scope resolver + 0-token ASCII preflight
│       │   ├── progress-sync.ts     # Resume Pointer, =ACT/=DONE, session archive
│       │   └── roadmap-digest.ts    # append-only §11 log to ROADMAP.md
│       ├── sandbox/              # git worktree, per-step commits, test lock, path guard
│       ├── adapters/             # opencode-adapter.ts (cache-safe context assembly, interrupt)
│       ├── telemetry/            # Event normalizer, pricing cache, SQLite writer
│       └── api/                  # HTTP & WebSocket (engine + knowledge + governance)
├── workspace/
│   ├── flows/flow.json           # Topology + module_groups + knowledge_limits + governance
│   ├── skills/*.md               # Modular instructions (always tail injection)
│   ├── governance/               # [v1.6] target project governance artifacts
│   │   ├── AGENTS.md             # Optional global rules (library/tool/CLI profile)
│   │   ├── nodes/                # Optional per-node deltas (executor, tester)
│   │   ├── docs/PROGRESS.md      # Active work state + Resume Pointer (=ACT/=DONE/=TODO/=BLK)
│   │   └── ROADMAP.md            # User-owned plan + §11 Log Penting (never injected)
│   ├── knowledge/                # [v1.5] Git-friendly source of truth (see its README)
│   │   ├── errors/               # 1 error = 1 JSON, mirrors repo root; _refs.json pointers
│   │   └── registries/           # 1 <cluster>.registry.json per cohesive cluster
│   ├── runs/<run_id>/            # Raw audit events.jsonl + run summary (isolated from AI)
│   └── worktrees/<run_id>/       # Isolated git worktree per run
└── sorche.db                     # SQLite: telemetry metrics + FTS5 mirror + digest watermark
```

## Cache-Safe Context Order (`opencode-adapter.ts`)

1. **Static prefix** (fully cached): `AGENTS.md` for the resolved scope (`global`
   / `node`; empty for `none`) + fixed per-role output format.
2. **Semi-static** (stable for one `=ACT` section): Ringkasan + active section
   of `PROGRESS.md` (no archived `=DONE` detail).
3. **Dynamic delta — tail injection** (always last): Resume Pointer, one active
   `<cluster>.registry.json`, max 1–2 active error fixes / `_refs.json`, selected
   `skills/*.md`, handoff packet (plan / git diff / error log excerpt).
4. **Forbidden in AI context**: `ROADMAP.md`, raw `events.jsonl` / SQLite trace,
   long `=DONE` history, unrelated error folders, `PANDUAN-PENGISIAN.md`.

## Design Constraints

- **Isolation**: every run gets its own git worktree under `workspace/worktrees/<run_id>/`.
- **State Management**: frontend UI state lives in Zustand stores (`apps/web/src/store/`).
- **Telemetry**: normalized events stream to SQLite and `workspace/runs/<run_id>/events.jsonl`.
- **Knowledge source of truth**: JSON files in `workspace/knowledge/`; SQLite FTS5 is
  only a search cache rebuilt from those files.
- **Governance**: one `=ACT` in `PROGRESS.md`; preflight aborts with 0 tokens on
  inconsistency; ROADMAP §11 is append-only.
- **Concurrency**: SQLite writes use WAL mode and serialized writes; shared resources are locked.
- **Documentation**: keep code and configuration documented as modules are added.

## Layer Summaries

### Knowledge & Reuse (v1.5)

- **Error-Fix Playbook**: one `<signature_hash>.json` per verified failure, in a
  folder mirroring `origin_file` under `knowledge/errors/`; cross-module errors
  add `_refs.json` pointers in the caller folder. Reuse failures bump
  `fail_after_reuse_count`; past the limit status becomes `stale`.
- **Module & Symbol Registry**: one `<cluster>.registry.json` per cohesive
  cluster from `flow.json` → `module_groups`; holds public symbols, consumers,
  `external_gates`, `size_status`, and `extension_queue`.
- **Extension Queue**: same-cluster compatible requests auto-branch
  (`intra_cluster_compatible`); breaking / cross-gate / frozen API requests wait
  in `human_queue`.
- Full rules and JSON schemas: [`workspace/knowledge/README.md`](workspace/knowledge/README.md).

### Governance (v1.6)

- **AGENTS.md scope**: `global`, `node` (delta only), or `none`; resolved per
  node/role by `governance-loader.ts`. Binding technical rules stay in
  `flow.json` (`path_lock`, `frozen_public_api`, `gate_cmd`).
- **PROGRESS.md**: ASCII markers `=ACT`/`=DONE`/`=TODO`/`=BLK` (exactly one
  active, consistent with Ringkasan and Resume Pointer); Resume Pointer carries
  worktree, commit, last gate, active cluster/errors, queue ids,
  `next_atomic_action`, and `read_budget`.
- **ROADMAP.md**: external user reference; §11 Log Penting written append-only
  by `roadmap-digest.ts` on configured triggers.
- Full rules: [`workspace/governance/README.md`](workspace/governance/README.md).

## Planned Stack

- Frontend: React, Vite, Tailwind, `@xyflow/react`, Zustand, shadcn/ui,
  `react-diff-viewer-continued` (optional Tauri)
- Runtime & Backend: Bun (`bun test`, `bun:sqlite`, `node:crypto`), TypeScript,
  Hono/Fastify, `@opencode-ai/sdk`, `zod`
- Knowledge: `tree-sitter`/`web-tree-sitter`, SQLite FTS5, Node/Bun `crypto`
- Governance: `zod`, `fs` + regex / lightweight Markdown heading parser (e.g. `remark`)
- Sandbox: Git worktree isolation, test-lock guard

## Status

Directory scaffold, configuration, governance artifacts, and documented interface
stubs only — no packages, build config, or runnable implementation yet.
