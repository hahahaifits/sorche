# PROGRESS: project-sorche

Legenda: `=ACT` aktif (hanya satu) · `=DONE` selesai · `=TODO` belum · `=BLK` gerbang tertunda

## Ringkasan

- Bagian aktif: `Bagian 6: Post-Release & v0.19 Hardening =ACT`
- Diperbarui: 2027-01-02
- Terblokir: tidak ada
- Gerbang tertunda (`=BLK`): tidak ada

## Resume Pointer (disinkronkan mesin)

- Run: `—` | Mode eksekusi: sequential | Worktree: `main` | Commit: 2e57c83
- Gate terakhir: `PASS (exit 0)` — `bun run typecheck` + `bun --cwd apps/web run typecheck` + `bun test` (182 Bun pass (12 files)) + `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` (4 Rust pass); `v0.19.0` desktop `.deb` (`dist/sorche_0.19.0_amd64.deb`) verified live on Linux Mint (SOrche Studio scope create/delete smoke + clean child Bun shutdown) (retry: 0/2)
- Active cluster: `—` (belum ada registry)
- Active error refs: `—`
- Extension queue terkait: `—`
- Next atomic action: Start optional v0.20 hardening: minimal Debian rootfs via `mmdebstrap` inside `bwrap` worker mounts, plus live UI polish (pluralization and scope editor).
- Read budget (minimal): `workspace/governance/docs/PROGRESS.md`, `workspace/flows/flow.json`, `apps/server/src/api/server.ts`, `apps/server/src/engine/runner.ts`, `apps/server/src/adapters/openai-compat-adapter.ts`, `apps/server/src/adapters/opencode-adapter.ts`.

## Keputusan terkunci (taktis)

- Runtime proyek: **Bun** — gate default `bun test`, SQLite via `bun:sqlite`, hashing via `node:crypto`; tidak memakai `npm test`.
- Mirror knowledge errors dari **repo root**: `workspace/knowledge/errors/apps/server/src/governance/governance-loader/<hash>.json` (tanpa prefix `/src` tambahan).
- Lookup error playbook menyertakan fallback **SQLite FTS5** ter-scope seluruh repo, difilter `error_type` / `gate_cmd`, untuk error yang berasal dari modul lain.
- Aturan stale: `fail_after_reuse_count >= knowledge_limits.max_fail_after_reuse` → status `'stale'`.
- Semua path governance tetap di `workspace/governance/` dan dibaca dari `workspace/flows/flow.json` (tidak pernah hardcoded).
- `ROADMAP.md` tidak pernah masuk konteks AI rutin (`inject_into_ai_context: false`).
- `tests/**` terkunci bagi peran `executor`; peran `tester` pemilik perubahan test.
- v1.7: bootstrap gate `=BLK` sampai signoff user; `layout_mode` mendukung `default_v1.7` (`.sorche/`) dan `custom_layout` (`workspace/` dogfooding, path dari `flow.json`); `bwrap` hanya membungkus shell worker (bukan `opencode serve`); `docs/PROGRESS.md` RO di shell dan ditulis host dari output terstruktur; mirror error tetap repo-root; `docs.validate_ref_links_in_gate` false sampai `docs/INDEX.md` ada.
- v1.8 Hardened governance/parallel contract locked (`=WAIT` marker, `parallel.enabled: false` until deterministic parallel suite passes, surgical fenced board projection, symlink-safe `safe-path.ts`, SQLite WAL + `busy_timeout = 5000` + `synchronous = NORMAL`).
- AST indexing uses `web-tree-sitter` + `tree-sitter-typescript` WASM on Bun 1.5.0; all knowledge JSON writes serialize via `knowledge/io-lock.ts` (`fsync` atomic rename).
- OS shell isolation verified on `bwrap 0.11.1` (`--die-with-parent`, `--unshare-pid/ipc/net`, `--clearenv`, RO-over-RW lock precedence, `lstatSync` masks last).
- Backend API uses `hono@4.13.28` + `hono/bun` (`createBunWebSocket`) bound to `127.0.0.1`; worker execution supports mixing `opencode-adapter` (incremental SSE + per-session isolation) and multi-provider `openai-compat-adapter` (isolated per-provider rate limiters + realpath-enforced `bwrap` tool sandbox).

## Temuan

- `opencode --help` di environment ini menunjuk binary desktop/Rune tooling (bukan CLI server OpenCode); config global `~/.config/opencode/opencode.json` belum punya aturan permission proyek.
- Belum ada `workspace/knowledge/registries/*.json` maupun indeks FTS5 nyata; menunggu implementasi Step 2+.

