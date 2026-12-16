# @solva/db

Schema, migration, RLS, dan fixture sintetis untuk Solva.

## Isi

| Path | Isi |
|---|---|
| `src/schema/*.ts` | 30 tabel Drizzle, dipecah per domain |
| `src/client.ts`, `src/env.ts`, `src/index.ts` | Koneksi PostgreSQL + pembacaan env |
| `src/tenant-context.ts` | Helper konteks tenant (`withTenantContext`, `withoutTenantContext`, `currentTenantContext`) — R0-08 |
| `src/seed.ts`, `src/seed-cli.ts` | Seeder data sintetis + CLI-nya — R0-22 |
| `src/uuid.ts` | `uuidv7` dan `stableUuid` untuk id fixture deterministik — R0-22 |
| `migrations/0001_tenancy_core.sql` | Migration 0001 — DDL + trigger + RLS + resolver |
| `scripts/bootstrap-roles.sql` | Membuat role `app_rw`, `solva_resolver`, `app_auth` (B2b) |
| `scripts/schema-lint.mjs` | Schema lint L-1…L-10 + S1…S4 (R0-07) |
| `tests/` | Uji negatif DB, uji RLS, uji konteks tenant, fixture pelanggaran lint |

## Menjalankan

```bash
# 0. Bootstrap role database — WAJIB sekali per database, sebelum migration.
#    Migration 0001 hanya MERUJUK app_rw; ia tidak membuatnya.
psql -v ON_ERROR_STOP=1 -f scripts/bootstrap-roles.sql

# 1. Terapkan migration (role migrasi privileged, bukan role aplikasi)
psql -v ON_ERROR_STOP=1 -f migrations/0001_tenancy_core.sql

# 2. Schema lint — dipanggil langsung sebagai skrip Node
DATABASE_URL=postgres://... node scripts/schema-lint.mjs
DATABASE_URL=postgres://... node scripts/schema-lint.mjs --json   # untuk CI

# 3. Uji negatif DB + uji RLS (butuh role NON-superuser; superuser melewati RLS)
psql -v ON_ERROR_STOP=1 -d <db> -f tests/0001_grants.sql
psql -v ON_ERROR_STOP=1 -d <db> -f tests/0001_negative.sql
psql -v ON_ERROR_STOP=1 -d <db> -f tests/0001_rls.sql

# 4. Uji konteks tenant (R0-08) — butuh role NON-superuser
DATABASE_URL=postgres://app_rw:...@127.0.0.1:5432/solva_test node --test tests/tenant-context.test.mjs

# 5. Seed data sintetis (R0-22) — WAJIB role migrasi/owner, bukan app_rw
DATABASE_URL=postgres://... node --import tsx src/seed-cli.ts
```

Script `package.json` yang tersedia: `build`, `typecheck`, `lint`, `db:generate`,
`db:check`, `db:migrate`, `clean`.

## Seed data sintetis (R0-22)

`src/seed.ts` mengekspor `seedFixtures(tx)` dan `FIXTURES`; `src/seed-cli.ts`
adalah pembungkus CLI-nya. Semua id deterministik (`stableUuid`) dan setiap
insert memakai `ON CONFLICT (id) DO NOTHING`, jadi seeder **idempotent**:
menjalankan dua kali tidak menambah baris dan tidak menimpa data yang sudah ada.

`DO NOTHING` dan bukan `DO UPDATE` disengaja: fixture adalah baseline. Bila
seseorang mengubah data lewat aplikasi, seeder tidak boleh menimpanya
diam-diam — itu akan menyembunyikan bug.

Seeder **wajib** dijalankan sebagai role migrasi/owner. `app_rw` akan ditolak
RLS FORCE saat menyisipkan baris lintas tenant — itu perilaku yang benar, bukan
bug. Seeder tetap menyetel `app.tenant_id` per kelompok baris, sehingga ia
sekaligus membuktikan policy migration 0001 bisa dipakai jalur tulis normal.

## Konteks tenant (R0-08)

RLS di migration 0001 membaca dua variabel sesi: `app.tenant_id` (wajib untuk
query tenant-scoped) dan `app.company_id` (opsional; kosong = semua company
dalam tenant). `src/tenant-context.ts` menegakkan kontraknya:

```ts
import { withTenantContext } from '@solva/db/tenant-context';

const rows = await withTenantContext(pool, { tenantId, companyId }, (tx) =>
  tx.query('SELECT id, display_name FROM companies'),
);
```

- Konteks **hanya** di-set di dalam transaksi dengan `set_config(..., true)`
  (`SET LOCAL`). Di luar transaksi nilainya bocor ke koneksi berikutnya dari
  pool — kebocoran lintas tenant yang paling mudah terjadi.
- Konteks **selalu** di-reset saat transaksi selesai, termasuk saat callback
  melempar error.
