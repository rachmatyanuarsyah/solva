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
| `normal_balance` | text | `DEBIT`/`CREDIT`; kelompok 8 boleh keduanya (`8-1900`) |
| `is_contra` | boolean | Informasi penyajian (mis. akumulasi penyusutan) |
| `is_header` | boolean | Header tidak menerima journal line |
| `parent_id` | uuid NULL | Wajib untuk akun detail; menunjuk header dengan `account_type` sama (kelompok 8: header `8-0000`) |
| `status` | text | `ACTIVE`/`INACTIVE` |
| `template_code` | text NULL | Kode di Lampiran B bila dibuat dari template |
| `updated_at` | timestamptz | Optimistic check |

- Digit pertama `code` = kelompok (B.1); `CHECK` memetakan kelompok ke `account_type` (1→ASSET, 2→LIABILITY, 3→EQUITY, 4→REVENUE, 5→COGS, 6→EXPENSE, 8→OTHER).
- Akun tidak pernah dihapus. Nonaktif ditolak bila akun dipetakan oleh mapping aktif atau bila akun header masih punya akun detail aktif.
- Status control **tidak disimpan**: dihitung dari mapping aktif (§3), sehingga tidak bisa tidak sinkron.

### 1.2 `cash_bank_accounts`

`id`, `kind` (`CASH`/`BANK`), `name`, `bank_name` NULL, `account_number` NULL (nomor rekening company, bukan rahasia), `account_id` (FK komposit ke akun detail `ASSET` aktif, unik — satu akun GL per kas/bank, B.1), `status`, `updated_at`. Provisioning membuat `KAS` (→ `1-1100`) dan `BANK-1` (→ `1-1201`, wajib diganti nama sebelum pengesahan, checklist C.1).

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
- Append-only kecuali penutupan `valid_to` (trigger, pola `inventory_append_only`). Jurnal menyimpan `account_id` langsung, sehingga histori tidak bergantung pada mapping.

### 1.4 `accounting_periods`

`id`, `fiscal_year` (tahun kalender bulan pertama tahun buku), `period_no` 1–12, `start_date`, `end_date`, `status` (`OPEN`/`CLOSING`/`CLOSED`; R1a hanya `OPEN`, `CHECK` dilonggarkan di R1b lewat migration baru), `updated_at`. Unik `(tenant_id, company_id, start_date)`; `CHECK (end_date >= start_date)`; trigger menolak tumpang tindih.

- Periode = bulan kalender di zona waktu company (`companies.timezone`), disusun dari `companies.fiscal_year_start_month` (3.1.15.7).
- Pembentukan: provisioning membuat 12 periode tahun buku berjalan; `resolvePeriod` (§5.2) membentuk periode yang belum ada untuk tanggal yang diminta (selalu `OPEN` di R1a) di transaksi yang sama, dengan advisory lock per company (DEF-R1A-29).
- Posting pertama ke periode mana pun mengisi `companies.fiscal_year_locked_at` (trigger R0 sudah mengunci perubahan sesudahnya).

### 1.5 `posting_policy_versions` (platform)

Tanpa `tenant_id`/`company_id` (berlaku untuk semua tenant, 3.1.15.11). Kolom 9.x: `id`, `version_no` unik, `effective_from`, `content_ref` (`docs/requirements/15-akuntansi.md#31154` + hash commit), `review_status` (`NOT_REVIEWED`/`ACCOUNTANT_REVIEWED`), `accountant_name`, `accountant_reviewed_at`, `accountant_report_ref`. Migration 0012 mengisi versi 1 (`NOT_REVIEWED`). `app_rw` hanya `SELECT`; perubahan lewat migration atau console platform [R1b].

### 1.6 `company_policy_approvals`

PK `(tenant_id, company_id, policy_version_id)`; `approved_by`, `approved_at`, `signer_title`, `build_ref`, `checklist_ref` (C.1), `ai_review_ref` NULL (C.2). Insert-only. Versi kebijakan aktif = `version_no` terbesar dengan `effective_from <= now()`.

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
| `idempotency_key`, `request_hash` | Idempotency (api.md 10.4) |
| `reversal_of_entry_id` NULL | FK komposit; unik parsial (satu reversal per jurnal, pola 0010) |
| `submitted_by`, `approved_by`, `approval_flag` NULL | `MANUAL` [S6b]; `approval_flag` = `SELF_APPROVED` (3.1.2.4) |
| `correlation_id`, `updated_at` | |

