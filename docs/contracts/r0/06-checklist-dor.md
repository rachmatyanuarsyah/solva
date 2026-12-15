# Checklist Definition of Ready 17.5 — Modul R0

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Turunan dari: 17.5 (DoR/DoD), 17.3 (kriteria [K] R0), 9.8 (schema lint), 3.1.1–3.1.2, 3.1.7.1.
> Status: **FINAL kecuali §4.3** (2026-12-13, N01). Setiap baris punya bukti (dokumen/berkas) atau alasan eksplisit mengapa belum. **§4.3 (kontrak `TaxCalculator`, FR-051) tetap DRAFT** — bentuk finalnya belum disetujui Akuntan; persetujuan itu milik N03, bukan N01. Register status: `10-status-kontrak.md`. Amandemen: `12-amandemen-pasca-n15.md`.

## 0. Cara membaca

DoR 17.5 punya 10 butir. Untuk setiap modul R0, tabel di bawah menyatakan: **✓** = tersedia dan bisa dirujuk, **◐** = tersedia sebagian (dengan catatan), **✗** = belum, dengan alasan.

Modul R0 (dari 17.2 dan matriks delegasi):

| Kode | Modul | FR | Task |
|---|---|---|---|
| M1 | Tenancy & Company | FR-001, FR-002 | R0-06, R0-15 |
| M2 | Identity & Session | FR-013, FR-014 | R0-09 |
| M3 | RBAC & Scope | FR-016, FR-020 | R0-10 |
| M4 | Konteks Server | FR-017 | R0-11 |
| M5 | Registry Modul | FR-006 | R0-13 |
| M6 | Registry Parameter | FR-007 | R0-13 |
| M7 | Outbox / Idempotency | — (7.7, 10.4) | R0-14 |
| M8 | Mesin Pajak Nol | FR-051 | R0-16 |
| M9 | Schema Lint | — (9.8) | R0-07 |

## 1. Matriks DoR

| Butir DoR 17.5 | M1 | M2 | M3 | M4 | M5 | M6 | M7 | M8 | M9 |
|---|---|---|---|---|---|---|---|---|---|
| 1. Problem statement & pemilik | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 2. FR/NFR & rilis | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 3. Domain model, state machine, invariant | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ |
| 4. Kontrak API & event | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | — |
| 5. Physical schema + constraint tenant/company | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ |
| 6. Matriks permission & audit | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| 7. Perilaku kegagalan/retry/rekonsiliasi | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 8. Acceptance test termasuk negatif | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 9. Layar (SCR) dengan semua state UI | ◐ | ✓ | ✓ | ✓ | ◐ | ◐ | — | — | — |
| 10. Parameter baru terdaftar di 3.3 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 11. Keputusan terbuka yang memblokir disahkan | ◐ | ◐ | ◐ | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ |

**Kesimpulan: R0 belum 100% DoR.** Tiga butir terbuka, semuanya teridentifikasi dan tidak ada yang ditebak:

- **Butir 3 & 4 untuk M8 (mesin pajak nol)** — `TaxCalculator` adalah interface tanpa tabel. Kontraknya ada di §4 di bawah, tetapi bentuk finalnya bergantung pada ADR-016 yang sudah diterima; yang belum adalah signature TypeScript-nya. Ini bisa diselesaikan R0-16 tanpa memblokir modul lain.
- **Butir 9 (layar)** — SCR-001/002/003 ada di R0-12, bukan di R0-01. Untuk M1/M5/M6 layar belum ditulis karena R0-12 belum mulai. Ini **bukan** blocker R0-01; ia blocker R0-12.
- **Butir 11 (keputusan terbuka)** — 17 temuan DEF-01…DEF-17 di §11. Sebagian sudah diputuskan di kontrak ini (dan dikunci di ADR R0-02); sebagian butuh keputusan PM/Owner.

## 2. Butir 1 — Problem statement & pemilik

