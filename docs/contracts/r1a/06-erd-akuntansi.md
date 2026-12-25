# Kontrak R1a — 06 ERD Akuntansi (S6a/S6b)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.15](../../requirements/15-akuntansi.md), [Lampiran B](../../accounting/coa-template.md), [Lampiran C](../../accounting/posting-signoff-checklist.md), ADR-002, ADR-011, ADR-017, ADR-019, ADR-026, [data-model 9.x](../../data-model.md). Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **draf kontrak S6** (PR docs). Pembagian (DEC-R1A-05, 2026-12-19): **S6a** → S3b → **S6b**.

## 0. Lingkup

| Bagian | S6a | S6b |
|---|---|---|
| COA dari template, akun detail baru, ganti nama, nonaktif | ✔ | |
| Kas/bank (`cash_bank_accounts`) | ✔ | |
| Mapping purpose berversi + control account (ADR-019) | ✔ | |
| Periode akuntansi (R1a: semua `OPEN`) + kunci tahun buku | ✔ | |
| Versi kebijakan posting + pengesahan internal per company (ADR-026) | ✔ | |
| Mesin jurnal `SYSTEM` (port untuk S3b/S7/S8/S10) | ✔ | |
| Daftar/detail jurnal (baca) | ✔ | |
| Jurnal `MANUAL` + approval + reversal | | ✔ |
| GL, TB, buku kas/bank, ekspor CSV | | ✔ |
| Period close/reopen, R-10 | R1b | R1b |
| Laporan subledger (deposit, titipan ongkir, AP terbuka) | dibangun di slice pemilik subledger (S5/S7/S8), DEF-R1A-31 | |

Tidak ada posting `SYSTEM` nyata di S6a: pemanggil pertama adalah S3b (P-12/P-13). S6a membuktikan mesin jurnal lewat uji dengan sumber sintetis.

## 1. Tabel

Semua tabel company-scoped membawa `tenant_id`, `company_id`, FK komposit `(tenant_id, company_id, id)`, RLS `FORCE` dengan pola R0 (USING = WITH CHECK, ADR-029), `created_by`, `created_at`. Uang `NUMERIC(19,4)` (ADR-011). Migration S6a: `0012_accounting_core.sql`.

### 1.1 `accounts`

| Kolom | Tipe | Aturan |
|---|---|---|
| `id` | uuid | PK |
| `code` | text | `^[1-8]-[0-9]{4}$`; unik `(tenant_id, company_id, code)`; tidak dapat diubah |
| `name` | text | 1–120 karakter |
| `account_type` | text | `ASSET`, `LIABILITY`, `EQUITY`, `REVENUE`, `COGS`, `EXPENSE`, `OTHER` (kelompok 8) |
| `normal_balance` | text NULL | `DEBIT`/`CREDIT`/`BOTH`. Dari kolom "Saldo normal" Lampiran B: `D`→`DEBIT`, `K`→`CREDIT`, `D/K`→`BOTH` (hanya kelompok 8, mis. `8-1900`), `—`→NULL (hanya header, mis. `8-0000`). `CHECK`: NULL ⇒ `is_header`; `BOTH` ⇒ kelompok 8. Akun detail baru: `normal_balance` dari input (wajib untuk kelompok 8, `DEBIT`/`CREDIT`/`BOTH`); kelompok lain default saldo normal kelompoknya, atau kebalikannya bila `is_contra` |
| `is_contra` | boolean | `true` bila tipe Lampiran B bertanda "(kontra)" (mis. `1-2190`, `3-4000`, `4-1100`); `CHECK`: kontra ⇒ `normal_balance` berlawanan dengan saldo normal kelompoknya; kelompok 8 tidak boleh kontra |
| `is_header` | boolean | Header tidak menerima journal line |
| `parent_id` | uuid NULL | Wajib untuk akun detail; menunjuk header dengan `account_type` sama (kelompok 8: header `8-0000`) |
| `status` | text | `ACTIVE`/`INACTIVE` |
| `template_code` | text NULL | Kode di Lampiran B bila dibuat dari template |
| `updated_at` | timestamptz | Optimistic check |

- Digit pertama `code` = kelompok (B.1); `CHECK` memetakan kelompok ke `account_type` (1→ASSET, 2→LIABILITY, 3→EQUITY, 4→REVENUE, 5→COGS, 6→EXPENSE, 8→OTHER).
- Akun tidak pernah dihapus. Nonaktif ditolak bila akun dipetakan oleh mapping aktif atau bila akun header masih punya akun detail aktif.
- Status control **tidak disimpan**: dihitung dari mapping aktif (§3), sehingga tidak bisa tidak sinkron.

### 1.2 `cash_bank_accounts`

`id`, `code` (unik per company, `^[A-Z0-9][A-Z0-9_-]{0,31}$`; kunci idempotensi provisioning), `kind` (`CASH`/`BANK`), `name`, `bank_name` NULL, `account_number` NULL (nomor rekening company, bukan rahasia), `status`, `updated_at`. **Tidak ada kolom akun GL:** satu-satunya sumber akun kas/bank adalah mapping `BANK` aktif dengan `cash_bank_account_id` ini (§1.3), sehingga tidak ada dua sumber kebenaran. Satu akun GL hanya untuk satu kas/bank (B.1) ditegakkan unik parsial pada mapping. Provisioning membuat `KAS` (mapping → `1-1100`) dan `BANK-1` (mapping → `1-1201`, akun wajib diganti nama sebelum pengesahan, checklist C.1). Kas/bank tanpa mapping `BANK` aktif belum dapat dipakai posting (`ACCOUNT_MAPPING_MISSING`).

### 1.3 `account_mappings` (berversi)

| Kolom | Aturan |
|---|---|
| `id`, `purpose` | `purpose` dari daftar §3 |
| `warehouse_id` NULL | Hanya untuk `INVENTORY` (override per gudang, 3.1.15.5); FK komposit ke `warehouses` |
| `cash_bank_account_id` NULL | Wajib untuk `BANK`, dilarang untuk purpose lain |
| `account_id` | Akun detail `ACTIVE` dengan tipe sesuai §3 |
| `version` | Bertambah per kunci `(purpose, warehouse_id, cash_bank_account_id)` |
| `valid_from`, `valid_to` NULL | Baris aktif = `valid_to IS NULL`; perubahan menutup baris lama dan menambah baris baru di transaksi yang sama |

