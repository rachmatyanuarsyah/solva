# Verifikasi Kontrak R0-01

> Bukti bahwa kontrak ini **bisa dikompilasi dan ditegakkan database**, bukan hanya dokumen.
> Dijalankan: 2026-12-11 · PostgreSQL 15.20 · drizzle-orm 0.45.4 · drizzle-kit terbaru · TypeScript 5 `strict`.
> Lingkungan: sandbox, data sintetis, tanpa secret, tanpa akses production (12.7).

## 1. Apa yang diuji dan apa yang TIDAK

| Diuji | Hasil |
|---|---|
| Draft Drizzle lolos `tsc --strict` | ✅ 0 error |
| Draft Drizzle bisa digenerate jadi SQL oleh `drizzle-kit` | ✅ 29 tabel |
| SQL bisa diterapkan ke PostgreSQL 15 nyata | ✅ 29 tabel terpasang |
| FK komposit menolak referensi lintas company | ✅ ditolak DB |
| Unique global domain | ✅ ditolak DB |
| FK ke registry modul/parameter | ✅ ditolak DB |
| CHECK audiens session | ✅ ditolak DB |
| Unique idempotency | ✅ ditolak DB |
| RLS mengisolasi tenant (role non-superuser) | ✅ 6/6 uji |
| **Trigger append-only & fiscal-year lock** | ❌ **belum ada** — lihat §5 |
| **Procedure tRPC** | ❌ belum ada kode — kontrak saja |
| **Provisioning idempotent** | ❌ belum ada kode — kontrak saja |

## 2. Kompilasi

```bash
npx tsc -p tsconfig.json     # strict: true, noEmit
# → exit 0, tanpa error
```

Dua error ditemukan dan diperbaiki saat verifikasi:

```
schema.ts(710,8): error TS2339: Property 'nullsNotDistinct' does not exist on type 'IndexBuilder'.
schema.ts(746,8): error TS2339: Property 'nullsNotDistinct' does not exist on type 'IndexBuilder'.
```

**Penyebab:** `nullsNotDistinct()` hanya tersedia pada `unique()`, bukan `uniqueIndex()`. Draft diperbaiki; ini contoh nyata mengapa draft perlu dikompilasi, bukan hanya ditulis.

## 3. Generate & terapkan SQL

```bash
npx drizzle-kit generate --name=r0_contract
# → out/0000_r0_contract.sql

psql -d solva_r0 -v ON_ERROR_STOP=1 -f out/0000_r0_contract.sql
# → 29 tabel
```

Satu `NOTICE` (bukan error): nama constraint `config_parameters_parameter_key_config_parameter_definitions_parameter_key_fk` dipotong PostgreSQL menjadi 63 karakter. **Tindakan untuk R0-06:** beri nama constraint eksplisit (`config_parameters_parameter_key_fk`) supaya tidak bergantung pada pemotongan otomatis.

## 4. Uji negatif di level database

Seed: 2 tenant (A, B), 2 company, 2 channel, 2 storefront.

| Uji | Perintah | Hasil |
|---|---|---|
| INV-02 — domain tenant A menunjuk storefront tenant B | `INSERT storefront_domains (tenant A, company A, storefront B)` | ✅ `violates foreign key constraint "storefront_domains_storefront_fk"` |
| INV-02b — domain sah | `INSERT storefront_domains (tenant A, company A, storefront A)` | ✅ `INSERT 0 1` |
| INV-03 — domain unik global | tenant B mengklaim `a.example.com` | ✅ `duplicate key value violates unique constraint "storefront_domains_domain_uq"` |
| INV-05 — modul tak terdaftar | `module_key='ghost.module'` | ✅ `violates foreign key constraint ... module_definitions` |
| INV-06 — parameter tak terdaftar | `parameter_key='ghost.param'` | ✅ `violates foreign key constraint ... config_parameter_definitions` |
| INV-10 — session PLATFORM dengan tenant | `audience='PLATFORM', tenant_id=<A>` | ✅ `violates check constraint "sessions_platform_scope_ck"` |
| INV-07 — idempotency unik | dua insert `(tenant A, payment.recordReceipt, key)` | ✅ `duplicate key value violates unique constraint "idempotency_records_uq"` |

