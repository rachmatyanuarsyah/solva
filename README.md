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

Cara terpendek (semua target `make` berjalan di depan, tanpa `&`):

```bash
corepack enable && corepack prepare --activate
pnpm install --frozen-lockfile
cp .env.example .env          # jangan pernah commit .env
make up                       # PostgreSQL 15 + Redis + Caddy
pnpm build
make dev                      # api :3000 + web :5173
make health                   # GET /health -> 200
```

`make help` menampilkan semua target. Runbook lengkap (swap 2 GB, batas memori,
Caddy, nama folder server `apps/server`) ada di
[`docs/deployment.md`](docs/deployment.md) §13.3.

### Tanpa `make`

```bash
pnpm install --frozen-lockfile
cp .env.example .env
docker compose up -d postgres redis caddy
pnpm build
pnpm dev
```

Isi `MFA_SECRET_KEY` di `.env` (perintahnya ada di berkas itu): tanpa kunci ini Owner tidak dapat
mendaftarkan MFA, sehingga tidak dapat bekerja di admin (ADR-0049).

`.env` **wajib ada** sebelum menjalankan server. `pnpm --filter @solva/server start`
memuatnya lewat `node --env-file=../../.env`, dan Node berhenti dengan
`node: ../../.env: not found` bila berkas itu belum disalin. Ini disengaja:
lebih baik gagal lantang daripada diam-diam memakai port/database default.

### Server API

```bash
pnpm --filter @solva/server start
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

**Dev server web bind ke `0.0.0.0`, bukan loopback.** Ini wajib bila Anda
memakai `make up` + Caddy: Caddy berjalan di container dan menjangkau host
lewat gateway bridge (`host.docker.internal`), bukan `127.0.0.1`, sehingga dev
server yang hanya listen di loopback membuat semua path non-`/api` di
`http://localhost:8080` berakhir **502**. Konsekuensinya dev server juga
terbuka di LAN mesin Anda. Bila Anda tidak memakai Caddy dan ingin loopback
saja, jalankan dengan `WEB_HOST=127.0.0.1 pnpm --filter @solva/web dev`.

### Database

`make up` menyalakan PostgreSQL 15 di `127.0.0.1:5432` (user/db `solva`,
kredensial dari `.env`). Port sengaja di-bind ke loopback saja.

**Belum ada migration.** `make migrate` sengaja gagal dengan pesan jelas: schema
R0 dimiliki R0-06 (Data Engineer). Tidak ada schema karangan di sini.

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
| `make up`           | PostgreSQL 15 + Redis + Caddy (blueprint §13.3)              |
| `make dev`          | Server + web di terminal ini (tanpa background)              |
| `make health`       | `GET /health` pada server lokal, gagal bila bukan 200        |
| `make check`        | Nama folder server konsisten di semua tempat                 |
| `make swap`         | Buat swap 2 GB (sekali per droplet, butuh sudo)              |
| `pnpm install`      | Pasang seluruh workspace                                     |
| `pnpm build`        | Build semua paket & aplikasi (Turbo, urut dependensi)        |
| `pnpm typecheck`    | `tsc --noEmit` di semua paket                                |
| `pnpm test`         | Test di semua paket yang punya script `test`                 |
| `pnpm lint`         | ESLint di semua paket (`--max-warnings=0`)                   |
| `pnpm format`       | Prettier `--write`                                           |
| `pnpm format:check` | Prettier `--check` (seluruh repo, termasuk docs)             |
| `pnpm format:check:code` | Prettier `--check` hanya kode (yang dipakai CI)         |
| `pnpm clean`        | Hapus `dist/` dan cache Turbo                                |

Semua perintah berjalan di depan (tidak ada background process, tidak ada `&`).

## CI

`.github/workflows/ci.yml` berjalan pada `pull_request` dan `push` ke `main`.
Job: `lockfile`, `lint`, `typecheck`, `test`, `build`, `e2e-health`, dan `ci`
(gerbang akhir). Branch protection tidak bisa diaktifkan pada repo privat akun
Free, jadi CI ini satu-satunya penegak otomatis — karena itu setiap gerbang
diuji juga dengan kasus negatif (lihat PR R0-04).

`pnpm install` di CI memakai `--frozen-lockfile`; cache store pnpm di-key oleh
hash `pnpm-lock.yaml`, jadi lockfile berubah berarti cache baru.

## Struktur

```
apps/server       Server Solva — HTTP + tRPC (blueprint §7.3)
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