- Unik parsial: satu baris aktif per `(tenant_id, company_id, purpose, coalesce(warehouse_id), coalesce(cash_bank_account_id))`.
- Unik parsial: satu baris `BANK` aktif per `(tenant_id, company_id, account_id)` (satu akun GL per kas/bank).
- Perubahan mapping oleh user melalui usulan + approval (§1.10, matriks R0 §5). Mapping awal dari provisioning/backfill ditulis aktor sistem tanpa usulan.
- Append-only kecuali penutupan `valid_to` (trigger, pola `inventory_append_only`). Jurnal menyimpan `account_id` langsung, sehingga histori tidak bergantung pada mapping.

### 1.4 `accounting_periods`

`id`, `fiscal_year` (tahun kalender bulan pertama tahun buku), `period_no` 1–12, `start_date`, `end_date`, `status` (`OPEN`/`CLOSING`/`CLOSED`; R1a hanya `OPEN` lewat constraint terpisah `accounting_periods_r1a_open_ck` yang dihapus migration R1b), `updated_at`. Unik `(tenant_id, company_id, start_date)`; `CHECK (end_date >= start_date)`; trigger menolak tumpang tindih.

- Periode = bulan kalender di zona waktu company (`companies.timezone`), disusun dari `companies.fiscal_year_start_month` (3.1.15.7).
- **Periode pertama (DEF-R1A-36):** `companies` mendapat kolom `first_period_start date NULL`. Provisioning mengisinya dengan tanggal 1 bulan provisioning (zona waktu company); saldo awal S10 dapat mengubahnya ke bulan `cut_over_date` (lihat butir berikutnya). Tahun buku pertama boleh pendek (3.1.15.7). Tanggal sebelum `first_period_start` → `VALIDATION_FAILED` (`detail.reason = 'BEFORE_FIRST_PERIOD'`); tidak ada periode yang dibentuk sebelumnya.
- `first_period_start` boleh diubah (maju atau mundur ke bulan `cut_over_date`) hanya selama `fiscal_year_locked_at IS NULL`. Dimajukan: periode sebelum tanggal baru dihapus di transaksi yang sama (aman, belum ada jurnal). Dimundurkan: periode yang belum ada dibentuk lewat jalur `resolvePeriod`. Backfill 0012 untuk company yang sudah ada: tanggal 1 bulan `companies.created_at` di zona waktu company.
- **Penegak DB (0012):** trigger `companies_fiscal_year_lock` diganti: `fiscal_year_locked_at` hanya dapat diisi sekali (tidak dapat diubah atau dikembalikan ke NULL), dan `fiscal_year_start_month` serta `first_period_start` beku bila `fiscal_year_locked_at IS NOT NULL`.
- Pembentukan: provisioning membuat periode dari `first_period_start` sampai akhir tahun buku berjalan; `resolvePeriod` (§5.2) membentuk periode yang belum ada untuk tanggal yang diminta (selalu `OPEN` di R1a) di transaksi yang sama (DEF-R1A-29). Jalur cepat: periode ada → `SELECT … FOR SHARE` tanpa advisory lock. Jalur lambat: `pg_advisory_xact_lock` per company, cek ulang, insert. Posting biasa tidak berseri per company.
- Posting pertama mengisi `companies.fiscal_year_locked_at` lewat `UPDATE … WHERE fiscal_year_locked_at IS NULL`, sehingga hanya posting pertama yang mengunci baris `companies` (trigger 0012 menolak perubahan tahun buku sesudahnya).
- Kunci "diisi sekali" menutup jalur perubahan tahun buku dengan SK DJP (3.1.15.7). Jalur itu di luar R1a dan nanti butuh migration + ADR yang melonggarkan trigger secara terkendali (DEF-R1A-39).

### 1.5 `posting_policy_versions` (platform)

Tanpa `tenant_id`/`company_id` (berlaku untuk semua tenant, 3.1.15.11; `data-model.md` 9.3 masih mendaftarnya sebagai tabel company, DEF-R1A-37). Kolom 9.x: `id`, `version_no` unik, `effective_from`, `content_ref` (`docs/requirements/15-akuntansi.md#31154` + hash commit), `review_status` (`NOT_REVIEWED`/`ACCOUNTANT_REVIEWED`), `accountant_name`, `accountant_reviewed_at`, `accountant_report_ref`. Migration 0012 mengisi versi 1 (`NOT_REVIEWED`). `app_rw` hanya `SELECT`; perubahan lewat migration atau console platform [R1b].

### 1.6 `company_policy_approvals`

PK `id` (uuid, schema-lint P-1) dan unik `(tenant_id, company_id, policy_version_id, approval_kind)` (satu baris per jenis, sehingga `INTERNAL` tetap dapat dicatat setelah `PRE_SIGNOFF_TEST`); `approval_kind` (`INTERNAL`/`PRE_SIGNOFF_TEST`, §4), `approved_by`, `approved_at`, `signer_title`, `build_ref` (diisi server dari build yang berjalan, bukan klien), `checklist_ref` (C.1), `ai_review_ref` NULL (C.2). Insert-only. Versi kebijakan aktif = `version_no` terbesar dengan `effective_from <= now()`. Pengesahan boleh dicatat untuk versi aktif atau versi yang `effective_from`-nya di masa depan (pra-pengesahan), agar pergantian versi tidak menghentikan posting.

### 1.7 `journal_entries`

| Kolom | Aturan |
|---|---|
| `journal_number` | `JU-{fiscal_year}-{000001}`; unik per company; dari `journal_number_counters` (§1.9) |
| `entry_type` | `SYSTEM`/`MANUAL` |
| `status` | `SYSTEM`: selalu `POSTED`. `MANUAL` [S6b]: `DRAFT` → `PENDING_APPROVAL` → `POSTED`/`REJECTED` |
| `effective_period_id` | FK komposit ke `accounting_periods` (NOT NULL untuk `POSTED`) |
| `document_date`, `posted_at` | ADR-017; `posted_at` waktu server saat `POSTED` |
| `description` | 1–500 karakter |
| `source_type`, `source_id`, `source_version` | Wajib untuk `SYSTEM`, NULL untuk `MANUAL` |
| `posting_purpose` | Wajib untuk `SYSTEM` (mis. `P-12`); NULL untuk `MANUAL` |
| `policy_version_id` | Wajib untuk `SYSTEM` |
| `idempotency_key` NULL | Hanya `MANUAL` [S6b] (api.md 10.4), unik parsial per company. `SYSTEM` memakai kunci posting sumber |
| `request_hash` | SHA-256 JSON kanonik (§5.3); dipakai replay `SYSTEM` dan `MANUAL` |
| `reversal_of_entry_id` NULL | FK komposit; unik parsial (satu reversal per jurnal, pola 0010) |
| `posted_txid` | `xid8`, diisi trigger saat menjadi `POSTED` (nilai klien diabaikan); hanya transaksi itu yang boleh menambah baris |
| `submitted_by`, `approved_by`, `approval_flag` NULL | `MANUAL` [S6b]; `approval_flag` = `SELF_APPROVED` (3.1.2.4) |
| `correlation_id`, `updated_at` | |

