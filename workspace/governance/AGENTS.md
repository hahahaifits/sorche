# AGENTS: Global Rules

Profil proyek: **Library / alat / CLI** — Varian A (berlapis).
Berlaku sebagai static prefix untuk semua node dengan scope `global` atau `node`.
Aturan mengikat yang bersifat teknis (path lock, `frozen_public_api`, `gate_cmd`)
dibaca dari `workspace/flows/flow.json`, bukan dari `ROADMAP.md`.

## 1. Ringkasan & Batas Lingkup

- Kerjakan hanya bagian berstatus `=ACT` di
  `workspace/governance/docs/PROGRESS.md` beserta `Next atomic action`.
- `ROADMAP.md` adalah dokumen eksternal milik user; jangan dijadikan acuan kerja
  dan jangan dibaca rutin.
- File terlindungi: seluruh isi `tests/` tidak boleh diubah oleh Executor.
  Perubahan test hanya oleh peran `tester` dan wajib melewati Gate.

## 2. Arah Dependensi

- Ikuti `module_groups` di `flow.json`; dependensi hanya boleh searah layer.
- Modul dengan `frozen_public_api: true` tidak boleh berubah signature publik
  tanpa persetujuan manusia.
- Dilarang melintasi `external_gates` secara langsung; ajukan extension request
  lewat `queue-dispatcher.ts`.

## 3. Cara Kerja & Bahasa

- Ikuti konvensi kode dan bahasa yang sudah ada di sekitarnya.
- Jangan menduplikasi fungsi yang sudah ada di registry; ajukan penyesuaian
  parameter lewat extension request.

## 4. Knowledge & Reuse

- Baca hanya registry rumpun aktif dan maksimal 1–2 error `active` yang
  disuntikkan; jangan menyisir seluruh repo.
- Jangan memasukkan `events.jsonl` atau raw trace SQLite ke keputusan kode.

## 5. Perintah Verifikasi

- Jalankan gate yang didefinisikan pada `gate_cmd`/flow sebelum menyatakan
  selesai. Gate harus lulus (exit code 0) dan `tests/` utuh.

## 6. Batas Gagal & Eskalasi

- Maksimal **2 kali percobaan** per kegagalan gate; bila tetap gagal, hentikan
  dan tuliskan temuan serta langkah eskalasi pada Catatan sesi.

## 7. Output

- Laporkan ringkas: file berubah, hasil gate, dan satu langkah atomik berikutnya.
