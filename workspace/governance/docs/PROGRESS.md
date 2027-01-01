# PROGRESS: project-sorche

Legenda: `=ACT` aktif (hanya satu) · `=DONE` selesai · `=TODO` belum · `=BLK` gerbang tertunda

## Ringkasan

- Bagian aktif: `Bagian 2: Governance Layer (v1.6) =ACT`
- Diperbarui: 2027-01-01
- Terblokir: tidak ada
- Gerbang tertunda (`=BLK`): tidak ada

## Resume Pointer (disinkronkan mesin)

- Run: `—` | Mode eksekusi: sequential | Worktree: `main` | Commit: working tree
- Gate terakhir: `PASS (exit 0)` — `bun test` + `bun run typecheck` (retry: 0/2)
- Active cluster: `—` (belum ada registry)
- Active error refs: `—`
- Extension queue terkait: `—`
- Next atomic action: Step 2 — implementasi `apps/server/src/probe.ts` dan `apps/server/src/governance/governance-loader.ts` (resolver scope AGENTS global/node/none + preflight 0 token) lalu jalankan preflight.
- Read budget (minimal): `workspace/governance/docs/PROGRESS.md` (Ringkasan + `=ACT`), `workspace/flows/flow.json`, `package.json`, `apps/server/src/governance/governance-loader.ts`, `apps/server/src/probe.ts` (target Step 2).

## Keputusan terkunci (taktis)

- Runtime proyek: **Bun** — gate default `bun test`, SQLite via `bun:sqlite`, hashing via `node:crypto`; tidak memakai `npm test`.
- Mirror knowledge errors dari **repo root**: `workspace/knowledge/errors/apps/server/src/governance/governance-loader/<hash>.json` (tanpa prefix `/src` tambahan).
- Lookup error playbook menyertakan fallback **SQLite FTS5** ter-scope seluruh repo, difilter `error_type` / `gate_cmd`, untuk error yang berasal dari modul lain.
- Aturan stale: `fail_after_reuse_count >= knowledge_limits.max_fail_after_reuse` → status `'stale'`.
- Semua path governance tetap di `workspace/governance/` dan dibaca dari `workspace/flows/flow.json` (tidak pernah hardcoded).
- `ROADMAP.md` tidak pernah masuk konteks AI rutin (`inject_into_ai_context: false`).
- `tests/**` terkunci bagi peran `executor`; peran `tester` pemilik perubahan test.
- v1.7: bootstrap gate `=BLK` sampai signoff user; `layout_mode` mendukung `default_v1.7` (`.sorche/`) dan `custom_layout` (`workspace/` dogfooding, path dari `flow.json`); `bwrap` hanya membungkus shell worker (bukan `opencode serve`); `docs/PROGRESS.md` RO di shell dan ditulis host dari output terstruktur; mirror error tetap repo-root; `docs.validate_ref_links_in_gate` false sampai `docs/INDEX.md` ada.

## Temuan

- `opencode --help` di environment ini menunjuk binary desktop/Rune tooling (bukan CLI server OpenCode); config global `~/.config/opencode/opencode.json` belum punya aturan permission proyek.
- Belum ada `workspace/knowledge/registries/*.json` maupun indeks FTS5 nyata; menunggu implementasi Step 2+.

### Bagian 1: Scaffold Direktori & Kontrak v1.0–v1.5 =DONE
- [x] Struktur `apps/web`, `apps/server`, `workspace`, `sorche.db`
- [x] Kontrak error playbook, registry rumpun, queue dispatcher (`apps/server/src/knowledge/`)
- [x] Step 1: Bun workspace (`package.json`, `tsconfig.json`, `tests/smoke.test.ts`), `.gitattributes`, gate `bun test`
- [x] Step 1: rekonsiliasi kontrak 6 stub + `flow.json` v1.6 + `PROGRESS.md` + `workspace/knowledge/README.md`

### Bagian 2: Governance Layer (v1.6) =ACT
- [x] Direktori `governance/` (server, web), artifak `workspace/governance/`
- [x] Konfigurasi `flow.json` blok `router` dan `governance`
- [ ] Step 2: implementasi `apps/server/src/probe.ts` + `governance-loader.ts` (resolver scope AGENTS + preflight 0 token)
- [ ] Implementasi `progress-sync.ts` (Resume Pointer, `=ACT`/`=DONE`/`=BLK`, arsip)
- [ ] Implementasi `roadmap-digest.ts` (§11 append-only ROADMAP.md)
- [x] Kontrak v1.7: `bootstrap/bootstrapper.ts` + `bootstrap/doc-ref-validator.ts`; patch governance-loader/roadmap-digest/progress-sync/error-playbook

### Bagian 3: Implementasi Knowledge Layer (v1.5) =TODO
- [ ] `error-playbook.ts`: normalisasi signature, mirror repo root, `_refs.json`, stale `>=`
- [ ] `symbol-registry.ts`: tree-sitter, cluster mapper, split guard
- [ ] `queue-dispatcher.ts`: dispatch dalam rumpun vs lintas gate
- [ ] Indeks FTS5 di `sorche.db`

### Bagian 4: Core Engine & Frontend =TODO
- [ ] `engine/` (router, gate, runner, handoff), `adapters/opencode-adapter.ts`
- [x] Kontrak v1.7: `sandbox/path-policy.ts`, `sandbox/shell-sandbox.ts`, `engine/error-report.ts`, `engine/fallback-router.ts`
- [ ] `api/` HTTP + WebSocket
- [ ] UI `canvas/`, `inspector/`, `telemetry/`, `knowledge/`, `governance/`