- **Kunci posting sumber (3.1.15.6):** unik `(tenant_id, company_id, source_type, source_id, posting_purpose)` untuk semua `SYSTEM`, termasuk reversal (reversal membawa sumber dokumen pembaliknya, §5.4).
- Kunci tidak memuat `source_version`: setelah satu sumber dibalik, sumber yang sama dengan purpose yang sama **tidak** dapat diposting ulang. Modul pemilik (S5/S7/S9) yang perlu memposting ulang membuat dokumen sumber baru.
- Header `POSTED` beku (trigger): hanya kolom audit status `MANUAL` yang boleh bergerak sebelum `POSTED`.

### 1.8 `journal_lines`

`id`, `journal_entry_id` (FK komposit), `line_no`, `account_id` (FK komposit), `debit`, `credit` (`NUMERIC(19,4)`, `>= 0`, tepat satu `> 0`), `description` NULL, dimensi NULL: `warehouse_id`, `cash_bank_account_id`, `posting_purpose_line` (purpose asal baris, untuk rekonsiliasi control account). Insert-only (trigger), kecuali baris jurnal `MANUAL` berstatus `DRAFT` [S6b] yang boleh diganti utuh.

### 1.9 `journal_number_counters`

PK `id` (schema-lint P-1), unik `(tenant_id, company_id, fiscal_year)`, `last_no`. Diambil dengan `UPDATE … RETURNING` di transaksi posting, sehingga nomor tanpa celah di antara jurnal yang commit.

### 1.10 `account_mapping_change_requests`

Maker-checker perubahan mapping (matriks R0 `05` §5: "Perubahan mapping akun — Ya"). Kolom: `id`, `purpose`, `warehouse_id` NULL, `cash_bank_account_id` NULL, `account_id` (akun usulan), `reason`, `status` (`PENDING` → `APPLIED`/`REJECTED`/`CANCELLED`), `requested_by`, `decided_by` NULL, `decided_at` NULL, `approval_flag` NULL (`SELF_APPROVED`), `applied_mapping_id` NULL, `updated_at`.

- Satu usulan `PENDING` per kunci mapping (unik parsial).
- `approve` oleh pemegang `accounting.mapping.manage` selain pengusul. Pengecualian satu-approver (3.1.2.4): bila company hanya punya satu user aktif dengan permission itu, pengusul boleh menyetujui; `approval_flag = 'SELF_APPROVED'` dan `audit_logs.flags`.
- `approve` menjalankan validasi §2/§3 ulang, menutup mapping aktif, menulis versi baru, mengisi `applied_mapping_id`, dalam satu transaksi.

## 2. Constraint dan trigger penegak

| Aturan | Penegak |
|---|---|
| Jurnal `POSTED` seimbang, ≥ 2 baris, satu currency (IDR, B.1) | Constraint trigger **deferred** `journal_entry_balanced` (`SUM(debit) = SUM(credit)` per entry saat commit) |
| Baris hanya ke akun detail `ACTIVE` company yang sama | Trigger `journal_line_account_postable` (`FOR SHARE` atas akun) |
| Jurnal `MANUAL` tidak menyentuh control account (ADR-019) | Trigger `journal_line_control_locked` → `CONTROL_ACCOUNT_LOCKED` [S6b]; juga diperiksa service |
| Posted append-only | Trigger `journal_append_only` (UPDATE/DELETE ditolak; TRUNCATE dicabut dari `app_rw`) |
| Satu akun tidak sekaligus control dan non-control; satu akun hanya untuk satu purpose control (kecuali beberapa baris `INVENTORY` default/override gudang) | Trigger `account_mapping_control_exclusive` |
| Tipe akun dan `is_contra` sesuai purpose | Trigger `account_mapping_type_match` (tabel §3: `SALES_RETURNS` wajib `REVENUE` + `is_contra`; purpose lain wajib bukan kontra) |
| Periode jurnal = periode `posted_at` (kecuali pengecualian ADR-017) | Service; constraint trigger menolak `effective_period_id` yang tidak `OPEN` (R1a) |

Nama constraint/trigger dipetakan ke kode error di kontrak [`07`](07-kontrak-trpc-akuntansi.md) §4.

## 3. Purpose, tipe akun, dan control

| Purpose | Tipe akun | Control | Wajib di R1a |
|---|---|---|---|
| `BANK` (per kas/bank) | ASSET | — | ✔ |
| `INVENTORY` (default + override gudang) | ASSET | ✔ | ✔ |
| `INVENTORY_IN_TRANSIT` | ASSET | ✔ | R1b |
| `VAT_INPUT` | ASSET | — | R1b |
| `ACCOUNTS_PAYABLE` | LIABILITY | ✔ | ✔ |
| `GRNI` | LIABILITY | ✔ | ✔ |
| `CUSTOMER_DEPOSIT` | LIABILITY | ✔ | ✔ |
| `UNIQUE_CODE_CLEARING` | LIABILITY | ✔ | ✔ |
| `SHIPPING_PASS_THROUGH` | LIABILITY | ✔ | ✔ |
| `REFUND_PAYABLE` | LIABILITY | ✔ | ✔ |
| `VAT_OUTPUT` | LIABILITY | — | R1b |
| `OPENING_BALANCE_EQUITY` | EQUITY | — | ✔ |
| `SALES_REVENUE` | REVENUE | — | ✔ |
| `SALES_RETURNS` | REVENUE (kontra) | — | R1b |
| `COGS` | COGS | — | ✔ |
| `SHIPPING_EXPENSE_SELLER`, `INVENTORY_ADJUSTMENT`, `PAYMENT_DIFFERENCE` | EXPENSE | — | ✔ |
| `INVENTORY_TRANSFER_LOSS`, `PURCHASE_PRICE_VARIANCE` | EXPENSE | — | R1b |
| `PAYMENT_UNIQUE_CODE_INCOME`, `SHIPPING_PASS_THROUGH_SURPLUS`, `ROUNDING_DIFFERENCE` | OTHER | — | ✔ |

