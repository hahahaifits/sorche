# Knowledge Layer (v1.5 / v1.6)

Verified, AI-reusable knowledge. **The JSON files here are the source of truth**;
the SQLite FTS5 index in `../../sorche.db` is only a disposable search cache /
mirror rebuilt from these files. Keep this directory Git-friendly: small,
deterministic, readable JSON.

This layer is intentionally separate from raw telemetry (`workspace/runs/*/events.jsonl`).
Raw audit logs never enter AI prompts.

## Layout

```text
workspace/knowledge/
├── errors/                  # 1 error = 1 file, mirrors REPO ROOT exactly
│   ├── apps/server/src/governance/governance-loader/
│   │   ├── <hash>.json      # Canonical playbook entry (mirror path from repo root)
│   │   └── _refs.json       # Lightweight pointers to errors rooted elsewhere
│   └── apps/server/src/knowledge/error-playbook/
│       └── <hash>.json
└── registries/              # 1 file per cohesive module cluster
    └── <cluster>.registry.json
```

The mirror starts at the **repo root** with no implicit `/src` prefix, e.g. a fix
for `apps/server/src/governance/governance-loader.ts` lives in
`workspace/knowledge/errors/apps/server/src/governance/governance-loader/<hash>.json`.
`errors/.gitkeep` keeps the empty mirror root tracked.

## Error playbook rules

- A playbook entry is written only after a failed gate (non-zero exit) is fixed
  and the next gate passes.
- File name is `<signature_hash>.json`; the hash combines error type +
  normalized message (timestamps, worktree paths, and dynamic line numbers
  stripped) + gate command. Placement mirrors the **origin module**
  (`origin_file`, repo-root-relative), not necessarily the module where the
  error was observed.
- Same `signature_hash` in the same folder must **not** create a new file —
  bump `verified_count` (or `fail_after_reuse_count`) instead.
- Cross-module error: full entry lives once in the origin module folder; the
  caller module folder gets a lightweight `_refs.json` pointer with
  `signature_hash`, `match_key`, `origin_file`, `ref_path`.
- External-origin errors (e.g. `node_modules`): `origin_file` falls back to the
  deepest in-repo caller frame, plus `external_source: "<module>"`; otherwise
  `external_source` is `null`.
- Lookup order:
  1. the failing module's local mirror folder + its `_refs.json`;
  2. the origin module's mirror folder when `origin_file` points elsewhere;
  3. scoped **SQLite FTS5 fallback** across the entire repo, filtered by
     `error_type` / `gate_cmd`, for errors originating in another module.
- **Stale rule:** if a reused fix fails the gate, increment
  `fail_after_reuse_count`; when it reaches
  `>= knowledge_limits.max_fail_after_reuse` (default 2), set `status` to
  `'stale'` so the entry is no longer injected.

### Canonical error entry schema (`<hash>.json`)

```json
{
  "signature_hash": "4b7d01aa",
  "origin_file": "apps/server/src/core/date-parser.ts",
  "gate_cmd": "bun test",
  "error_type": "RangeError",
  "normalized_message": "Invalid time value in parseIsoOffset",
  "root_cause": "Offset zona waktu tanpa titik dua (+0700) gagal diparse pada runtime ketat.",
  "verified_fix_summary": "Normalisasi offset (+/-HHMM ke +/-HH:MM) sebelum konstruksi Date.",
  "fix_diff_ref": "commit:a81d9f2",
  "verified_count": 3,
  "fail_after_reuse_count": 0,
  "status": "active",
  "seen_from": ["apps/server/src/auth/authn.ts"],
  "external_source": null
}
```

### `_refs.json` schema

```json
[
  {
    "signature_hash": "4b7d01aa",
    "match_key": "RangeError:Invalid time value in parseIsoOffset",
    "origin_file": "apps/server/src/core/date-parser.ts",
    "ref_path": "knowledge/errors/apps/server/src/core/date-parser/4b7d01aa.json"
  }
]
```

## Cluster registry rules

One `<cluster>.registry.json` groups modules only when **all three** hold:

1. tightly coupled (one does not work well without the other),
2. same architectural layer,
3. one domain responsibility (never across a gate/security boundary).

`auth` + `crypto` must stay separate because they cross a gate boundary.
The mapping is deterministic and lives in `workspace/flows/flow.json`
(`module_groups`, keyed by `cluster` — not `name`), never guessed by the LLM.

If the cluster exceeds `knowledge_limits` (symbols, bytes, or lines),
`size_status` becomes `split_recommended`: first move the extension queue to
`<cluster>.requests.json`, then split sub-clusters if still too large.

### Registry schema (`<cluster>.registry.json`)

```json
{
  "cluster": "auth",
  "layer": "application-security",
  "responsibility": "Identitas dan hak akses (authentication + authorization)",
  "modules": ["apps/server/src/auth/authn.ts", "apps/server/src/auth/authz.ts"],
  "external_gates": ["crypto", "storage"],
  "size_status": "ok",
  "symbols": [
    {
      "id": "auth.verifyToken",
      "module": "apps/server/src/auth/authn.ts",
      "lang": "ts",
      "signature": "verifyToken(raw: string): AuthIdentity | null",
      "summary": "Validasi identitas token masuk tanpa menangani dekripsi raw kunci.",
      "consumers": ["apps/server/src/auth/authz.ts", "apps/server/src/api/middleware.ts"]
    }
  ],
  "extension_queue": [
    {
      "id": "req-004",
      "target_symbol": "auth.canAccess",
      "requested_by": "apps/server/src/api/admin-routes.ts",
      "proposed_change": "Tambah parameter opsional scope?: string[] (backward-compatible)",
      "reason": "Admin route butuh pembatasan scope per aksi.",
      "breaking_risk": "compatible",
      "status": "pending_router",
      "created_at": "2027-01-02T00:00:00Z"
    }
  ]
}
```

## Extension queue dispatch

- **Same cluster**: recorded in that cluster's `extension_queue`; router pauses
  the active task, runs a focused subtask with sandbox covering both modules,
  runs the compatibility gate, refreshes `symbols`, then resumes.
- **Cross gate**: recorded in the **target** cluster's `extension_queue` with
  `requested_by`. If `breaking` or the target has `frozen_public_api`, it waits
  in `human_queue` for UI approval.
- Default policy comes from `workspace/flows/flow.json` → `extension_policy`:
  `intra_cluster_compatible` (`auto_branch`) and `cross_gate_or_breaking`
  (`human_queue`). A cluster with `frozen_public_api: true` always queues for
  human approval.

## Consumers

- Server: `apps/server/src/knowledge/error-playbook.ts`,
  `symbol-registry.ts`, `queue-dispatcher.ts`.
- UI: `apps/web/src/knowledge/` (Error Tree Explorer, Cluster Registry &
  Extension Queue panel).