| Modul | Problem statement | Pemilik artefak | PIC implementasi |
|---|---|---|---|
| M1 | Tanpa hierarki tenant→company yang ditegakkan database, isolasi hanya janji di kode | Principal Architect (`docs/data-model.md`) | Data Engineer (R0-06), Senior Developer (R0-15) |
| M2 | Tanpa session ber-audiens dan MFA, akun privileged adalah satu password dari seluruh data tenant | Principal Architect | Senior Developer (R0-09) |
| M3 | Tanpa RBAC + scope, "siapa boleh apa" tersebar sebagai `if` di handler | Principal Architect | Backend Architect (R0-10) |
| M4 | Tanpa konteks server, `tenantId` dari klien menjadi jalan masuk lintas tenant | Principal Architect | Backend Architect (R0-11) |
| M5 | Tanpa registry modul, modul yang belum ada bisa "aktif" dan procedure-nya dipanggil | Principal Architect | Senior Developer (R0-13) |
| M6 | Tanpa registry parameter, konfigurasi menjadi kolom liar yang tidak tervalidasi | Principal Architect | Senior Developer (R0-13) |
| M7 | Tanpa outbox + idempotency, retry menggandakan uang dan stok | Principal Architect | Backend Architect (R0-14) |
| M8 | Tanpa mesin pajak nol, menambahkan PPN di R1b mengubah bentuk order dan jurnal | Principal Architect | Senior Developer (R0-16) |
| M9 | Tanpa lint, aturan 9.8 hanya konvensi dan akan dilanggar pada tabel ke-30 | Principal Architect | Data Engineer (R0-07) |

## 3. Butir 2 — FR/NFR & rilis

| Modul | FR | NFR yang mengikat | Rilis |
|---|---|---|---|
| M1 | FR-001, FR-002 | NFR-011 (isolasi 100%), NFR-010 (0 posting ganda) | R0 |
| M2 | FR-013, FR-014 | NFR-014 (MFA wajib, tanpa secret di log) | R0 |
| M3 | FR-016, FR-020 | NFR-011 | R0 |
| M4 | FR-017 | NFR-011, NFR-001 (p95 ≤ 500 ms) | R0 |
| M5 | FR-006 | — | R0 |
| M6 | FR-007 | — | R0 |
| M7 | 7.7, 10.4 | NFR-010 | R0 |
| M8 | FR-051 | — | R0 |
| M9 | 9.8 | — | R0 |

## 4. Butir 3 & 4 — Domain model, state machine, kontrak

### 4.1 State machine

**Tenant** (3.1.1.4):

```
PROVISIONING → ACTIVE → SUSPENDED ⇄ ACTIVE
                    ↘ OFFBOARDING → CLOSED
```

R0 hanya memakai `PROVISIONING → ACTIVE`. Transisi lain R1b. Di R0, perubahan status lewat skrip operasional yang diaudit.

**Company:**

```
PROVISIONING → ACTIVE → SUSPENDED ⇄ ACTIVE
                    ↘ CLOSED
```

**Storefront domain** (3.1.3.1):

```
PENDING_VERIFICATION → VERIFIED → ACTIVE
        ↘ FAILED              ↘ DISABLED
```

Aturan: `VERIFIED` hanya untuk ACME challenge; resolver hanya melayani `ACTIVE`.

**Module state** (3.1.1.7, R0 subset):

```
DISABLED ⇄ ACTIVE
```

Lifecycle penuh (`ENABLING`/`DRAINING`/`FAILED`) R3.

**Session:**

```
ISSUED → ACTIVE → REVOKED
              ↘ EXPIRED
```

### 4.2 Invariant per modul