- Purpose bertanda R1b, R2, R3, dan R4 **tidak** dipetakan di R1a (bukan mapping opsional); akunnya tetap dibuat sebagai akun biasa. Rilis yang mengaktifkan purpose itu menambah mapping lewat provisioning/migration-nya sendiri.
- Karena belum dipetakan, akun seperti `1-1300` (`ACCOUNTS_RECEIVABLE`, R4) belum control di R1a dan jurnal manual boleh menyentuhnya. Rilis yang memetakannya wajib memeriksa saldo manual akun itu lebih dulu (DEF-R1A-38).
- "Wajib di R1a" = provisioning memetakannya, mapping tidak dapat dihapus (hanya dipindah ke akun lain yang sah), dan checklist C.1 memeriksanya.
- Purpose tanpa mapping saat posting → `ACCOUNT_MAPPING_MISSING` dengan `detail.purpose` (tidak ada akun suspense).

## 4. Pengesahan kebijakan (ADR-026, 3.1.15.11)

- **Pengesahan internal** memakai permission `postingPolicy.approve` yang sudah ada di matriks R0 `05` (§2.8, Owner `T` saja, §3.3 butir 2). Owner company mencatat pengesahan untuk versi kebijakan aktif atau versi mendatang. Syarat yang diperiksa sistem: semua purpose wajib R1a terpetakan; tidak ada usulan mapping `PENDING` (termasuk usulan `BANK` dari `cashBank.create`, sehingga rekening baru menjelang pengesahan harus disetujui dulu); akun `BANK-1` tidak lagi bernama template; `checklist_ref` dan `signer_title` terisi. Syarat lain C.1 adalah tanggung jawab Owner.
- **Gerbang (3.1.15.11):** posting `SYSTEM` dan checkout pada company tanpa pengesahan yang berlaku untuk versi aktif → `POLICY_APPROVAL_REQUIRED`. S6a mengekspor port `assertPolicyApproved(tx, scope)`; mesin jurnal memanggilnya (§5.3), dan checkout S4 wajib memanggilnya di transaksi checkout (dicatat di baris S4 rencana slice).
- **Lingkungan (DEC-R1A-07):** gerbang aktif di semua lingkungan. Agar urutan C.1 tidak melingkar (contoh C.3 dan saldo awal diuji di staging sebelum pengesahan), staging mencatat pengesahan `approval_kind = 'PRE_SIGNOFF_TEST'`.
  - Penanda lingkungan khusus `DEPLOYMENT_ENV` (`production`/`staging`/`development`/`test`), terpisah dari `NODE_ENV`, sehingga staging tetap `NODE_ENV=production` dengan semua penjaga produksinya. Bila `NODE_ENV=production`, `DEPLOYMENT_ENV` wajib diisi; kosong → server menolak start.
  - `PRE_SIGNOFF_TEST` hanya dapat dicatat dan hanya diterima gerbang bila `ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST=true` **dan** `DEPLOYMENT_ENV` ∈ {`staging`, `development`, `test`} (allowlist; kosong atau nilai lain menolak). Server menolak start bila flag itu `true` dengan `DEPLOYMENT_ENV=production`. Default flag `false`: hanya `INTERNAL` yang berlaku (fail-closed).
  - `PRE_SIGNOFF_TEST` tunduk pada syarat sistem yang sama dengan `INTERNAL` (tanpa `missingRequirements`), tidak pernah dihitung sebagai pengesahan production, dan ditampilkan berlabel "uji pra-pengesahan".
- **Gerbang tenant kedua (3.1.15.11, roadmap 17.3 [K]):** `provisionTenant` (CLI internal, `platform.tenant.provision`) menolak tenant baru dengan `POLICY_REVIEW_REQUIRED` bila sudah ada tenant lain dan versi kebijakan aktif belum `ACCOUNTANT_REVIEWED`. Dikerjakan di S6a (DEF-R1A-30).

## 5. Mesin jurnal `SYSTEM` (S6a)

### 5.1 Port untuk modul pemilik transaksi

```ts
assertPolicyApproved(tx, scope): Promise<void>            // POLICY_APPROVAL_REQUIRED

postSystemJournal(tx, scope, {
  sourceType, sourceId, sourceVersion, postingPurpose,   // kunci posting sumber
  documentDate, effectivePeriodId,                       // dari resolvePeriod
  description,
  documentTotal, anchorSide: 'DEBIT' | 'CREDIT',         // 3.1.15.9, DEF-R1A-35
  lines: [{ purpose, side: 'DEBIT' | 'CREDIT', amount, warehouseId?, cashBankAccountId?, description? }],
}): Promise<
  | { status: 'POSTED' | 'REPLAYED', journalEntryId, journalNumber }
  | { status: 'SKIPPED', reason: 'NO_GL_IMPACT' }          // semua baris nol
>
```

Dipanggil di transaksi modul pemilik (S3b: `writeInventoryJournal`), tidak lewat tRPC. Modul lain tidak menulis tabel akuntansi langsung (architecture 7.4).

**Pemetaan port inventory S3a** (`InventoryPostingPorts`, `packages/domain/src/inventory/posting.ts`):

| Port inventory | Memanggil |
|---|---|
| `resolvePostingPeriod({ postingType, documentDate })` | `resolvePeriod` dengan `mode = 'OPENING_BALANCE'` untuk `postingType = 'OPENING_BALANCE'` dan `REVERSAL` atasnya [S10a, `14` §6]; selain itu `mode = 'CURRENT'` dengan `postedAt = now()` transaksi (sama dengan `inventory_postings.posted_at`) |
| `writeInventoryJournal({ postingId, postingType, effectivePeriodId, lines })` | `postSystemJournal` dengan `sourceType = 'INVENTORY_POSTING'`, `sourceId = postingId`, purpose dari tabel posting S3b; hasil `SKIPPED` → `GlOutcome.skipReason = 'NO_GL_IMPACT'`. `postingType = 'REVERSAL'` → satu panggilan `reverseSystemJournal` (§5.4) per link GL posting asal yang punya jurnal, dengan `sourceId` = posting reversal dan `postingPurpose` = purpose jurnal asal (mis. opname dengan P-12 dan P-13 menghasilkan dua jurnal pembalik); link asal `NO_GL_IMPACT` → link reversal `NO_GL_IMPACT` |

### 5.2 `resolvePeriod(tx, scope, { postedAt, documentDate, mode })`