- **Kunci posting sumber (3.1.15.6):** unik `(tenant_id, company_id, source_type, source_id, posting_purpose)` untuk `SYSTEM` yang bukan reversal.
- Header `POSTED` beku (trigger): hanya kolom audit status `MANUAL` yang boleh bergerak sebelum `POSTED`.

### 1.8 `journal_lines`

`id`, `journal_entry_id` (FK komposit), `line_no`, `account_id` (FK komposit), `debit`, `credit` (`NUMERIC(19,4)`, `>= 0`, tepat satu `> 0`), `description` NULL, dimensi NULL: `warehouse_id`, `cash_bank_account_id`, `posting_purpose_line` (purpose asal baris, untuk rekonsiliasi control account). Insert-only (trigger), kecuali baris jurnal `MANUAL` berstatus `DRAFT` [S6b] yang boleh diganti utuh.

### 1.9 `journal_number_counters`

PK `(tenant_id, company_id, fiscal_year)`, `last_no`. Diambil dengan `UPDATE … RETURNING` di transaksi posting, sehingga nomor tanpa celah di antara jurnal yang commit.

## 2. Constraint dan trigger penegak

| Aturan | Penegak |
|---|---|
| Jurnal `POSTED` seimbang, ≥ 2 baris, satu currency (IDR, B.1) | Constraint trigger **deferred** `journal_entry_balanced` (`SUM(debit) = SUM(credit)` per entry saat commit) |
| Baris hanya ke akun detail `ACTIVE` company yang sama | Trigger `journal_line_account_postable` (`FOR SHARE` atas akun) |
| Jurnal `MANUAL` tidak menyentuh control account (ADR-019) | Trigger `journal_line_control_locked` → `CONTROL_ACCOUNT_LOCKED` [S6b]; juga diperiksa service |
| Posted append-only | Trigger `journal_append_only` (UPDATE/DELETE ditolak; TRUNCATE dicabut dari `app_rw`) |
| Satu akun tidak sekaligus control dan non-control | Trigger `account_mapping_control_exclusive` |
| Tipe akun sesuai purpose | Trigger `account_mapping_type_match` (tabel §3) |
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

- Purpose R2/R3/R4 di Lampiran B (`ACCOUNTS_RECEIVABLE`, `PAYMENT_CLEARING`, `LANDED_COST_ACCRUAL`, `MARKETPLACE_*`, `COGS_LANDED_COST_ADJUSTMENT`) **tidak** dipetakan di R1a; akunnya tetap dibuat sebagai akun biasa.
- "Wajib di R1a" = provisioning memetakannya, mapping tidak dapat dihapus (hanya dipindah ke akun lain yang sah), dan checklist C.1 memeriksanya.
- Purpose tanpa mapping saat posting → `ACCOUNT_MAPPING_MISSING` dengan `detail.purpose` (tidak ada akun suspense).

## 4. Pengesahan kebijakan (ADR-026, 3.1.15.11)

- `accounting.policy.approve` (DEC-R1A-06): Owner company mencatat pengesahan internal untuk versi kebijakan aktif. Syarat yang diperiksa sistem: semua purpose wajib R1a terpetakan; akun `BANK-1` tidak lagi bernama template; `checklist_ref` dan `signer_title` terisi. Syarat lain C.1 adalah tanggung jawab Owner.
- **Gerbang posting:** posting `SYSTEM` tanpa pengesahan internal untuk versi aktif → `POLICY_APPROVAL_REQUIRED`. Gerbang berlaku di semua lingkungan (DEC-R1A-07); fixture uji mencatat pengesahan sintetis.
- Gerbang provisioning tenant kedua (`POLICY_REVIEW_REQUIRED`) di luar S6 (milik provisioning platform, R1b); dicatat DEF-R1A-30.