| Modul | Invariant |
|---|---|
| M1 | Setiap baris company-scoped punya `tenant_id` yang cocok dengan company-nya (FK komposit). Tidak ada company tanpa tenant. `(tenant_id, id)` unik pada `companies` |
| M2 | Satu `users` per email ternormalisasi. Recovery code hanya bisa dipakai sekali. Session `PLATFORM` tidak punya `tenant_id`. Session `CUSTOMER` wajib punya `storefront_id` |
| M3 | Role platform tidak bisa di-assign di konteks tenant. Satu assignment aktif per `(tenant, company, user, role, scope_type, scope_id)` |
| M4 | `tenantId`/`companyId` di payload tidak pernah dibaca. `SET LOCAL` di-set per transaksi, tidak di pool |
| M5 | `module_settings.module_key` harus ada di `module_definitions`. Modul `is_disableable=false` tidak bisa dinonaktifkan |
| M6 | `config_parameters.parameter_key` harus ada di `config_parameter_definitions`. Nilai lolos `validation` |
| M7 | Outbox ditulis dalam transaksi domain. `(tenant_id, operation, idempotency_key)` unik. `request_hash` kanonis |
| M8 | Tanpa modul pajak `ACTIVE`, `TaxCalculator` mengembalikan `{ dpp: gross, tax: 0 }` dan bentuk dokumen tidak berubah |
| M9 | Sepuluh aturan lint di §5 di bawah, masing-masing dengan test negatif |

### 4.3 Kontrak M8 — `TaxCalculator` (FR-051)

> **Status bagian ini: DRAFT — menunggu persetujuan Akuntan di N03.** Bentuk di bawah adalah usulan Principal Architect yang sudah dipakai R0 sebagai bentuk minimum; ia belum disahkan sebagai kontrak final. Jangan menutup gate M8 atas dasar bagian ini.

```ts
// packages/domain/tax/calculator.ts — kontrak
export interface TaxLineInput {
  lineId: string;
  grossAmount: string;        // NUMERIC(19,4) sebagai string
  quantity: string;           // NUMERIC(20,6)
  taxCategory: 'STANDARD' | 'EXEMPT';
}

export interface TaxLineResult {
  lineId: string;
  netAmount: string;          // DPP
  taxAmount: string;          // PPN; '0.0000' bila tidak ada modul aktif
  grossAmount: string;
  appliedModules: string[];   // kosong bila pajak nol
}

export interface TaxCalculation {
  lines: TaxLineResult[];
  totalNet: string;
  totalTax: string;
  totalGross: string;
  /** true bila tidak ada modul pajak ACTIVE — dipakai untuk audit & UI */
  isZeroTax: boolean;
}

export interface TaxCalculator {
  calculate(input: {
    companyId: string;
    taxPointDate: string;     // ISO date
    pricesIncludeTax: boolean;
    lines: TaxLineInput[];
  }): Promise<TaxCalculation>;
}
```

**Kontrak yang mengikat:**

1. Tanpa modul `ACTIVE`, `taxAmount = '0.0000'` dan `appliedModules = []`. **Bentuk `TaxCalculation` identik** — tidak ada cabang `if (taxEnabled)` di pemanggil.
2. Semua nominal `string`, bukan `number` (ADR-011). Pembulatan `ROUND_HALF_UP` pada skala currency (IDR 0).
3. `isZeroTax` ada supaya UI dan audit bisa membedakan "pajak nol karena tidak ada modul" dari "pajak nol karena tarif 0".
4. `TaxCalculator` **tidak** menulis ke database. Ia fungsi murni; pemanggil yang menyimpan snapshot.

## 5. Butir 5 — Physical schema & schema lint

Schema: `01-erd-fisik-r0.md` §4, draft Drizzle: `02-drizzle-schema-draft.ts`.

**Sepuluh aturan lint (9.8 + tambahan kontrak):**