- `mode = 'CURRENT'`: periode dari `postedAt` di zona waktu company (ADR-017 aturan umum).
- `mode = 'OPENING_BALANCE'` [S10] dan `'CUT_OFF'` [R1b]: pengecualian ADR-017.
- Sebelum `first_period_start` → `VALIDATION_FAILED` (`BEFORE_FIRST_PERIOD`). Periode belum ada → dibentuk `OPEN` (§1.4, jalur lambat). Periode tidak `OPEN` → `PERIOD_CLOSED` (R1b).
- Baris periode dikunci `FOR SHARE` sampai commit, sehingga period close R1b (`FOR UPDATE`) tidak dapat berjalan di tengah posting.

### 5.3 Langkah (satu transaksi, dalam unit inventory/order pemanggil)

`request_hash` = SHA-256 JSON kanonik `{sourceType, sourceId, sourceVersion, postingPurpose, documentDate, documentTotal, anchorSide, reversalOfEntryId, lines}`: kunci objek diurutkan, baris diurutkan `(purpose, side, warehouseId, cashBankAccountId, amount)`, desimal dinormalisasi (pola `04` §5.1). `effectivePeriodId` dan `description` tidak ikut, karena retry yang sah dapat jatuh di periode lain.

1. **Replay lebih dulu** (baca saja): kunci posting sumber ada → hash sama: `REPLAYED` dengan jurnal yang ada (berhasil walau versi kebijakan sudah berganti); hash beda → `IDEMPOTENCY_CONFLICT` (kode yang sama dengan api 10.4 dan S3a).
2. Gerbang pengesahan (`assertPolicyApproved`, §4).
3. Validasi `documentTotal`: jumlah baris sisi `anchorSide` wajib sama persis dengan `documentTotal`; beda → `INTERNAL_ERROR` (bug pemanggil).
4. Mapping tiap baris → `account_id` (`FOR SHARE` mapping aktif + akun); hilang → `ACCOUNT_MAPPING_MISSING`.
5. Gabung baris dengan akun + sisi + dimensi sama; buang baris nol. Semua baris nol → `SKIPPED` (`NO_GL_IMPACT`) tanpa nomor jurnal.
6. **Pembulatan (3.1.15.9, DEF-R1A-35):** selisih sisi lain terhadap `documentTotal` `≤ 1` → baris `ROUNDING_DIFFERENCE` penyeimbang; `> 1` → `INTERNAL_ERROR` dengan `detail.reason = 'ROUNDING_EXCEEDED'`; transaksi sumber batal seluruhnya.
7. Nomor jurnal (§1.9), header `POSTED`, baris; kunci tahun buku (§1.4).
8. Outbox `journal.posted` (reversal: `journal.reversed`), nama dari architecture 7.7.3; aggregate = entry.

`accounting_date` (S6b, §8) jurnal `SYSTEM` = tanggal `posted_at` di zona waktu company untuk `mode = 'CURRENT'`, diisi trigger bila service tidak mengisinya; reversal (§5.4) sama. Pengecualian: P-16 saldo awal dan pembalikan seluruh dokumennya memakai tanggal cut-over (`14` §5–§6).

**Urutan lock.** Pemanggil dapat memanggil `resolvePeriod` sebelum lock domainnya (S3a langkah 3): itu hanya `FOR SHARE` baris periode, atau advisory lock singkat bila periode baru. Di dalam `postSystemJournal`: mapping → akun (`FOR SHARE`, urut id) → counter (`FOR UPDATE`), selalu setelah lock domain pemanggil. Period close R1b wajib mengambil periode `FOR UPDATE` sebelum lock lain.

### 5.4 Reversal `SYSTEM`

```ts
reverseSystemJournal(tx, scope, {
  journalEntryId,                                          // jurnal SYSTEM asal
  sourceType, sourceId, postingPurpose,                    // dokumen pembalik (mis. posting reversal inventory)
  documentDate, effectivePeriodId,                         // dari resolvePeriod pemanggil
  description,
}): Promise<{ status: 'POSTED' | 'REPLAYED', journalEntryId, journalNumber }>
```

- `postingPurpose` wajib sama dengan `posting_purpose` jurnal asal (beda → `INTERNAL_ERROR`), sehingga satu dokumen pembalik dapat membalik beberapa jurnal asal tanpa bentrok kunci sumber.
- Memanggil `assertPolicyApproved` (reversal adalah posting `SYSTEM`, 3.1.15.11); pra-pengesahan versi mendatang mencegah reversal terhenti saat versi berganti.
- Entry baru dengan baris persis dibalik, `reversal_of_entry_id` = asal, kunci posting sumber = dokumen pembalik, `policy_version_id` = versi aktif. Periode dari pemanggil (konsisten dengan periode posting inventory reversal).
- Replay: kunci sumber pembalik ada dengan `reversal_of_entry_id` sama → `REPLAYED`; berbeda → `IDEMPOTENCY_CONFLICT`. Asal sudah punya reversal lain → `REVERSAL_NOT_ALLOWED` (unik parsial). Asal bukan `SYSTEM` → `REVERSAL_NOT_ALLOWED`.
- Maker-checker reversal ditentukan modul pemilik dokumen, bukan oleh port ini.

## 6. Provisioning dan backfill

- Langkah provisioning baru `ensureCompanyAccounting` (idempotent, setelah gudang): `first_period_start`, akun Lampiran B, kas/bank, mapping wajib R1a, periode dari `first_period_start` sampai akhir tahun buku berjalan.
- Data template ada di migration (seperti 0009/0011), meski `data-model.md` 9.8 memisahkan seed dari migration: ini data referensi yang wajib ada sebelum posting, bukan seed demo (DEF-R1A-25).
- COA template dibangkitkan dari [`coa-template.md`](../../accounting/coa-template.md) oleh `scripts/gen-coa-template.mjs` → `packages/domain/src/accounting/coa-template.generated.ts` dan blok `VALUES` di migration 0012; CI `--check` menjaga keduanya sinkron dengan dokumen (pola katalog permission).
- Migration 0012 mem-backfill company yang sudah ada dengan data yang sama (migrator superuser/BYPASSRLS, pola 0009/0011). Company yang sudah punya akun ber-`template_code` sama dilewati.

## 7. Jurnal `MANUAL` (S6b, dirinci 2026-12-22)

### 7.1 Status dan kolom (migration 0014)

```
DRAFT ──submit──▶ PENDING_APPROVAL ──approve──▶ POSTED
  │                     └──reject──▶ REJECTED
  └──cancel──▶ CANCELLED
```

