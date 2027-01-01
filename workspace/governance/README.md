# Governance Artifacts (v1.6)

Files in this directory are the target project's governance artifacts. Paths are
configured in `workspace/flows/flow.json` → `governance`.

| Path | Role | Injected into AI? |
| --- | --- | --- |
| `AGENTS.md` | Global rules (library/tool/CLI profile, layered variant A) | Yes, static prefix when scope is `global` or `node` |
| `nodes/executor.AGENTS.md`, `nodes/tester.AGENTS.md` | Per-node rule deltas (no duplication of global rules) | Yes, pinned per session for that node |
| `docs/PROGRESS.md` | Working state with `=ACT`/`=DONE`/`=TODO`/`=BLK` markers + Resume Pointer | Only Ringkasan + the single `=ACT` section + Resume Pointer |
| `ROADMAP.md` | User-owned plan + append-only §11 Log Penting | **No** (external user reference) |
| `docs/GIT-CONVENTIONS.md` | Standalone Git workflow & commit convention reference for Project SOrche | No (on-demand only for Git-handling AI / optional tail-injected skill) |

## Rules

- Exactly **one** `=ACT` section in `PROGRESS.md`, consistent with Ringkasan and
  Resume Pointer; preflight aborts with 0 tokens if not.
- `=DONE` details are summarized to 1–2 lines; full history stays in
  `workspace/runs/*/events.jsonl` and Git.
- `ROADMAP.md` §11 is written append-only by `roadmap-digest.ts` on digest
  triggers (stage transition, model escalation, cross-gate request, stale error,
  cache drop, budget breach).
- AI context order is cache-safe: static prefix (AGENTS) → semi-static (PROGRESS
  Ringkasan + `=ACT`) → tail injection (Resume Pointer, active registry, max 1–2
  active errors, skills, handoff packet). Never include raw telemetry or ROADMAP.