## 5. Mesin jurnal `SYSTEM` (S6a)

### 5.1 Port untuk modul pemilik transaksi

```ts
postSystemJournal(tx, scope, {
  sourceType, sourceId, sourceVersion, postingPurpose,   // kunci posting sumber
  documentDate, effectivePeriodId,                       // dari resolvePeriod
  description, idempotencyKey,
  lines: [{ purpose, side: 'DEBIT' | 'CREDIT', amount, warehouseId?, cashBankAccountId?, description? }],
}): Promise<{ journalEntryId, journalNumber, replayed }>
```

Dipanggil di transaksi modul pemilik (S3b: `writeInventoryJournal`), tidak lewat tRPC. Modul lain tidak menulis tabel akuntansi langsung (architecture 7.4).

### 5.2 `resolvePeriod(tx, scope, { postedAt, documentDate, mode })`

- `mode = 'CURRENT'`: periode dari `postedAt` di zona waktu company (ADR-017 aturan umum).
- `mode = 'OPENING_BALANCE'` [S10] dan `'CUT_OFF'` [R1b]: pengecualian ADR-017.
- Periode belum ada → dibentuk `OPEN` (§1.4). Periode tidak `OPEN` → `PERIOD_CLOSED` (R1b).

### 5.3 Langkah (satu transaksi, dalam unit inventory/order pemanggil)

1. Gerbang pengesahan (§4).
2. Replay: kunci posting sumber ada → hash sama: kembalikan jurnal yang ada (`replayed`); hash beda → `CONFLICT`.
3. Mapping tiap baris → `account_id` (`FOR SHARE` mapping aktif + akun); hilang → `ACCOUNT_MAPPING_MISSING`.
4. Gabung baris dengan akun + sisi + dimensi sama; buang baris nol.
5. **Pembulatan (3.1.15.9):** selisih debit−kredit `≤ 1` → baris `ROUNDING_DIFFERENCE` penyeimbang; `> 1` → `INTERNAL_ERROR` (error posting, transaksi sumber batal).
6. Nomor jurnal (§1.9), header `POSTED`, baris; kunci tahun buku (§1.4).
7. Outbox `accounting.journal.posted` (aggregate = entry).

Urutan lock: mapping → akun (`FOR SHARE`, urut id) → counter (`FOR UPDATE`). Pemanggil sudah memegang lock domainnya sendiri lebih dulu; akuntansi selalu terakhir.

### 5.4 Reversal `SYSTEM`

`reverseSystemJournal(tx, scope, { journalEntryId, reason })`: entry baru dengan baris dibalik, `reversal_of_entry_id`, periode = periode saat ini (ADR-017), satu reversal per entry (unik parsial). Dipakai modul pemilik saat dokumennya dibalik (mis. reversal posting inventory S3b).

## 6. Provisioning dan backfill

- Langkah provisioning baru `ensureCompanyAccounting` (idempotent, setelah gudang): akun Lampiran B, kas/bank, mapping wajib R1a, periode tahun buku berjalan.
- COA template dibangkitkan dari [`coa-template.md`](../../accounting/coa-template.md) oleh `scripts/gen-coa-template.mjs` → `packages/domain/src/accounting/coa-template.generated.ts` dan blok `VALUES` di migration 0012; CI `--check` menjaga keduanya sinkron dengan dokumen (pola katalog permission).
- Migration 0012 mem-backfill company yang sudah ada dengan data yang sama (migrator superuser/BYPASSRLS, pola 0009/0011). Company yang sudah punya akun ber-`template_code` sama dilewati.

## 7. Jurnal `MANUAL` (S6b)

- `DRAFT` (baris bebas diganti) → `submit` → `PENDING_APPROVAL` (baris beku) → `approve` → `POSTED` (nomor + periode saat approve) / `reject` → `REJECTED`.
- Approver ≠ pembuat bila `accounting.manual_journal_requires_approval = true` (default); pengecualian satu-approver aktif → `SELF_APPROVED` (3.1.2.4).
- Control account ditolak `CONTROL_ACCOUNT_LOCKED` saat simpan draft dan ditegakkan ulang oleh trigger saat posting.
- Reversal manual (`accounting.journal.reverse`): untuk jurnal `MANUAL` saja; jurnal `SYSTEM` hanya dibalik oleh modul pemiliknya (`REVERSAL_NOT_ALLOWED`).

