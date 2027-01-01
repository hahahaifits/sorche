# ROADMAP: project-sorche

> Dokumen milik user. **Tidak masuk ke konteks AI rutin** (`inject_into_ai_context: false`).
> Keputusan strategis yang mengikat AI diturunkan ke `workspace/flows/flow.json`
> (`path_lock`, `frozen_public_api`, `gate_cmd`) atau Keputusan terkunci (taktis)
> di `docs/PROGRESS.md`.

## 1. Tujuan

Membangun control plane Project Sorche (v1.6): eksekusi multi-step agent pada git
worktree terisolasi dengan lapisan Telemetry, Knowledge & Reuse, dan Governance.

## 2. Prinsip

- Telemetry mentah tidak pernah masuk ke prompt AI.
- Sumber kebenaran pengetahuan adalah file JSON `workspace/knowledge/`.
- Kontrol governance deterministik lewat penanda ASCII dan Preflight 0 token.

## 3. Tahap

- **T1** · Scaffold, Knowledge Layer (v1.5), Governance Layer (v1.6) — `=ACT` (di PROGRESS)
- **T2** · Core engine: router, gate, runner, handoff, sandbox, adapters
- **T3** · API HTTP/WebSocket + frontend (canvas, inspector, telemetry, knowledge, governance)
- **T4** · Dogfooding & hardening

## 10. Langkah Terdekat

Ikuti `Next atomic action` pada `docs/PROGRESS.md`.

## 11. Log Penting & Evaluasi Rencana (append-only, otomatis)

Bukan acuan kerja rutin AI. Digunakan user untuk memantau kesesuaian rencana,
kendala, penanganan, dan improvement.

| Tanggal / Ref | Tahap & Status | Rencana vs Aktual | Kendala | Penanganan | Improvement yang Dapat Dilakukan |
|---|---|---|---|---|---|