| ID | Aturan | Gagal bila |
|---|---|---|
| L-1 | Tabel bisnis wajib `tenant_id` | Ada tabel di allowlist bisnis tanpa `tenant_id` |
| L-2 | Tabel transaksi wajib `company_id` | Ada tabel transaksi tanpa `company_id` |
| L-3 | FK ke tabel company-scoped wajib komposit | Ada FK satu kolom ke tabel yang punya `(tenant_id, company_id)` |
| L-4 | Tabel dengan `company_id` nullable wajib FK terpisah `tenant_id → tenants(id)` | Tidak ada FK tenant (celah `MATCH SIMPLE`) |
| L-5 | `inventory_cost_balances` tanpa kolom `quantity*` | Ada kolom berawalan `quantity` |
| L-6 | Tidak ada `float`/`double`/`real` untuk uang/qty | Ada kolom float di tabel bisnis |
| L-7 | Setiap tabel company-scoped punya `UNIQUE (tenant_id, company_id, id)` | Tidak ada unique yang membuat FK komposit mungkin |
| L-8 | Tabel platform murni ada di allowlist eksplisit | Tabel tanpa `tenant_id` tidak ada di allowlist |
| L-9 | Setiap tabel ber-`tenant_id` punya RLS aktif | `relrowsecurity = false` |
| L-10 | Tabel bisnis yang mencatat peristiwa buatan manusia wajib `created_by uuid NOT NULL` | Tidak ada `created_by` pada tabel di daftar tertutup `01-erd-fisik-r0.md` §2 butir 2 |

**Allowlist tabel platform murni (L-8):** `plans`, `tenants`, `platform_roles`, `module_definitions`, `config_parameter_definitions`, `users`. Daftar ini harus eksplisit di kode lint, bukan pola nama — supaya tabel baru tidak lolos diam-diam.

**Dua aturan yang paling sering salah diimplementasikan — baca persis, jangan diringkas:**

- **L-4** = setiap tabel dengan `company_id` **nullable** wajib punya **FK terpisah** `tenant_id → tenants(id)`. Ia **bukan** aturan tentang kolom `quantity*` (itu L-5) dan **bukan** aturan tentang RLS (itu L-9). Tujuannya menutup celah `MATCH SIMPLE`: bila `company_id IS NULL`, PostgreSQL tidak memeriksa FK komposit sama sekali, sehingga `tenant_id` palsu lolos. FK terpisah ke `tenants` membuat `tenant_id` tetap tervalidasi.
- **L-7** = setiap tabel company-scoped wajib punya `UNIQUE (tenant_id, company_id, id)`. Ia **bukan** aturan "RLS aktif + FORCE + policy" (itu L-9). Tanpa unique ini, FK komposit `(tenant_id, company_id, x_id) → tabel(tenant_id, company_id, id)` tidak mungkin dibuat — PostgreSQL menolak FK ke kolom yang bukan unique.

Keduanya diverifikasi terhadap **katalog PostgreSQL sungguhan** (`pg_constraint`, `pg_index`), bukan terhadap teks migration. Lint yang membaca file migration bisa hijau sementara database-nya tidak punya constraint itu.

## 6. Butir 6 — Permission & audit

Matriks: `05-matriks-permission.md`. Audit: setiap aksi di §5 matriks itu menulis `audit_logs` dalam transaksi yang sama.

## 7. Butir 7 — Kegagalan, retry, rekonsiliasi

| Modul | Perilaku gagal | Retry | Rekonsiliasi |
|---|---|---|---|
| M1 | Provisioning rollback penuh; tidak ada tenant setengah jadi | Idempotency key; aman diulang | — |
| M2 | Login gagal → `UNAUTHORIZED` seragam; tidak membedakan email tidak ada vs password salah | Rate limit, bukan retry | — |
| M3 | Permission gagal → `FORBIDDEN` seragam | — | — |
| M4 | Konteks tidak sah → `FORBIDDEN`; tidak ada fallback ke tenant default | — | — |
| M5/M6 | Perubahan gagal → rollback; audit tidak tertulis | Idempotency key | — |
| M7 | Consumer gagal → retry backoff, DLQ setelah 12 | Ya | Replay manual |
| M8 | Kalkulasi gagal → error, bukan pajak nol diam-diam | — | — |
| M9 | Lint gagal → CI merah, merge diblokir | — | — |