- `CANCELLED` ditambahkan ke `journal_entries_status_ck` (DEC-R1A-13). Jurnal tidak pernah dihapus.
- Kolom baru (expand, NULL): `submitted_at`, `decided_by`, `decided_at`, `decision_reason` (1–500), dan `accounting_date date` (§8).
- CHECK baru `journal_entries_manual_decision_ck`:
  `entry_type <> 'MANUAL' OR ((status NOT IN ('PENDING_APPROVAL','POSTED','REJECTED') OR submitted_at IS NOT NULL) AND (status NOT IN ('POSTED','REJECTED','CANCELLED') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)) AND (status NOT IN ('REJECTED','CANCELLED') OR decision_reason IS NOT NULL) AND (status <> 'CANCELLED' OR decided_by = created_by) AND (status <> 'POSTED' OR decided_by = approved_by))`.
- CHECK yang sama mewajibkan `DRAFT` tanpa kolom pengajuan/keputusan (`submitted_*`, `approved_by`, `approval_flag`, `decided_*`, `decision_reason` NULL), dan trigger `journal_entries_insert_guard` mewajibkan jurnal `MANUAL` lahir sebagai `DRAFT` (`journal_manual_transition`); status berikutnya hanya lewat UPDATE.
- `journal_entries_system_ck` diperluas: `SYSTEM` wajib `submitted_at`, `decided_by`, `decided_at`, `decision_reason` NULL.
- `journal_entries_posted_ck` diperluas: `POSTED` ⇔ `accounting_date` tidak NULL (bersama nomor, periode, `posted_at`). Trigger `journal_entries_posting` (0014) mengisi `NEW.accounting_date := coalesce(NEW.accounting_date, (NEW.posted_at AT TIME ZONE companies.timezone)::date)` saat transisi ke `POSTED`, sehingga jalur `SYSTEM` yang ada (§5.3–§5.4) dan kode lama selama jendela deploy tetap lolos; hanya pengecualian ADR-017 (saldo awal, cut-off) yang mengisi nilainya eksplisit. Backfill 0014: `accounting_date` jurnal yang ada = tanggal `posted_at` di zona waktu company (semua posting R1a sejauh ini `CURRENT`).
- `journal_entries_guard` diperluas (DB menegakkan transisi `MANUAL`):
  - `DRAFT` → `DRAFT`/`PENDING_APPROVAL`/`CANCELLED`; `PENDING_APPROVAL` → `POSTED`/`REJECTED`; `POSTED`/`REJECTED`/`CANCELLED` beku.
  - `PENDING_APPROVAL → PENDING_APPROVAL` tidak sah: service tidak meng-UPDATE jurnal yang menunggu persetujuan tanpa transisi.
  - Dari `PENDING_APPROVAL` hanya kolom status, keputusan (`approved_by`, `approval_flag`, `decided_*`, `decision_reason`), dan posting (`journal_number`, `effective_period_id`, `posted_at`, `accounting_date`, `posted_txid` oleh trigger), serta `updated_at`, yang boleh berubah; `description`, `document_date`, `reversal_of_entry_id`, `submitted_*` beku.
- Unik reversal (`journal_entries_reversal_uq`) diganti menjadi parsial `WHERE reversal_of_entry_id IS NOT NULL AND status NOT IN ('REJECTED', 'CANCELLED')`, supaya reversal yang ditolak dapat diajukan ulang (DEF-R1A-47). Jurnal `SYSTEM` selalu `POSTED`, jadi kunci reversal `SYSTEM` tidak berubah. Pembacaan `reversedByEntryId` (S6a `journal.list`/`get`) ikut memfilter status yang sama.
- Migration 0014 forward-only; tidak mengubah RLS atau FK komposit.

### 7.2 Aturan

- **Draft:** `createManual`/`updateDraft` oleh pemegang `accounting.journal.createManual`; hanya pembuat yang mengubah, mengajukan, atau membatalkan draft-nya (selain itu `FORBIDDEN`). `lines` = pengganti penuh (1–200 baris). Draft boleh belum seimbang.
- **Baris:** akun detail `ACTIVE` company; bukan control account (`CONTROL_ACCOUNT_LOCKED` saat simpan draft, ditegakkan ulang trigger saat posting); tepat satu sisi `> 0`, skala 4 (ADR-011); `description` baris opsional. Dimensi `cash_bank_account_id` diisi **server** bila akun baris dipetakan `BANK` aktif untuk satu kas/bank (supaya jurnal manual seperti biaya bank muncul di buku kas/bank, §8), dihitung ulang saat `submit` sebelum baris dibekukan; dimensi lain NULL.
- **Tanggal:** `document_date` default hari ini (zona waktu company), tidak di masa depan, tidak sebelum `first_period_start` (`VALIDATION_FAILED`, `BEFORE_FIRST_PERIOD`). Periode efektif, `posted_at`, dan `accounting_date` ditentukan saat `approve` (`resolvePeriod` `CURRENT`, ADR-017: tanpa backdating).
- **`submit`:** seimbang (Σ debit = Σ kredit > 0), ≥ 2 baris; semua akun divalidasi ulang; selalu → `PENDING_APPROVAL`. `accounting.manual_journal_requires_approval` memakai default `true` di R1a karena belum ada penyimpanan nilai parameter company (DEC-R1A-14); jalur `false` (posting tanpa approver) dirinci bersama penyimpanan parameter, karena CHECK `journal_entries_manual_approval_ck` mewajibkan approver untuk `POSTED` (DEF-R1A-48).
- **`approve`:** pemegang `accounting.journal.approve`; approver ≠ pengaju kecuali tidak ada pemegang aktif lain `accounting.journal.approve` di company (`approval_flag = 'SELF_APPROVED'`, audit S10). Tidak memanggil `assertPolicyApproved` (gerbang 3.1.15.11 hanya untuk checkout dan posting `SYSTEM`). Alokasi nomor `JU-…`, `POSTED`; validasi akun/control ulang (trigger). Outbox `journal.posted` (event yang sudah ada, architecture 7.7.3); jurnal pembalik: `journal.reversed`. Tidak ada event baru.
- **`reject`:** pemegang `accounting.journal.approve`, alasan wajib; pengecualian pengaju sama dengan `approve`. Pengaju yang ingin menarik pengajuan meminta penolakan; tidak ada "tarik kembali" di R1a.
- **`cancel`:** hanya pembuat, hanya `DRAFT`, alasan wajib.
- Uang string desimal; Σ dihitung dengan bilangan skala tetap (ADR-011).