**Yang dibuktikan:** isolasi company tidak bergantung pada kode aplikasi. Bahkan `INSERT` mentah lewat `psql` ditolak database. Ini yang membuat kriteria [K] "FK komposit menolak gudang company lain di level database" bisa dipenuhi.

## 5. Celah yang ditemukan (jujur)

| Celah | Bukti | Ditutup oleh |
|---|---|---|
| `audit_logs` bisa di-`UPDATE` | `UPDATE audit_logs SET action='tampered'` → `UPDATE 1` | Trigger `audit_logs_append_only` — **R0-06** |
| `companies.fiscal_year_start_month` bisa diubah setelah dikunci | `UPDATE companies SET fiscal_year_start_month=7` → `UPDATE 1` | Trigger `companies_fiscal_year_lock` — **R0-06** |
| `module_settings` menerima `company_id NULL` untuk modul company-scoped | Belum diuji; butuh seed `module_definitions` | Trigger `module_settings_scope_guard` — **R0-06** |

Ketiga celah **diharapkan**: Drizzle tidak memodelkan trigger, jadi trigger adalah migration SQL terpisah. Yang penting: celah ini tercatat, bukan tersembunyi. R0-17 harus menguji ketiganya setelah R0-06.

## 6. RLS — temuan yang mengubah kontrak

Pola naif yang saya tulis pertama kali:

```sql
USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
```

**Gagal** pada uji R6:

```
ERROR: invalid input syntax for type uuid: ""
```

**Penyebab:** setelah `SET LOCAL` berakhir (transaksi selesai, connection kembali ke pool), `current_setting('app.tenant_id', true)` mengembalikan **string kosong**, bukan NULL. Cast `''::uuid` melempar error.

**Perbaikan** (sekarang menjadi bentuk wajib di kontrak):

```sql
USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
```

Hasil setelah perbaikan, diuji sebagai role non-superuser `app_rw`:

| Uji | Harapan | Hasil |
|---|---|---|
| Tenant A membaca `companies` | 1 baris (PT A) | ✅ `PT A` |
| Tenant B membaca `companies` | 1 baris (PT B) | ✅ `PT B` |
| Tenant A `INSERT` company tenant B | ditolak | ✅ `new row violates row-level security policy` |
| Tenant A + `company_id` PT B → `storefronts` | 0 baris | ✅ `0` |
| Tenant A + `company_id` PT A → `storefronts` | 1 baris | ✅ `1` |
| Tanpa `SET LOCAL` → `companies` | 0 baris, tanpa error | ✅ `0` |

**Mengapa ini penting:** tanpa `nullif`, setiap query yang lupa membungkus transaksi menghasilkan error 500. Developer yang menemui itu akan cenderung menghapus policy — dan isolasi hilang. `nullif` membuat kegagalan menjadi **fail-closed** (0 baris), bukan error yang menggoda untuk dimatikan.

**Catatan metodologis:** uji RLS dengan role superuser **tidak membuktikan apa pun** — superuser melewati RLS. Semua uji di atas memakai `app_rw` non-superuser. R0-17 wajib memakai role non-superuser juga.

## 7. Yang belum bisa diverifikasi di R0-01

1. **Idempotensi provisioning** — butuh kode R0-15. Kontraknya ada (`03-kontrak-trpc.md` §5.1), buktinya belum.
2. **Urutan pemeriksaan konteks** — butuh middleware R0-11.
3. **Recovery code memulihkan login** — butuh R0-09.
4. **Schema lint** — butuh R0-07. Aturan L-1…L-9 sudah dirumuskan; alatnya belum ada.
5. **Performa** — NFR-001/002 belum bisa diuji tanpa endpoint.

## 8. Cara mereproduksi

```bash
# 1. Typecheck
npm i typescript drizzle-orm@latest
npx tsc --strict --noEmit schema.ts

# 2. Generate SQL
npm i drizzle-kit@latest
npx drizzle-kit generate --name=r0_contract

# 3. Terapkan
createdb solva_r0
sed 's/--> statement-breakpoint//' out/0000_r0_contract.sql | psql -d solva_r0 -v ON_ERROR_STOP=1

# 4. Uji negatif: lihat §4 (skrip seed + insert)
# 5. Uji RLS: buat role non-superuser, ENABLE + FORCE RLS, lalu SET LOCAL
```