**Penting untuk M8:** kegagalan kalkulasi pajak **tidak boleh** jatuh ke "pajak nol". Pajak nol hanya sah bila tidak ada modul `ACTIVE`. Bila modul `ACTIVE` tetapi kalkulasi error, hasilnya error — bukan nol. Ini perbedaan antara bug dan penggelapan pajak.

## 8. Butir 8 — Acceptance test

Rujuk `03-kontrak-trpc.md` §7 (T-01…T-15), `04-kontrak-event.md` §7 (E-01…E-07), `05-matriks-permission.md` §6 (P-01…P-11), `01-erd-fisik-r0.md` §9 (INV-01…INV-16).

Pemetaan ke enam kriteria **[K]** 17.3:

| Kriteria [K] | Test |
|---|---|
| Isolasi tenant | INV-01, INV-15, T-01, T-15 |
| Isolasi company | T-02, T-03, T-14, P-03 |
| Konteks server | T-01, T-04, T-05, E-05 |
| Provisioning idempotent | T-06, T-07, T-08 |
| Recovery code | T-09, T-10 |
| Schema lint | L-1…L-10, INV-02, INV-05, INV-06, INV-16 |

## 9. Butir 9 — Layar

| Modul | SCR | Status |
|---|---|---|
| M1 | SCR-002 (dashboard, company switcher) | Milik R0-12 |
| M2 | SCR-001 (login, MFA, recovery) | Milik R0-12 |
| M3 | SCR-003 (pengguna, role, scope) | Milik R0-12 |
| M4 | SCR-002 | Milik R0-12 |
| M5/M6 | Belum ada SCR untuk registry modul/parameter | **Celah**: R0-13 butuh layar atau keputusan bahwa R0 memakai CLI |

**Rekomendasi:** M5/M6 di R0 dilayani lewat CLI + procedure, tanpa layar. Alasannya: 3.1.1.5 menetapkan provisioning lewat CLI di R0, dan registry modul/parameter belum punya pengguna selain operator. Bila PM setuju, butir 9 untuk M5/M6 ditutup dengan "tidak ada layar di R0 — keputusan tercatat". Bila tidak, R0-12 perlu menambah SCR.

## 10. Butir 10 — Parameter

Tidak ada parameter baru di luar Bagian 3.3. Kontrak ini **tidak menambah** parameter. Yang ditambahkan adalah **definisi** parameter yang sudah ada ke `config_parameter_definitions` (seed), dengan `scope` dan `validation` persis seperti 3.3.

Parameter yang dipakai R0 (subset 3.3):

| Key | Scope | Dipakai R0 untuk |
|---|---|---|
| `platform.worker_concurrency_per_tenant` | Platform | R1b, tetapi definisinya dibuat R0 |
| `tenant.offboarding_export_days` | Tenant | R1b, definisi R0 |

Sisanya (`checkout.*`, `payments.*`, `inventory.*`, `tax.*`) didefinisikan di R0 tetapi baru dipakai rilisnya.

## 11. Butir 11 — Keputusan terbuka

17 temuan, dikelompokkan:

### 11.1 Sudah diputuskan di kontrak ini — **terkunci di ADR** (PR #40, 2026-12-13)

| ID | Keputusan | ADR |
|---|---|---|
| DEF-02 | Satu tabel `sessions` + kolom `audience`, bukan tiga tabel | **ADR-0028** |
| DEF-03 | `app.company_id` NULL = semua company dalam tenant | **ADR-0029** |
| DEF-05 | Nomor dokumen boleh berlubang | **ADR-0035** |
| DEF-07 | `permission(...)` adalah modifier, bukan builder | **ADR-0036** |
| DEF-08 | Idempotency TTL 24 jam; 30 hari untuk provisioning | **ADR-0030** |
| DEF-11 | `tenant.provisioned` + `company.provisioned` dalam satu transaksi, ber-`causation_id` | **ADR-0037** |
| DEF-13 | Permission replay = `platform.event.replay` | **ADR-0038** |

