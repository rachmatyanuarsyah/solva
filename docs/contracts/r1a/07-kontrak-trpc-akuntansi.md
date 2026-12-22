# Kontrak R1a — 07 Kontrak tRPC Akuntansi (S6a/S6b)

> Bagian dari kontrak slice R1a. Model data: [`06`](06-erd-akuntansi.md). Pola umum procedure, error, idempotency, dan urutan langkah: kontrak R0 [`03`](../r0/03-kontrak-trpc.md). FR: FR-110–FR-114, FR-116, FR-119. Layar: SCR-026 (+ tab COA/mapping/kebijakan, DEF-R1A-32).

## 1. Permission

| Permission | Pakai | Status matriks R0 `05` |
|---|---|---|
| `accounting.read` | Semua procedure baca | Ada (R1a): Owner T, Tenant Admin T, Finance C, Auditor T |
| `accounting.mapping.manage` | Mapping, akun, kas/bank | Ada (R1a): Owner T, Finance C. Cakupan akun dan kas/bank: DEF-R1A-26 |
| `postingPolicy.approve` | Pengesahan internal kebijakan posting | Ada (R1a): Owner T saja (§2.8, §3.3 butir 2) |
| `accounting.journal.createManual` / `.approve` / `.reverse` | Jurnal manual [S6b] | Ada (R1a) |
| `accounting.export.create` | Ekspor [S6b] | Ada (R1a) |

