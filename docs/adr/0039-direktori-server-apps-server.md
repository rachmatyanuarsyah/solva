# ADR-0039: Direktori server bernama `apps/server`, bukan `apps/api`

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0039

## Status
**Diterima (2026-12-13).** Disahkan Principal Architect pada N01. Menutup pertanyaan terbuka yang ditinggalkan R0-03/R0-05 (`packages/config/workspace-roots.mjs`: "keputusan rename milik Principal Architect dan belum diambil") dan menjadi dasar arsitektur bagi PR #37.

## Konteks

`docs/architecture.md` §7.3 dan `docs/deployment.md` §13.3.2/§13.3.4 menamai `apps/server`. Repo hasil scaffold R0-03 memakai `apps/api`. Dua nama untuk satu app berarti setiap dokumen, skrip, dan runbook harus diingat mana yang berlaku — dan `scripts/check-workspace-roots.mjs` sudah menangkap satu `COPY apps/api/...` yang akan patah saat rename.

Nama `api` juga ambigu: repo sudah punya `api/openapi.yaml` (kontrak REST publik), sementara ADR-006 menetapkan tRPC internal + REST publik hidup di satu app yang sama.

## Keputusan

Direktori server bernama **`apps/server`**. Nama paket `@solva/server`. Nama direktori hanya ditulis di **satu** tempat — `packages/config/workspace-roots.mjs` — dan dibaca oleh `Makefile`, `docker-compose.yml`, `deploy/Dockerfile.server`, dan `.github/workflows/ci.yml`.

## Alternatif yang ditolak

- **Tetap `apps/api` dan mengubah blueprint §7.3.** Ditolak: blueprint adalah sumber kebenaran; mengubahnya untuk menyesuaikan scaffold adalah pola yang dilarang kontrak R0 (kontrak menyesuaikan kode).
- **Dua direktori (`apps/api` sebagai alias/re-export `apps/server`).** Ditolak: menciptakan dua pintu masuk ke kode yang sama; keduanya akan berbeda dalam hitungan minggu.

## Konsekuensi

- Rename adalah operasi mekanis: satu `git mv`, satu baris `workspace-roots.mjs`, satu baris compose, satu build arg Dockerfile, importer `pnpm-lock.yaml`, dan teks di README/`.env.example`.
- `scripts/check-workspace-roots.mjs` menjadi penjaga: setelah rename, penulisan harfiah `apps/api` di skrip/konfigurasi gagal di `make check` dan job `lint`.
- Rename menyentuh CI/deployment → wajib review manusia (AGENTS.md §6) dan CI harus dijalankan ulang pada SHA hasil rebase, bukan SHA lama.

## Rujukan

`docs/architecture.md` §7.3 · `docs/deployment.md` §13.3.2, §13.3.4 · ADR-006 · PR #37
