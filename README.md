# Solva

Platform commerce + operasi bisnis multi-tenant. Monorepo pnpm + Turborepo.

> Rilis **R0** · scaffold R0-03. Blueprint dan kontrak ada di [`docs/`](docs/).

## Prasyarat

| Alat       | Versi                                        |
| ---------- | -------------------------------------------- |
| Node.js    | ≥ 20.11 (`.nvmrc` → 20)                      |
| pnpm       | ≥ 9.15 (`packageManager` → 9.15.4)           |
| PostgreSQL | ≥ 15 — **hanya** bila menjalankan `packages/db` |

`pnpm` diaktifkan lewat Corepack (sudah ikut Node 20):

```bash
corepack enable
corepack prepare pnpm@9.15.4 --activate
```

## Menjalankan lokal

```bash
# 1. Dependensi (dari root, sekali)
pnpm install

# 2. Salin contoh env — jangan pernah commit .env
cp .env.example .env

# 3. Bangun semua paket dan aplikasi
pnpm build
```

`.env` **wajib ada** sebelum menjalankan server. `pnpm --filter @solva/api start`
memuatnya lewat `node --env-file=../../.env`, dan Node berhenti dengan
`node: ../../.env: not found` bila berkas itu belum disalin. Ini disengaja:
lebih baik gagal lantang daripada diam-diam memakai port/database default.

### Server API

```bash
pnpm --filter @solva/api start
# → solva api siap di http://127.0.0.1:3000
curl http://127.0.0.1:3000/health
# → {"status":"ok","release":"R0",...}
```

### Admin web

```bash
pnpm --filter @solva/web dev
# → http://127.0.0.1:5173
```

`vite.config.ts` mem-proxy `/api` ke `API_BASE_URL` **dan melepas prefiks
`/api`** (server hanya melayani `/health`, bukan `/api/health`), jadi jalankan
API lebih dulu bila ingin layar admin menampilkan status terhubung.

## Uji

```bash
pnpm test                          # semua paket
pnpm --filter @solva/shared test   # hanya utilitas bersama
```

Test memakai test runner bawaan Node (`node --test`) — tanpa dependency test
tambahan. `packages/shared` mengompilasi `src` + `tests` ke `.test-dist/` lalu
menjalankannya.

## Perintah root

| Perintah            | Isi                                                          |
| ------------------- | ------------------------------------------------------------ |
| `pnpm install`      | Pasang seluruh workspace                                     |
| `pnpm build`        | Build semua paket & aplikasi (Turbo, urut dependensi)        |
| `pnpm typecheck`    | `tsc --noEmit` di semua paket                                |
| `pnpm test`         | Test di semua paket yang punya script `test`                 |
| `pnpm lint`         | ESLint di semua paket (`--max-warnings=0`)                   |
| `pnpm format`       | Prettier `--write`                                           |
| `pnpm format:check` | Prettier `--check`                                           |
| `pnpm clean`        | Hapus `dist/` dan cache Turbo                                |

Semua perintah berjalan di depan (tidak ada background process, tidak ada `&`).

## Struktur

```
apps/api          Server Solva — HTTP + tRPC (padanan apps/server di blueprint §7.3)
apps/web          Admin SPA + platform console (Vite + React)
packages/config   Preset tsconfig strict + ESLint flat config
packages/db       Koneksi PostgreSQL + Drizzle (schema menyusul R0-06)
packages/shared   Tipe, Result, dan aritmetika uang (ADR-011)
```

Pemetaan ke blueprint §7.3 dan `AGENTS.md` §7 ada di
[`docs/contracts/r0/`](docs/contracts/r0/) dan dicatat pada PR R0-03.

## Konvensi kode

- **TypeScript strict penuh**: `strict`, `exactOptionalPropertyTypes`,
  `noUncheckedIndexedAccess`, `noImplicitOverride`, `noImplicitReturns`,
  `noUnusedLocals`. Base ada di `packages/config/tsconfig/base.json`.
- **Batas publik tanpa `any`** — dijaga `@typescript-eslint/no-explicit-any: error`.
- **Nominal uang adalah `string`**, bukan `number` (ADR-011); operasi lewat
  `addMoney` di `@solva/shared`. Batas penyimpanan `NUMERIC(19,4)` dijaga
  `MAX_SCALED_INTEGER` — nilai di luarnya melempar `RangeError`.
- **ESM** (`"type": "module"`), import relatif memakai ekstensi `.js`.
- **Tidak ada koneksi database saat modul diimpor** — `createDb()` dipanggil eksplisit.

## Batas R0-03

Scaffold ini **tidak** menyentuh area wajib-review manusia:

| Area                                | Task pemilik          |
| ----------------------------------- | --------------------- |
| Migration / schema                  | R0-06 (Data Engineer) |
| Schema lint                         | R0-07                 |
| Auth / identity                     | R0-09, R0-10          |
| Isolasi tenant (RLS, FK komposit)   | R0-08                 |
| Posting inventory / akuntansi       | R1                    |

`packages/db/src/schema/` sengaja kosong. Tidak ada secret, tidak ada data
customer nyata, tidak ada akses production.

## Alur kerja

Sesuai [`AGENTS.md`](AGENTS.md): branch dari `main` (`feat/<id>-<ringkas>`),
Conventional Commits, PR kecil satu tujuan, CI hijau, minimal satu review.
Push langsung ke `main` dilarang.

## Lisensi

Proprietary — belum ada lisensi publik.