Ketujuh DEF di atas **tidak lagi terbuka**. `07-doc-defects.md` tetap memuat klasifikasi aslinya (milik SPM); ADR adalah tempat keputusannya dikunci.

### 11.2 Butuh keputusan PM/Owner (blocker R0-15/R0-17)

**Tidak ada butir yang tersisa di tabel ini.** DEF-14 dan DEF-15 — dua butir terakhir — sudah diputuskan reviewer 2026-12-11 dan dikeluarkan dari tabel di bawah; lihat subbagian "Diputuskan reviewer 2026-12-11" pada bagian ini.

**Diputuskan reviewer 2026-12-11** — DEF-14 dan DEF-15 sudah keluar dari tabel di atas:

| ID | Keputusan | Dasar |
|---|---|---|
| DEF-14 | Role kustom **tidak boleh** melebihi role pembuatnya. Pemberi role hanya bisa memberikan permission yang ia miliki pada scope yang sama atau lebih luas; ditegakkan di `rbac.role.create`/`rbac.assignment.grant`; uji P-09/P-10/P-11 | **ADR-0032** (lima batas: dua titik penegakan, perbandingan `(permission_key, scope)`, `OWNER` hanya untuk tenant sendiri, tanpa kaskade surut, role sistem tidak bisa diubah non-`OWNER`) |
| DEF-15 | Katalog permission `05-matriks-permission.md` §2 **disahkan** sebagai baseline R0 dan sumber kebenaran tunggal; dimaterialisasi sebagai tabel `permissions` (M2), sehingga key baru wajib lewat registry + ADR | **Katalog disahkan** (bersyarat B2 + M2 selesai — keduanya selesai di revisi ini) |

Keduanya **tidak lagi menjadi blocker R0-15/R0-17**. Penegakan DEF-14 adalah pekerjaan R0-10; DEF-15 tidak menuntut perubahan kontrak karena §2 sudah menjadi sumber kebenaran.

**Diputuskan Owner 2026-12-15 lewat ADR-0042** — DEF-01, DEF-04, DEF-09, dan DEF-12 sudah keluar dari tabel di atas:

| ID | Keputusan | ADR |
|---|---|---|
| DEF-01 | Kriteria provisioning R0 dipecah: R0 membuktikan tenant/company/membership/role template/storefront/domain/sequence/`module_settings`/`config_parameters`; COA/periode/mapping/warehouse `IN_TRANSIT` dibuktikan di R1a | **ADR-0042** |
| DEF-04 | Tambah `module_definitions.scope` + trigger `module_settings_scope_guard`; `company_id IS NULL` hanya sah untuk modul ber-scope `PLATFORM`/`TENANT` | **ADR-0042** |
| DEF-09 | `FORBIDDEN` + `details.reason = 'MFA_ENROLLMENT_REQUIRED'`; tidak ada kode error baru di 10.3 | **ADR-0042** |
| DEF-12 | `outbox_events` `PUBLISHED` disimpan 30 hari; `inbox_processed_events` 30 hari; `DEAD_LETTER` disimpan sampai di-replay atau diputuskan manual | **ADR-0042** |

Keempatnya **tidak lagi menjadi blocker R0-15/R0-17**. DEF-01 adalah keputusan cakupan (bukan perubahan kontrak); DEF-09 memilih bentuk yang sudah berjalan di kode; DEF-12 menetapkan kebijakan retensi yang penegakannya belum dapat dibuktikan di R0; hanya DEF-04 yang menuntut perubahan schema — dan itu pekerjaan R0-06/R0-07, bukan perubahan kontrak di sini.