## 8. Laporan (S6b)

| Laporan | Definisi |
|---|---|
| GL | Baris `POSTED` per akun, urut `posted_at, journal_number, line_no`; saldo awal = jumlah sebelum rentang |
| TB | Per akun detail: saldo debit/kredit s.d. tanggal; total debit = total kredit (uji) |
| Buku kas/bank | GL akun `BANK` per `cash_bank_account` |
| Ekspor | CSV jurnal dan GL untuk rentang tanggal (FR-119), lewat `accounting.export.create` |

Semua laporan berlabel "Laporan operasional platform — tidak mencakup jurnal yang dibuat di luar platform" (3.1.15.1).

## 9. Acceptance test

| ID | Uji | Slice |
|---|---|---|
| AT-ACC-01 | Provisioning membentuk akun Lampiran B, kas/bank, mapping wajib, 12 periode; idempotent; backfill 0012 sama hasilnya | S6a |
| AT-ACC-02 | Mapping berversi: ganti akun menutup versi lama; tipe salah ditolak; akun control dipetakan ke purpose non-control ditolak | S6a |
| AT-ACC-03 | Akun: kode/kelompok/parent tervalidasi; nonaktif ditolak bila dipetakan; tidak ada hapus | S6a |
| AT-ACC-04 | Gerbang: posting `SYSTEM` tanpa pengesahan → `POLICY_APPROVAL_REQUIRED`; pengesahan ditolak bila mapping wajib kosong | S6a |
| AT-ACC-05 | Mesin jurnal: seimbang; replay hash sama → jurnal sama; hash beda → `CONFLICT`; mapping hilang → `ACCOUNT_MAPPING_MISSING` tanpa sisa | S6a |
| AT-ACC-06 | Pembulatan ≤ 1 → `ROUNDING_DIFFERENCE`; > 1 → error posting tanpa sisa | S6a |
| AT-ACC-07 | Constraint DB: jurnal tak seimbang, baris ke akun header/nonaktif, UPDATE/DELETE posted — semua ditolak walau tanpa service | S6a |
| AT-ACC-08 | Periode dibentuk otomatis sekali walau paralel; posting pertama mengunci tahun buku | S6a |
| AT-ACC-09 | Isolasi: akun/mapping/jurnal company lain → `NOT_FOUND`; RLS app_rw | S6a |
| AT-ACC-10 | Reversal `SYSTEM`: satu kali; baris persis terbalik | S6a |
| AT-ACC-11 | Jurnal manual: alur status, approver ≠ pembuat, `SELF_APPROVED`, control account → `CONTROL_ACCOUNT_LOCKED` [K] | S6b |
| AT-ACC-12 | GL/TB/buku kas konsisten dengan baris jurnal; TB seimbang [K] | S6b |
| AT-ACC-13 | Ekspor CSV jurnal/GL sesuai rentang dan RLS | S6b |

## 10. Keputusan kontrak

| ID | Keputusan | Rujukan |
|---|---|---|
| K-S6-1 | Status control dihitung dari mapping aktif, tidak disimpan di `accounts` | ADR-019 |
| K-S6-2 | Mapping berversi = baris baru + `valid_to`; jurnal menyimpan `account_id` | 3.1.15.5 |
| K-S6-3 | Periode dibentuk saat dibutuhkan (R1a: selalu `OPEN`) | DEF-R1A-29 |
| K-S6-4 | Gerbang `POLICY_APPROVAL_REQUIRED` di semua lingkungan | DEC-R1A-07 |
| K-S6-5 | Pengesahan internal butuh permission baru `accounting.policy.approve` (Owner) | DEC-R1A-06 |
| K-S6-6 | Kas/bank dan COA dikelola dengan `accounting.mapping.manage` | DEF-R1A-26 |
| K-S6-7 | Laporan subledger dibangun di slice pemilik subledger | DEF-R1A-31 |