- Tanpa konteks, RLS **fail-closed**: 0 baris, bukan error.
- `companyId` **tidak** divalidasi milik tenant di sini — RLS-lah yang menolak.
  Menambah pemeriksaan aplikasi akan menciptakan jalur kedua yang bisa berbeda
  dari policy.

`withoutTenantContext` ada untuk jalur platform (provisioning, resolver domain,
job lintas tenant). Ia **tidak** melewati RLS — query ke tabel tenant-scoped
tetap 0 baris. Fungsinya membuat niat "tanpa konteks" eksplisit dan bisa dicari
di code review.

## Tiga role database

| Role | Sifat | Dipakai untuk |
|---|---|---|
| role migrasi | pemilik tabel, privileged | migration, seed |
| `app_rw` | **tanpa** BYPASSRLS, bukan pemilik tabel | seluruh koneksi aplikasi |
| `solva_resolver` | `NOLOGIN BYPASSRLS`, hanya pemilik fungsi | `resolve_storefront_by_host` |
| `app_auth` | LOGIN, tanpa BYPASSRLS | verifikasi kredensial (R1) |

Role-role ini **tidak dibuat oleh migration**. Jalankan
`scripts/bootstrap-roles.sql` sekali per database sebelum migration 0001.
Migration hanya memberi grant bila role sudah ada (`IF EXISTS (SELECT 1 FROM
pg_roles ...)`), jadi database bersih tanpa bootstrap tetap bisa menerapkan
migration — hanya tanpa role aplikasi.

Password tidak ada di repo. Set lewat secret manager / CI:

```sql
ALTER ROLE app_rw WITH PASSWORD :'app_rw_password';
```

### Hak akses `app_rw`

| Objek | Hak |
|---|---|
| semua tabel | `SELECT` (RLS menyaring baris pada tabel tenant-scoped) |
| tabel non-platform, non-sensitif | `INSERT, UPDATE, DELETE` |
| `platform_roles`, `platform_role_assignments`, `permissions`, `plans`, `module_definitions`, `config_parameter_definitions` | **`SELECT` saja** — tabel platform tanpa RLS; tulis = eskalasi privilege |
| `user_credentials`, `mfa_recovery_codes` | **tidak ada akses** — berisi `password_hash` / `code_hash`, tanpa RLS |
| `tenants`, `users` | **`SELECT` saja** — N1/N2: hak tulis dicabut eksplisit |
| `tenant_entitlements` | **`SELECT` saja** — B3: batas paket = keputusan billing/platform |

`users` sengaja global: satu identitas per `email_normalized` lintas tenant,
tanpa `tenant_id`, tanpa RLS. `app_rw` karena itu bisa membaca baris user milik
tenant lain. Ini konsekuensi yang diterima secara sadar — identitas adalah
entitas platform, bukan milik tenant. Kode aplikasi wajib tidak mengekspos kolom
`users` lintas tenant ke pengguna; kontrolnya di lapisan aplikasi, bukan RLS.

Karena `app_rw` tidak bisa membaca `user_credentials` / `mfa_recovery_codes`,
verifikasi login dan MFA harus lewat `app_auth` atau fungsi `SECURITY DEFINER`
milik `solva_resolver`. Jangan mengembalikan grant SELECT penuh ke `app_rw`
untuk "membetulkan" login.

`SECURITY DEFINER` **tidak** melewati RLS. Karena itu resolver domain dimiliki
role `NOLOGIN BYPASSRLS` — tidak ada yang bisa login sebagai role itu, jadi ia
bukan jalur koneksi yang bisa lupa diaudit, melainkan properti owner fungsi.

### `solva_resolver` — batas yang mengikat

Penerimaan pola `NOLOGIN BYPASSRLS` sebagai owner fungsi bergantung pada tiga
syarat berikut (ADR-0034, amandemen 2026-12-12). Melanggarnya berarti keputusan
itu tidak lagi berlaku dan wajib ADR baru — bukan sekadar catatan review.

1. **`solva_resolver` memiliki tepat satu fungsi** — `resolve_storefront_by_host(text)`.
   Tidak ada fungsi lain yang boleh di-`OWNER TO solva_resolver`.
2. **Setiap `SECURITY DEFINER` tambahan wajib lewat ADR baru.** Menambah fungsi
   `SECURITY DEFINER` kedua bukan perubahan implementasi, melainkan perubahan
   keputusan: ia menambah satu badan kode yang berjalan dengan hak melewati RLS.
3. **Tidak boleh ada `GRANT solva_resolver TO <role apa pun>`.** `GRANT` role
   membuat penerimanya bisa `SET ROLE solva_resolver`, dan itu mengubah role
   owner fungsi menjadi **jalur koneksi** — persis yang ditolak. Satu `GRANT`
   saja membatalkan seluruh alasan penerimaan pola ini.

Ketiganya ditegakkan sebagai assertion lint yang gagal-tertutup (exit 1), bukan
peringatan:

| ID | Gagal bila | Query inti | Menegakkan |
|---|---|---|---|
| **S1** | ada baris `pg_auth_members` dengan `roleid = 'solva_resolver'::regrole` | `SELECT 1 FROM pg_auth_members WHERE roleid = 'solva_resolver'::regrole` | syarat 3 — tidak ada role lain yang boleh `SET ROLE` menjadi resolver |
| **S2** | `solva_resolver` tidak `rolcanlogin = false` **atau** tidak `rolbypassrls = true`; **atau** `app_rw` `rolbypassrls = true` | `SELECT rolname, rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname IN ('solva_resolver','app_rw')` | tabel "ditolak vs diterima" — resolver bukan jalur koneksi, `app_rw` tidak boleh melewati RLS |

Catatan implementasi:

- S1 memakai `pg_auth_members`, bukan `pg_roles`, karena `GRANT role TO role`
  tidak mengubah atribut apa pun di `pg_roles` — satu-satunya jejaknya adalah
  baris keanggotaan. `roleid` adalah role yang **diberikan**; `member` adalah
  yang menerima. Yang dilarang adalah `roleid = solva_resolver`.
- S2 harus gagal juga bila salah satu role **tidak ada** — role yang hilang
  bukan role yang patuh. Jangan menulis `WHERE rolname IN (...)` lalu
  menghitung baris tanpa membandingkan jumlahnya dengan 2.
- Keduanya adalah aturan **gagal-tertutup**: exit 1, bukan peringatan.

## Schema lint

`node scripts/schema-lint.mjs` membaca katalog PostgreSQL dan gagal (exit 1) bila:

| Aturan | Kondisi |
|---|---|
| L-1 | tabel bisnis tanpa `tenant_id` |
| L-2 | tabel transaksi tanpa `company_id` |
| L-3 | FK ke tabel company-scoped tidak komposit |
| L-4 | tabel dengan `company_id` nullable tanpa FK terpisah `tenant_id` → `tenants(id)` |
| L-5 | kolom `quantity*` di `inventory_cost_balances` |
| L-6 | kolom float/double/real untuk uang atau quantity |
| L-7 | tabel company-scoped tanpa `UNIQUE (tenant_id, company_id, id)` |
| L-8 | tabel tanpa `tenant_id` yang tidak ada di allowlist eksplisit |
| L-9 | tabel ber-`tenant_id` tanpa RLS aktif |
| L-10 | tabel bisnis daftar tertutup (A-1) tanpa `created_by uuid NOT NULL`, atau tabel pengecualian eksplisit yang memakai `created_by` |
| A-1 | tabel append-only tanpa trigger penjaga |
| A-2 | tabel ber-RLS tanpa FORCE atau tanpa policy |
| C-1 | kolom `status` tanpa `CHECK (status IN (...))` |
| P-1 | PK bukan `uuid` (kecuali ledger berurutan) |
| S1 | ada role yang menjadi anggota `solva_resolver` (`pg_auth_members`) |
| S2 | `solva_resolver` bukan `NOLOGIN BYPASSRLS`, atau `app_rw` `BYPASSRLS` |
| S3 | `app_rw` memegang hak tulis pada `tenants` / `users` |
| **S4** | **tabel yang writable oleh `app_rw` tidak punya `tenant_id` + RLS (aktif + FORCE + policy), dan tidak ada di `WRITABLE_WITHOUT_TENANT_ALLOWED`** |

L-1…L-10 mengikuti penomoran kanonik `docs/contracts/r0/06-checklist-dor.md` §5 (ADR-0040).
A-1/A-2/C-1/P-1 adalah aturan tambahan di luar L-1…L-10 dan tidak boleh dipakai untuk
mengklaim kontrak. S1…S3 dari ADR-0034 (amandemen 2026-12-12).

**L-10 ditegakkan** — daftar tertutup 13 tabel dan daftar pengecualian eksplisit
diambil literal dari `12-amandemen-pasca-n15.md` A-1 (bukan pola nama). Kolom
`created_by` ditambahkan oleh migrasi `0005_created_by.sql` (forward-only; `0001`
tidak diubah).

**S4 bersifat universal.** Ia tidak lagi hanya memeriksa tabel platform: setiap
tabel yang `app_rw` bisa tulis wajib tenant-scoped dan ber-RLS, atau terdaftar
eksplisit di `WRITABLE_WITHOUT_TENANT_ALLOWED` beserta alasannya. Daftar itu
sekarang **kosong** — tidak ada tabel writable yang sah tanpa `tenant_id` + RLS.
Ini menutup kelas risiko "tabel baru mewarisi hak tulis tanpa RLS": tabel baru
yang lupa diberi `tenant_id`/RLS akan menggagalkan lint, bukan lolos diam-diam.

## Guardrail 12.7

Semua data uji sintetis: domain `.test`, email `@example.test`, nama "Demo …".
Tidak ada data pelanggan nyata, tidak ada secret, tidak ada akses produksi.