**Diputuskan Owner 2026-12-15 lewat ADR-0041** — DEF-16 dan DEF-17 sudah keluar dari tabel di atas:

| ID | Keputusan | ADR |
|---|---|---|
| DEF-16 | Template `Production Manager` ada di R0; permission `manufacturing.*` tidak aktif karena modul `manufacturing` `DISABLED` sampai R5 | **ADR-0041** |
| DEF-17 | Finance memegang `audit.read` pada scope `COMPANY`, bukan `TENANT`; Auditor tetap `TENANT` | **ADR-0041** |

Keduanya **tidak lagi menjadi blocker R0-10**. Isi matriks `05-matriks-permission.md` §3.1/§3.2 tidak berubah — kode sudah sesuai matriks.

### 11.3 Bisa diselesaikan di task masing-masing

| ID | Diselesaikan di |
|---|---|
| DEF-06 | R0-07 (allowlist lint) |
| DEF-10 | R1a (customer login) |
| DEF-18 (`created_by` backfill) | N05/N06 — lihat `12-amandemen-pasca-n15.md` A-1 |

## 12. Definition of Done — apa yang harus dibuktikan R0

Untuk setiap modul, DoD 17.5 berarti:

- [ ] Domain rule dan validasi ada di application service, bukan router
- [ ] Procedure tRPC sesuai `03-kontrak-trpc.md`
- [ ] Schema + migration teruji, lolos L-1…L-10
- [ ] RBAC, scope, isolasi teruji (P-01…P-11, T-01…T-15)
- [ ] Unit + integration test lulus terhadap PostgreSQL nyata
- [ ] Audit + observability untuk operasi sensitif
- [ ] Idempotency + konkurensi teruji (T-06…T-08, E-01…E-04)
- [ ] UI dengan semua state (kecuali M5/M6 bila CLI dipilih)
- [ ] Modul dapat dinonaktifkan tanpa menghapus histori
- [ ] Dokumentasi, runbook, acceptance test diperbarui

## 13. Yang kontrak ini TIDAK selesaikan

Jujur soal batas:

1. **Berkas ini bukan migration.** Ini kontrak. Migration `0001` ditulis R0-06 dan sudah di-merge (PR #31); `09-sql-mentah-migration-0001.md` adalah daftar SQL wajibnya.
2. **Berkas ini bukan kode yang berjalan.** Draft Drizzle lolos `tsc --strict` dan bisa digenerate menjadi SQL 30 tabel yang diterapkan ke PostgreSQL 15.20. Implementasi procedure ada di R0-09…R0-14.
3. **Tidak ada test otomatis.** Test yang dirujuk adalah spesifikasi. Uji manual di `08-verifikasi.md` membuktikan constraint database, bukan perilaku aplikasi.
4. **Bentuk `TaxCalculator` belum disetujui Akuntan.** Signature-nya kontrak teknis; isi perhitungannya R1b. Persetujuan bentuk final = **N03**.
5. **17 temuan DEF belum semuanya diputuskan.** Tujuh diputuskan dan dikunci di ADR (PR #40), delapan menunggu PM/Owner, dua diselesaikan di task masing-masing, satu (`created_by` backfill) milik N05/N06.
6. **Trigger: status per 2026-12-11 vs sekarang.** Saat verifikasi 2026-12-11, append-only dan fiscal-year lock belum ada (dibuktikan di `08-verifikasi.md` §5). Ketujuhnya kini ada di migration `0001` (PR #31); R0-17 tetap wajib mengujinya (S-08, S-09).
7. **L-4, L-7, L-10 belum punya penegak di `schema-lint.mjs`.** Kontrak sudah benar; perbaikan kode ada di rute N13→N15→N17. Sampai itu terjadi, CI lint tidak boleh dinyatakan lulus untuk ketiganya.
