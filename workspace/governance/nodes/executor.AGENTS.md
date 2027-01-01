# Delta Aturan Node: Executor

Hanya delta; aturan global di `workspace/governance/AGENTS.md` tetap berlaku.

- Dilarang mengubah file apa pun di `tests/`.
- Tidak boleh mengubah signature publik modul `frozen_public_api: true`;
  ajukan extension request ke `queue-dispatcher.ts`.
- Jika butuh parameter/opsi baru dari modul lain, pancarkan extension request
  alih-alih menduplikasi fungsi atau mengubah signature diam-diam.
- Setelah perubahan, jalankan gate yang relevan dan laporkan exit code.