### 7.3 Reversal jurnal manual

- `accounting.journal.reverse` (pengajuan) untuk jurnal `MANUAL` berstatus `POSTED` yang bukan jurnal pembalik; jurnal `SYSTEM`, jurnal pembalik, atau jurnal yang sudah punya reversal aktif (bukan `REJECTED`/`CANCELLED`) → `REVERSAL_NOT_ALLOWED`. Koreksi jurnal pembalik lewat jurnal manual baru.
- Pengajuan membuat jurnal `MANUAL` baru dalam satu transaksi: header `DRAFT` → baris persis dibalik (akun, sisi ditukar, `description` baris, `cash_bank_account_id` disalin dari asal) → `UPDATE` ke `PENDING_APPROVAL` (`submitted_by`/`submitted_at` = pengusul). Urutan ini wajib karena `journal_lines_insert_guard` hanya menerima baris `MANUAL` untuk `DRAFT`. `reversal_of_entry_id` = asal; `description` dari input; `document_date` = hari ini.
- Akun asal yang sejak itu nonaktif atau menjadi control account membuat pengajuan gagal (`VALIDATION_FAILED` / `CONTROL_ACCOUNT_LOCKED`) dan diperiksa ulang saat disetujui; koreksi lewat jurnal penyesuaian baru.
- Jurnal pembalik diputuskan lewat `approve`/`reject` yang sama, tetapi permission yang diperiksa `accounting.journal.reverse` (matriks R0 `05` §5: reversal maker-checker "Ya", tanpa parameter). Pengecualian satu pemegang `accounting.journal.reverse` → `SELF_APPROVED`.

## 8. Laporan (S6b, dirinci 2026-12-22)

**Tanggal akuntansi.** Semua laporan dan ekspor memakai `journal_entries.accounting_date`, diisi service saat `POSTED`: tanggal `posted_at` di zona waktu company untuk posting `CURRENT`; tanggal cut-over untuk saldo awal dan tanggal cut-off untuk posting ke periode `CLOSING` (dua pengecualian ADR-017, S10/R1b). Kolom ini menjaga saldo awal (`posted_at` hari migrasi, periode bulan cut-over) jatuh di tanggal yang benar dan tidak bergeser bila zona waktu company berubah. Rentang `from`–`to` inklusif atas `accounting_date`; urutan `accounting_date, posted_at, journal_number, line_no`. Hanya jurnal `POSTED`.

| Laporan | Definisi |
|---|---|
| GL (`report.generalLedger`) | Satu akun detail: saldo awal = Σ(debit − kredit) dengan `accounting_date < from`; baris dalam rentang dengan saldo berjalan; saldo akhir. Tanda saldo menurut `normal_balance`: `DEBIT` = debit − kredit, `CREDIT` = kredit − debit, `BOTH` = debit − kredit |
| TB (`report.trialBalance`) | Per akun detail dengan saldo ≠ 0 s.d. `asOf` (opsi `includeZero`): saldo debit bila Σ(debit − kredit) > 0, selain itu saldo kredit; total debit = total kredit (uji [K]) |
| Buku kas/bank (`report.cashBook`) | Baris dengan dimensi `journal_lines.cash_bank_account_id` = kas/bank itu (mesin jurnal dan jurnal manual mengisi dimensi ini untuk akun `BANK`, §7.2), bukan dari akun GL; saldo awal/berjalan/akhir debit − kredit |
| Ekspor `JOURNAL` | Satu baris CSV per baris jurnal `POSTED` dalam rentang: `accounting_date, journal_number, entry_type, posting_purpose, document_date, posted_at, description, line_no, account_code, account_name, debit, credit, line_description, warehouse_code, cash_bank_code, reversal_of_journal_number`. Berbeda dari `journal.list` (S6a), yang memfilter `document_date` dan memuat semua status |
| Ekspor `GENERAL_LEDGER` | Seperti GL untuk satu akun (`accountId`) atau semua akun detail bersaldo/bermutasi: per akun baris saldo awal, baris mutasi, baris saldo akhir |

- Semua laporan dan berkas ekspor berlabel "Laporan operasional platform — tidak mencakup jurnal yang dibuat di luar platform" (3.1.15.1): field `label` di output; di CSV sebagai baris pertama (bukan standar CSV: Excel membacanya sebagai baris data biasa, dan ini diterima).
- GL dan buku kas/bank memakai paginasi keyset (`cursor` = posisi baris terakhir, `limit` ≤ 500); saldo awal halaman berikutnya dihitung server dari posisi itu.
- **Ekspor unduh langsung (DEC-R1A-12):** CSV dibangun saat diminta dan dikembalikan di respons, tanpa job dan tanpa penyimpanan file. Batas: rentang ≤ 366 hari dan ≤ 50.000 baris; lebih → `VALIDATION_FAILED` (`detail.reason = 'EXPORT_TOO_LARGE'`). UTF-8 dengan BOM, pemisah koma, kutip RFC 4180, angka desimal titik, tanggal ISO. **Anti formula injection:** sel kolom teks (deskripsi, nama/kode akun, kode gudang/kas) yang diawali `=`, `+`, `-`, `@`, tab, atau CR diawali `'`; kolom angka dan tanggal tidak di-escape (saldo boleh negatif). Pola job + signed URL 24 jam (3.1.1.9) dipakai ekspor data company R1b; ekspor akuntansi pindah ke pola itu saat job ekspor ada (DEF-R1A-45).
- Ekspor adalah aksi yang wajib diaudit (3.1.2.4); `audit_logs` dibangun di S10, sampai itu ekspor dicatat di log server terstruktur (aktor, company, jenis, rentang, jumlah baris, correlationId) (DEF-R1A-46).

## 9. Acceptance test