Scope: semua procedure akuntansi company-scoped; scope efektif minimal `COMPANY` (matriks §1, #102). Aksi sensitif (3.1.2.4) diaudit. Maker-checker (matriks R0 `05` §5): perubahan mapping (§2.1 usulan + approve), jurnal manual dan reversal [S6b]; pengecualian satu-approver ditandai `SELF_APPROVED`.

## 2. Procedure

Semua mutation: `idempotencyKey` (api.md 10.4); update memakai `expectedUpdatedAt` (basi → `CONFLICT`). Uang = string desimal (ADR-011). Urutan: konteks → permission → (resource tidak ada → `NOT_FOUND`) → validasi → idempotency → aturan bisnis.

### 2.1 S6a

| Procedure | Permission | Input | Output | Error khas |
|---|---|---|---|---|
| `accounting.account.list` | `accounting.read` | `{ includeInactive?, type? }` | `Account[]` (dengan `isControl`, `mappedPurposes[]`) | |
| `accounting.account.create` | `accounting.mapping.manage` | `{ code, name, parentId, normalBalance?, isContra?, idempotencyKey }` (`normalBalance` wajib untuk kelompok 8) | `Account` | `VALIDATION_FAILED` (kode/kelompok/parent/saldo normal/kontra), `CONFLICT` (kode ganda) |
| `accounting.account.update` | `accounting.mapping.manage` | `{ accountId, name?, status?, expectedUpdatedAt, idempotencyKey }` | `Account` | `INVALID_STATE_TRANSITION` (nonaktifkan akun yang dipetakan / header berisi akun aktif) |
| `accounting.cashBank.list` | `accounting.read` | `{ includeInactive? }` | `CashBankAccount[]` | |
| `accounting.cashBank.create` | `accounting.mapping.manage` | `{ code, kind, name, bankName?, accountNumber?, accountId, reason, idempotencyKey }` | `CashBankAccount` + usulan mapping `BANK` `PENDING` (kas/bank belum dapat dipakai posting sampai disetujui) | `VALIDATION_FAILED` (akun bukan ASSET detail), `CONFLICT` (akun sudah dipakai kas/bank lain) |
| `accounting.cashBank.update` | `accounting.mapping.manage` | `{ cashBankAccountId, name?, bankName?, accountNumber?, status?, expectedUpdatedAt, idempotencyKey }` | `CashBankAccount` | |
| `accounting.mapping.list` | `accounting.read` | `{ includeHistory? }` | `{ mappings: Mapping[], pendingRequests: MappingChangeRequest[] }` (aktif; dengan histori bila diminta) | |
| `accounting.mapping.propose` | `accounting.mapping.manage` | `{ purpose, accountId, warehouseId?, cashBankAccountId?, reason, idempotencyKey }` | `MappingChangeRequest` (`PENDING`) | `VALIDATION_FAILED` (tipe/kontra akun, purpose tak dikenal, dimensi salah), `INVALID_STATE_TRANSITION` (control/non-control campur), `CONFLICT` (sudah ada usulan `PENDING` untuk kunci itu) |
| `accounting.mapping.approve` | `accounting.mapping.manage` | `{ requestId, expectedUpdatedAt, idempotencyKey }` | `Mapping` (versi baru) | `FORBIDDEN` (pengusul sendiri, bukan satu-approver), `INVALID_STATE_TRANSITION` (bukan `PENDING`; validasi ulang tipe/control gagal), `CONFLICT` (akun sudah dipakai kas/bank lain; usulan `BANK` lain ke akun sama sudah disetujui lebih dulu) |
| `accounting.mapping.reject` / `.cancel` | `accounting.mapping.manage` (cancel: pengusul) | `{ requestId, reason, expectedUpdatedAt, idempotencyKey }` | `MappingChangeRequest` | `INVALID_STATE_TRANSITION` |
| `accounting.period.list` | `accounting.read` | `{ fiscalYear? }` | `Period[]` | |
| `accounting.policy.status` | `accounting.read` | `{}` | `{ activeVersion, upcomingVersions[], reviewStatus, approvals[], approved, acceptedApprovalKinds[], missingRequirements[{ code, detail? }] }` (`code`: `MAPPING_MISSING`, `MAPPING_REQUEST_PENDING`, `BANK_ACCOUNT_NOT_RENAMED`) | |
| `accounting.policy.approve` | `postingPolicy.approve` | `{ policyVersionId, approvalKind, signerTitle, checklistRef, aiReviewRef?, idempotencyKey }` (`buildRef` diisi server: `SOLVA_VERSION+SOLVA_RELEASE`) | `PolicyApproval` | `INVALID_STATE_TRANSITION` (`missingRequirements` tidak kosong, untuk kedua jenis; versi sudah lewat), `VALIDATION_FAILED` (`PRE_SIGNOFF_TEST` tanpa flag atau di `DEPLOYMENT_ENV=production`), `CONFLICT` (jenis itu sudah dicatat untuk versi ini) |
| `accounting.journal.list` | `accounting.read` | `{ entryType?, sourceType?, from?, to?, cursor?, limit? }` | `Page<JournalSummary>` | |
| `accounting.journal.get` | `accounting.read` | `{ journalEntryId }` | `JournalEntry` (header + baris + akun) | `NOT_FOUND` |

### 2.2 S6b (dirinci 2026-12-22)

Model dan aturan: [`06`](06-erd-akuntansi.md) §7–§8. `ManualLineInput = { accountId, debit, credit, description? }` (tepat satu sisi `> 0`).

| Procedure | Permission | Input | Output | Error khas |
|---|---|---|---|---|
| `accounting.journal.createManual` | `accounting.journal.createManual` | `{ description, documentDate?, lines: ManualLineInput[] (1–200), idempotencyKey }` | `JournalEntry` (`DRAFT`, tanpa nomor) | `VALIDATION_FAILED` (akun bukan detail aktif, dua sisi/nol, tanggal masa depan; `BEFORE_FIRST_PERIOD`), `CONTROL_ACCOUNT_LOCKED`, `ACCOUNT_MAPPING_MISSING` (`ACCOUNTING_NOT_PROVISIONED`) |
| `accounting.journal.updateDraft` | `accounting.journal.createManual` (pembuat) | `{ journalEntryId, description?, documentDate?, lines?, expectedUpdatedAt, idempotencyKey }` (`lines` pengganti penuh) | `JournalEntry` | seperti di atas; `NOT_FOUND`; `INVALID_STATE_TRANSITION` (bukan `DRAFT`); `FORBIDDEN` (bukan pembuat); `CONFLICT` (`expectedUpdatedAt` basi) |
| `accounting.journal.submit` | `accounting.journal.createManual` (pembuat) | `{ journalEntryId, expectedUpdatedAt, idempotencyKey }` | `JournalEntry` (`PENDING_APPROVAL`; R1a selalu, DEC-R1A-14, DEF-R1A-48) | `VALIDATION_FAILED` (tidak seimbang, < 2 baris), `CONTROL_ACCOUNT_LOCKED`, `NOT_FOUND`, `FORBIDDEN` (bukan pembuat), `CONFLICT`, `INVALID_STATE_TRANSITION` |
| `accounting.journal.cancel` | `accounting.journal.createManual` (pembuat) | `{ journalEntryId, reason, expectedUpdatedAt, idempotencyKey }` | `JournalEntry` (`CANCELLED`) | `NOT_FOUND`, `FORBIDDEN` (bukan pembuat), `CONFLICT`, `INVALID_STATE_TRANSITION` (bukan `DRAFT`) |
| `accounting.journal.approve` | `accounting.journal.approve`; jurnal pembalik: `accounting.journal.reverse` | `{ journalEntryId, expectedUpdatedAt, idempotencyKey }` | `JournalEntry` (`POSTED`, nomor, periode, `approvalFlag`) | `NOT_FOUND`, `FORBIDDEN` (pengaju, bukan satu pemegang), `CONFLICT`, `CONTROL_ACCOUNT_LOCKED`, `VALIDATION_FAILED` (akun tidak lagi aktif), `PERIOD_CLOSED`, `INVALID_STATE_TRANSITION` |
| `accounting.journal.reject` | seperti `approve` | `{ journalEntryId, reason, expectedUpdatedAt, idempotencyKey }` | `JournalEntry` (`REJECTED`) | `NOT_FOUND`, `FORBIDDEN`, `CONFLICT`, `INVALID_STATE_TRANSITION` |
| `accounting.journal.reverse` | `accounting.journal.reverse` | `{ journalEntryId, description, idempotencyKey }` | `JournalEntry` pembalik (`PENDING_APPROVAL`) | `NOT_FOUND`, `REVERSAL_NOT_ALLOWED` (`SYSTEM`, bukan `POSTED`, jurnal pembalik, sudah ada reversal aktif), `CONTROL_ACCOUNT_LOCKED` / `VALIDATION_FAILED` (akun asal kini control/nonaktif) |
| `accounting.report.generalLedger` | `accounting.read` | `{ accountId, from, to, cursor?, limit? (≤ 500) }` | `{ label, account, openingBalance, lines[{ journalEntryId, journalNumber, entryType, accountingDate, postedAt, documentDate, description, lineDescription, debit, credit, runningBalance }], closingBalance?, nextCursor }` (`closingBalance` pada halaman terakhir) | `NOT_FOUND` (akun), `VALIDATION_FAILED` (`from > to`, akun header) |
| `accounting.report.trialBalance` | `accounting.read` | `{ asOf, includeZero? }` | `{ label, asOf, rows[{ accountId, code, name, type, debitBalance, creditBalance }], totalDebit, totalCredit }` | |
| `accounting.report.cashBook` | `accounting.read` | `{ cashBankAccountId, from, to, cursor?, limit? (≤ 500) }` | bentuk sama dengan GL, `cashBankAccount` menggantikan `account` | `NOT_FOUND`, `VALIDATION_FAILED` (`from > to`) |
| `accounting.export.create` | `accounting.export.create` | `{ kind: 'JOURNAL' \| 'GENERAL_LEDGER', from, to, accountId? (GL) }` | `{ filename, contentType: 'text/csv', rowCount, content }` (kolom: [`06`](06-erd-akuntansi.md) §8) | `VALIDATION_FAILED` (`EXPORT_TOO_LARGE`: > 366 hari atau > 50.000 baris; `from > to`; `accountId` header), `NOT_FOUND` (`accountId`) |

- `accounting.journal.list` (S6a) menerima filter `status?` dan `createdBy?: 'me'`. `JournalSummary`/`JournalEntry` ditambah `createdBy`, `updatedAt`, `accountingDate`, `submittedBy`, `submittedAt`, `decidedBy`, `decidedAt`, `decisionReason`, `approvalFlag`. `reversedByEntryId` (sudah ada) kini berarti reversal **aktif** (bukan `REJECTED`/`CANCELLED`); subquery-nya wajib memfilter status itu karena unik reversal menjadi parsial.
- `accounting.export.create` bukan mutation bisnis: tanpa `idempotencyKey` dan tanpa perubahan data, tetapi tetap lewat jalur mutation (POST) agar tidak di-cache dan dapat diaudit (DEF-R1A-46).
- Event outbox: `approve` menerbitkan `journal.posted` (pembalik: `journal.reversed`), event yang sudah ada (architecture 7.7.3, `06` §5.3); tidak ada event baru (pola K-S3-8).

Procedure S6a tidak menerbitkan event outbox baru (kontrak R0 `04`: event baru butuh ADR, pola K-S3-8). Jejak perubahan ada di `account_mapping_change_requests` (pengusul, pemutus, `SELF_APPROVED`) dan `company_policy_approvals`; audit log tenant dibangun di S10.

## 3. Port domain (bukan tRPC)

`assertPolicyApproved`, `resolvePeriod`, `postSystemJournal`, `reverseSystemJournal` ([`06`](06-erd-akuntansi.md) §4–§5) diekspor dari `@solva/domain` untuk modul pemilik transaksi dan dipakai di transaksi pemanggil. S3b mengganti `PRODUCTION_PORTS` inventory sesuai tabel pemetaan `06` §5.1 (P-12/P-13). S4 memanggil `assertPolicyApproved` di checkout.

## 4. Pemetaan error database

| Sumber | Kode |
|---|---|
| `journal_entry_balanced` (deferred) | `INTERNAL_ERROR` (service sudah menyeimbangkan; pelanggaran = bug) |
| `journal_line_account_postable` | `VALIDATION_FAILED` |
| `journal_line_control_locked` | `CONTROL_ACCOUNT_LOCKED` |
| `journal_append_only` | `INTERNAL_ERROR` |
| `account_mapping_control_exclusive` | `INVALID_STATE_TRANSITION` |
| `account_mapping_type_match` | `VALIDATION_FAILED` |
| Unique kunci posting sumber | Replay di service; lolos (balapan) → `IDEMPOTENCY_CONFLICT` bila hash beda, replay bila sama (retry) |
| Unique `BANK` per akun | `CONFLICT` |
| Sebelum `first_period_start` | `VALIDATION_FAILED` (`BEFORE_FIRST_PERIOD`) |
| Unique reversal (parsial, reversal aktif) | `REVERSAL_NOT_ALLOWED` |
| `journal_entries_manual_decision_ck` | `INTERNAL_ERROR` (service sudah mengisi; pelanggaran = bug) |
| Periode tidak `OPEN` (`journal_period_open`) | `PERIOD_CLOSED` |
| Company belum disiapkan akuntansinya (`first_period_start` kosong) | `ACCOUNT_MAPPING_MISSING`, `detail.reason = 'ACCOUNTING_NOT_PROVISIONED'` |
| `accounts_mapped_active`, `accounts_header_has_active_children`, `account_mapping_required`, `companies_fiscal_year_lock` | `INVALID_STATE_TRANSITION` |
| `accounts_immutable`, `accounts_parent_header`, `cash_bank_accounts_immutable`, `accounting_periods_consistent` | `VALIDATION_FAILED` |
| `account_mapping_append_only`, `account_mapping_change_request_immutable`, `account_mapping_change_request_applied_match` | `INTERNAL_ERROR` (service sudah memeriksa; pelanggaran = bug) |

## 5. Layar (SCR-026)

- **S6a — tab "COA & mapping"** (DEF-R1A-32): daftar akun berpohon (header/detail, badge control dan purpose), tambah akun detail, ganti nama/nonaktif; daftar mapping purpose dengan status wajib, usulan ganti akun (konfirmasi dampak: "setelah disetujui, posting berikutnya memakai akun baru; jurnal lama tidak berubah"), antrean usulan untuk disetujui/ditolak; kas/bank (rekening baru menunggu persetujuan mapping dan menahan pengesahan kebijakan selama `PENDING`; ditampilkan sebagai syarat).
- **S6a — tab "Kebijakan posting":** versi aktif dan mendatang, status review akuntan, daftar syarat yang belum terpenuhi, form pengesahan (Owner) dengan checklist C.1 sebagai teks yang harus dicentang semua; pengesahan `PRE_SIGNOFF_TEST` berlabel "uji pra-pengesahan".
- **S6a — tab "Jurnal" (baca):** daftar dan detail jurnal `SYSTEM`.
- **S6b — tab "Jurnal":** tombol "Jurnal manual baru"; form draft (deskripsi, tanggal, baris akun/debit/kredit, total dan selisih berjalan; akun control tidak muncul di pilihan dan tetap ditolak server); detail dengan aksi ajukan/batalkan (pembuat), setujui/tolak (tanda pengaju sendiri dan `SELF_APPROVED`), ajukan reversal (jurnal `MANUAL` `POSTED`). Filter status dan "buatan saya".
- **S6b — tab "Laporan":** GL (pilih akun + rentang), TB (per tanggal; total debit/kredit dan tanda seimbang), buku kas/bank (pilih kas/bank + rentang); tombol ekspor CSV jurnal/GL dengan pesan batas bila terlalu besar.
- Label laporan 3.1.15.1 di setiap laporan.

## 6. Keputusan terbuka

| ID | Pertanyaan | Default di kontrak | Dampak bila diubah |
|---|---|---|---|
| DEC-R1A-05 | Pembagian S6 | **Diputuskan 2026-12-19:** S6a → S3b → S6b | — |
| DEC-R1A-06 | ~~Permission pengesahan kebijakan~~ | **Dibatalkan:** `postingPolicy.approve` (Owner saja) sudah ada di matriks R0 `05` | — |
| DEC-R1A-07 | Gerbang `POLICY_APPROVAL_REQUIRED` hanya di production (teks 3.1.15.11) atau di semua lingkungan | **Diputuskan 2026-12-19: semua lingkungan;** staging mencatat `PRE_SIGNOFF_TEST`, diterima hanya bila `ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST=true` dan `DEPLOYMENT_ENV` ∈ {`staging`, `development`, `test`}; server menolak start bila flag aktif dengan `DEPLOYMENT_ENV=production` atau `DEPLOYMENT_ENV` kosong saat `NODE_ENV=production` ([`06`](06-erd-akuntansi.md) §4) | Bila hanya production: gerbang bergantung pada penanda lingkungan, dan salah konfigurasi membuka posting tanpa pengesahan (fail-open) |
| DEC-R1A-12 | Ekspor akuntansi R1a: unduh langsung atau job + signed URL | **Diputuskan 2026-12-22: unduh langsung** dengan batas rentang/baris ([`06`](06-erd-akuntansi.md) §8) | Job butuh worker + object storage lebih dulu |
| DEC-R1A-13 | Draft jurnal manual dapat dibatalkan | **Diputuskan 2026-12-22: ya,** status `CANCELLED` (migration 0014) | Tanpa itu draft menumpuk tanpa penanda |
| DEC-R1A-14 | `accounting.manual_journal_requires_approval` tanpa penyimpanan nilai | **Diputuskan 2026-12-22: default `true`** di R1a | Penyimpanan parameter company di slice lain |