Semua langkah di atas dijalankan di sandbox dengan data sintetis. Tidak ada kredensial, tidak ada data customer nyata.

---

## 9. Verifikasi revisi (2026-12-11, setelah review Backend Architect)

Revisi menutup B1–B3 dan M1–M3. Semua uji di bawah dijalankan pada **database baru** (`dropdb && createdb`), bukan database yang sudah terpakai — supaya tidak ada noise "already exists" yang menyamarkan hasil.

### 9.1 Kompilasi & generate

| Langkah | Hasil |
|---|---|
| `tsc --strict --noEmit` | **0 error** |
| `drizzle-kit generate` | **30 tabel** (29 + `permissions`) |
| Terapkan ke PostgreSQL 15.20 | **exit 0**, 30 tabel di `public` |

### 9.2 Uji negatif — hasil run bersih

| ID | Uji | Hasil | Bukti |
|---|---|---|---|
| **S-01** | Dua assignment `TENANT` identik | **DITOLAK** | `duplicate key value violates unique constraint "role_assignments_active_uq"` — `Key (tenant_id, company_id, user_id, role_id, scope_type, branch_id, warehouse_id)=(…b1, null, …d1, …e1, TENANT, null, null) already exists` |
| **S-02** | Setelah satu dicabut, insert baru | **DITERIMA** | `UPDATE 1` + `INSERT 0 1` — index partial bekerja |
| **S-03** | `platform.tenant.provision` ke role tenant | **DITOLAK** | `permission platform.tenant.provision bersifat platform-only dan tidak sah di role tenant` (trigger `role_permissions_platform_guard`) |
| **S-04** | `permission_key` tidak terdaftar | **DITOLAK** | `violates foreign key constraint "role_permissions_permission_key_permissions_key_fk"` — `Key (permission_key)=(ghost.permission) is not present in table "permissions"` |
| **S-04b** | Permission sah | **DITERIMA** | `INSERT 0 1` |
| **S-05** | Scope `BRANCH` menunjuk cabang company lain | **DITOLAK** | `violates foreign key constraint "role_assignments_branch_fk"` — `Key (tenant_id, company_id, branch_id)=(…b1, …c1, …f2) is not present in table "branches"` |
| **S-05b** | Scope `BRANCH` cabang sendiri | **DITERIMA** | `INSERT 0 1` |
| **S-05c** | Scope `BRANCH` tanpa `branch_id` | **DITOLAK** | `violates check constraint "role_assignments_branch_ck"` |
| **S-06** | Resolver host tak dikenal | **0 baris** | — |
| **S-07** | Resolver host `ACTIVE` | **1 baris** | empat kolom, tidak ada `SELECT *` |
| **S-08** | `UPDATE audit_logs` | **BERHASIL (celah)** | `action` berubah menjadi `tampered` — trigger append-only **belum ada**, wajib R0-06 |

S-08 sengaja dijalankan untuk membuktikan celahnya masih terbuka. Ini bukan regresi: trigger append-only memang di luar lingkup R0-01 dan sudah tercatat di §5.

### 9.3 Pemeriksaan silang katalog permission (B2)

Diperiksa secara programatik dari `05-matriks-permission.md`:

| Pemeriksaan | Hasil |
|---|---|
| Key di §3.2 yang tidak ada di §2 | **0** |
| Key di §5 yang tidak ada di §2 | **0** |
| Wildcard `platform.*` sebagai entri katalog | **0** (hanya tersisa di kalimat aturan yang melarangnya) |
| Notasi singkat (`a.b` / `.c`) di §2 | **0** |
| 14 key yang disebut reviewer | **semua ada di §2** |

### 9.4 Yang masih belum diverifikasi

- Trigger append-only, scope guard, fiscal-year lock — **belum ada**, R0-06.
- RLS diuji ulang pada revisi ini? **Tidak** — tidak ada perubahan pada policy; hasil 6/6 di §6 tetap berlaku.
- `SECURITY DEFINER` diuji sebagai role non-superuser? **Belum** — S-06/S-07 dijalankan sebagai `postgres`. R0-17 wajib mengulang sebagai `app_rw`.