| ID | Uji | Slice |
|---|---|---|
| AT-ACC-01 | Provisioning membentuk akun Lampiran B (saldo normal/kontra sesuai), kas/bank, mapping wajib, periode dari `first_period_start` (tahun buku pertama boleh pendek); idempotent; backfill 0012 sama hasilnya | S6a |
| AT-ACC-02 | Mapping: usulan → approve oleh user lain menutup versi lama; pengusul tidak dapat menyetujui kecuali satu-approver (`SELF_APPROVED`); tipe/kontra salah ditolak; akun control ke purpose non-control atau ke dua purpose control ditolak; satu akun untuk dua kas/bank ditolak | S6a |
| AT-ACC-03 | Akun: kode/kelompok/parent/saldo normal/kontra tervalidasi; akun kelompok 8 tanpa `normalBalance` ditolak; nonaktif ditolak bila dipetakan; tidak ada hapus | S6a |
| AT-ACC-04 | Gerbang [K]: `assertPolicyApproved`, posting dan reversal `SYSTEM` tanpa pengesahan → `POLICY_APPROVAL_REQUIRED`; `PRE_SIGNOFF_TEST` ditolak tanpa flag atau dengan `DEPLOYMENT_ENV=production`; server menolak start pada kombinasi terlarang; `INTERNAL` dapat dicatat setelah `PRE_SIGNOFF_TEST`; pengesahan ditolak bila mapping wajib kosong atau ada usulan `PENDING`; pra-pengesahan versi mendatang berlaku saat versi itu aktif. Checkout: AT di S4 | S6a |
| AT-ACC-05 | Mesin jurnal: seimbang; replay hash sama → jurnal sama (juga setelah versi kebijakan berganti); hash beda → `IDEMPOTENCY_CONFLICT`; mapping hilang → `ACCOUNT_MAPPING_MISSING` tanpa sisa; semua baris nol → `SKIPPED` | S6a |
| AT-ACC-06 | Pembulatan terhadap `documentTotal` ≤ 1 → `ROUNDING_DIFFERENCE`; > 1 → `ROUNDING_EXCEEDED` tanpa sisa | S6a |
| AT-ACC-07 | Constraint DB: jurnal tak seimbang, baris ke akun header/nonaktif, UPDATE/DELETE posted — semua ditolak walau tanpa service | S6a |
| AT-ACC-08 | Periode dibentuk otomatis sekali walau paralel; tanggal sebelum `first_period_start` ditolak; posting pertama mengunci tahun buku; `app_rw` tidak dapat mengosongkan `fiscal_year_locked_at` atau mengubah `fiscal_year_start_month`/`first_period_start` setelah terkunci | S6a |
| AT-ACC-09 | Isolasi: akun/mapping/jurnal company lain → `NOT_FOUND`; RLS app_rw | S6a |
| AT-ACC-10 | Reversal `SYSTEM`: satu kali; baris persis terbalik; kunci sumber pembalik; replay; periode dari pemanggil | S6a |
| AT-ACC-11 | Jurnal manual: alur `DRAFT → PENDING_APPROVAL → POSTED`/`REJECTED`, `DRAFT → CANCELLED`; approver ≠ pengaju, `SELF_APPROVED` satu pemegang; control account → `CONTROL_ACCOUNT_LOCKED` saat draft dan saat posting (mapping berubah setelah submit) [K]; submit tak seimbang → `VALIDATION_FAILED`; dimensi kas/bank diisi server; nomor, periode, `accounting_date` saat approve; DB menolak transisi/perubahan header di luar §7.1; outbox `journal.posted` | S6b |
| AT-ACC-12 | GL/TB/buku kas konsisten dengan baris jurnal (`SYSTEM` P-12/P-13 dan `MANUAL`); basis `accounting_date`; posting `SYSTEM` P-12/P-13 dan reversal sesudah 0014 tetap lolos dengan `accounting_date` terisi; saldo awal + mutasi = saldo akhir; TB seimbang [K]; paginasi GL tidak mengubah saldo berjalan; jurnal draft/ditolak tidak muncul | S6b |
| AT-ACC-13 | Ekspor CSV jurnal/GL: isi = laporan untuk rentang yang sama; label 3.1.15.1; sel diawali `=`/`+`/`-`/`@` di-escape; batas rentang/baris → `EXPORT_TOO_LARGE`; company lain tidak ikut (RLS); tanpa `accounting.export.create` → `FORBIDDEN` | S6b |
| AT-ACC-14 | Provisioning tenant kedua ditolak `POLICY_REVIEW_REQUIRED` selama versi aktif belum `ACCOUNTANT_REVIEWED`; tenant pertama tidak terhalang [K] | S6a |
| AT-ACC-15 | Reversal manual: hanya `MANUAL` `POSTED`; `SYSTEM` → `REVERSAL_NOT_ALLOWED`; penyetuju pemegang `accounting.journal.reverse` ≠ pengusul (kecuali satu pemegang); reversal ditolak dapat diajukan ulang; dua reversal aktif → `REVERSAL_NOT_ALLOWED` (DB); jurnal pembalik tidak dapat dibalik; `journal.get` asal dengan satu reversal `REJECTED` dan satu aktif mengembalikan yang aktif | S6b |

Saldo GL control = subledger (3.1.15.6) diuji di rekonsiliasi S10, bukan di S6.

## 10. Keputusan kontrak

| ID | Keputusan | Rujukan |
|---|---|---|
| K-S6-1 | Status control dihitung dari mapping aktif, tidak disimpan di `accounts` | ADR-019 |
| K-S6-2 | Mapping berversi = baris baru + `valid_to`; jurnal menyimpan `account_id` | 3.1.15.5 |
| K-S6-3 | Periode dibentuk saat dibutuhkan (R1a: selalu `OPEN`) | DEF-R1A-29 |
| K-S6-4 | Gerbang `POLICY_APPROVAL_REQUIRED` di semua lingkungan; staging memakai `PRE_SIGNOFF_TEST` yang dikunci `DEPLOYMENT_ENV` + flag | DEC-R1A-07 |
| K-S6-5 | Pengesahan internal memakai `postingPolicy.approve` yang sudah ada (Owner) | matriks R0 `05` §3.3 |
| K-S6-6 | Kas/bank dan COA dikelola dengan `accounting.mapping.manage` | DEF-R1A-26 |
| K-S6-7 | Laporan subledger dibangun di slice pemilik subledger | DEF-R1A-31 |
| K-S6-8 | Perubahan mapping lewat usulan + approval; akun kas/bank hanya dari mapping `BANK` | matriks R0 `05` §5 |
| K-S6-9 | Pembulatan dibandingkan terhadap `documentTotal` sisi jangkar | DEF-R1A-35 |
| K-S6-10 | Reversal manual = jurnal `MANUAL` pembalik yang melewati `approve`, dengan permission `accounting.journal.reverse` | matriks R0 `05` §5 |
| K-S6-11 | Ekspor akuntansi unduh langsung di R1a | DEC-R1A-12 |
| K-S6-12 | Draft manual dapat dibatalkan (`CANCELLED`) | DEC-R1A-13 |
| K-S6-13 | `accounting.manual_journal_requires_approval` memakai default `true` di R1a | DEC-R1A-14 |
