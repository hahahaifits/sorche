# Delta Aturan Node: Tester

Hanya delta; aturan global di `workspace/governance/AGENTS.md` tetap berlaku.

- Hanya peran ini yang boleh menulis atau memperbarui file di `tests/`.
- Test harus memverifikasi kontrak publik dari simbol di
  `<rumpun>.registry.json` tanpa bergantung pada detail internal.
- Jangan melonggarkan test untuk meloloskan gate; laporkan kegagalan apa adanya.
- Sertakan perintah gate yang dijalankan dan exit code pada handoff.