### Bagian 1: Scaffold Direktori & Kontrak v1.0–v1.5 =DONE
- [x] Struktur `apps/web`, `apps/server`, `workspace`, `sorche.db`
- [x] Kontrak error playbook, registry rumpun, queue dispatcher (`apps/server/src/knowledge/`)
- [x] Step 1: Bun workspace (`package.json`, `tsconfig.json`, `tests/smoke.test.ts`), `.gitattributes`, gate `bun test`
- [x] Step 1: rekonsiliasi kontrak 6 stub + `flow.json` v1.6 + `PROGRESS.md` + `workspace/knowledge/README.md`

### Bagian 2: Governance Layer (v1.6) =DONE
- [x] Direktori `governance/` (server, web), artifak `workspace/governance/`
- [x] Konfigurasi `flow.json` blok `router` dan `governance`
- [x] Step 2: implementasi `apps/server/src/probe.ts` + `governance-loader.ts` (resolver scope AGENTS + preflight 0 token)
- [x] Implementasi `progress-sync.ts` (Resume Pointer, `=ACT`/`=DONE`/`=BLK`, arsip)
- [x] Implementasi `roadmap-digest.ts` (§11 append-only ROADMAP.md)
- [x] Kontrak v1.7: `bootstrap/bootstrapper.ts` + `bootstrap/doc-ref-validator.ts`; patch governance-loader/roadmap-digest/progress-sync/error-playbook
- [x] Implementasi `bootstrap/doc-ref-validator.ts` + `shared/safe-path.ts` (symlink-safe containment, fence-length/anchor/section validation, excludeFiles)

### Bagian 3: Implementasi Knowledge Layer (v1.5) =DONE
- [x] `error-playbook.ts`: normalisasi signature, mirror repo root, `_refs.json`, stale `>=`
- [x] `symbol-registry.ts`: tree-sitter, cluster mapper, split guard
- [x] `queue-dispatcher.ts`: dispatch dalam rumpun vs lintas gate
- [x] `fts-index.ts`: disposable SQLite FTS5 mirror (WAL, busy_timeout, readonly search)
- [x] `io-lock.ts`: shared per-workspace FIFO lock + fsync atomic JSON writes

### Bagian 4: Core Engine, Parallel Control Plane & Frontend =DONE
- [x] Kontrak v1.7: `sandbox/path-policy.ts`, `sandbox/shell-sandbox.ts`, `engine/error-report.ts`, `engine/fallback-router.ts`
- [x] Stage 4A: implementasi `sandbox/path-policy.ts`, `sandbox/shell-sandbox.ts`, `engine/error-report.ts` (bwrap driver, path policy, error report schema)
- [x] 4B: `bootstrapper.ts`, `worktree.ts`, `gate.ts`, `router.ts`, `fallback-router.ts`, `handoff.ts`, `telemetry/event-ledger.ts`, `telemetry/pricing-cache.ts`, `adapters/rate-limiter.ts`, `adapters/worker-adapter.ts`
- [x] 4C: `scope-store.ts`, `scope-scheduler.ts`, `merge-queue.ts`, `runner.ts`, `adapters/openai-compat-adapter.ts`, `adapters/opencode-adapter.ts`, `api/server.ts`
- [x] 4D: `apps/server/src/index.ts` + `tests/entrypoint.test.ts` (server entrypoint + live smoke)
- [x] 5: `apps/web/` React Flow + Zustand `board_seq` dashboard + `vite build`
- [x] Live E2E smoke verification (disposable /tmp repo + real provider turn + live browser dashboard inspection).

### Bagian 5: Packaging & v1.9 Hardening =DONE
- [x] Serve built apps/web/dist statically from Hono on :4310 (single-port runtime).
- [x] Build Debian .deb installer package (scripts/build-deb.sh, /usr/bin/sorche, Depends: bubblewrap, git).
- [x] Scope cache-decay detection per lane/scope in TelemetryLedger so cold-start parallel lanes do not trigger false positives.

### Bagian 6: Post-Release & v0.19 Hardening =ACT
- [x] Local Debian `.deb` install verification on Linux Mint (`dist/sorche_0.19.0_amd64.deb` installed; global `sorche` CLI and `SOrche Studio` desktop app checked).
- [x] Stage 7A: interactive workspace/scope/run/telemetry APIs (`/api/workspace`, `/api/board/scopes`, run controls, live board + telemetry WS projection).
- [x] Stage 7B: Tauri v2 native desktop studio app + interactive GUI + unified `v0.19.0` `.deb` bundle verified live on Linux Mint (scope create/delete smoke on canvas/sidebar/drawer; clean Rust shell child Bun shutdown).
- [ ] Optional v0.20: minimal Debian rootfs via `mmdebstrap` inside `bwrap` worker mounts for host-binary isolation.
- [ ] Optional v0.20: live UI polish (status count pluralization, inline scope editor).
