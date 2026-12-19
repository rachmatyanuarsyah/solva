# Kontrak R1a — 07 Kontrak tRPC Akuntansi (S6a/S6b)

> Bagian dari kontrak slice R1a. Model data: [`06`](06-erd-akuntansi.md). Pola umum procedure, error, idempotency, dan urutan langkah: kontrak R0 [`03`](../r0/03-kontrak-trpc.md). FR: FR-110–FR-114, FR-116, FR-119. Layar: SCR-026 (+ tab COA/mapping/kebijakan, DEF-R1A-32).

## 1. Permission

| Permission | Pakai | Status matriks R0 `05` |
|---|---|---|
| `accounting.read` | Semua procedure baca | Ada (R1a): Owner T, Tenant Admin T, Finance C, Auditor T |
| `accounting.mapping.manage` | Mapping, akun, kas/bank | Ada (R1a): Owner T, Finance C. Cakupan akun dan kas/bank: DEF-R1A-26 |
| `accounting.policy.approve` | Pengesahan internal kebijakan posting | **Baru** (DEC-R1A-06): Owner T saja |
| `accounting.journal.createManual` / `.approve` / `.reverse` | Jurnal manual [S6b] | Ada (R1a) |
| `accounting.export.create` | Ekspor [S6b] | Ada (R1a) |

Scope: semua procedure akuntansi company-scoped; scope efektif minimal `COMPANY` (matriks §1, #102). Aksi sensitif (3.1.2.4: perubahan mapping, jurnal manual/reversal, ekspor) diaudit.

## 2. Procedure

Semua mutation: `idempotencyKey` (api.md 10.4); update memakai `expectedUpdatedAt` (basi → `CONFLICT`). Uang = string desimal (ADR-011). Urutan: konteks → permission → (resource tidak ada → `NOT_FOUND`) → validasi → idempotency → aturan bisnis.

### 2.1 S6a

| Procedure | Permission | Input | Output | Error khas |
|---|---|---|---|---|
| `accounting.account.list` | `accounting.read` | `{ includeInactive?, type? }` | `Account[]` (dengan `isControl`, `mappedPurposes[]`) | |
| `accounting.account.create` | `accounting.mapping.manage` | `{ code, name, parentId, idempotencyKey }` | `Account` | `VALIDATION_FAILED` (kode/kelompok/parent), `CONFLICT` (kode ganda) |
| `accounting.account.update` | `accounting.mapping.manage` | `{ accountId, name?, status?, expectedUpdatedAt, idempotencyKey }` | `Account` | `INVALID_STATE_TRANSITION` (nonaktifkan akun yang dipetakan / header berisi akun aktif) |
| `accounting.cashBank.list` | `accounting.read` | `{ includeInactive? }` | `CashBankAccount[]` | |
| `accounting.cashBank.create` | `accounting.mapping.manage` | `{ kind, name, bankName?, accountNumber?, accountId, idempotencyKey }` | `CashBankAccount` (+ mapping `BANK` dibuat) | `VALIDATION_FAILED` (akun bukan ASSET detail), `CONFLICT` (akun sudah dipakai kas/bank lain) |
| `accounting.cashBank.update` | `accounting.mapping.manage` | `{ cashBankAccountId, name?, bankName?, accountNumber?, status?, expectedUpdatedAt, idempotencyKey }` | `CashBankAccount` | |
| `accounting.mapping.list` | `accounting.read` | `{ includeHistory? }` | `Mapping[]` (aktif; dengan histori bila diminta) | |
| `accounting.mapping.set` | `accounting.mapping.manage` | `{ purpose, accountId, warehouseId?, cashBankAccountId?, idempotencyKey }` | `Mapping` (versi baru) | `VALIDATION_FAILED` (tipe akun, purpose tak dikenal, dimensi salah), `INVALID_STATE_TRANSITION` (control/non-control campur) |
| `accounting.period.list` | `accounting.read` | `{ fiscalYear? }` | `Period[]` | |
| `accounting.policy.status` | `accounting.read` | `{}` | `{ activeVersion, reviewStatus, approval: { approvedBy, approvedAt } \| null, missingRequirements[] }` | |
| `accounting.policy.approve` | `accounting.policy.approve` | `{ policyVersionId, signerTitle, buildRef, checklistRef, aiReviewRef?, idempotencyKey }` | `PolicyApproval` | `INVALID_STATE_TRANSITION` (`missingRequirements` tidak kosong; detail di `details`), `CONFLICT` (sudah disahkan) |
| `accounting.journal.list` | `accounting.read` | `{ entryType?, sourceType?, from?, to?, cursor?, limit? }` | `Page<JournalSummary>` | |
| `accounting.journal.get` | `accounting.read` | `{ journalEntryId }` | `JournalEntry` (header + baris + akun) | `NOT_FOUND` |

### 2.2 S6b

| Procedure | Permission | Catatan |
|---|---|---|
| `accounting.journal.createManual` / `.updateDraft` / `.submit` | `accounting.journal.createManual` | Draft → `PENDING_APPROVAL`; control account → `CONTROL_ACCOUNT_LOCKED` |
| `accounting.journal.approve` / `.reject` | `accounting.journal.approve` | Approver ≠ pembuat kecuali satu approver aktif (`SELF_APPROVED`) |
| `accounting.journal.reverse` | `accounting.journal.reverse` | Hanya `MANUAL`; `SYSTEM` → `REVERSAL_NOT_ALLOWED` |
| `accounting.report.generalLedger` / `.trialBalance` / `.cashBook` | `accounting.read` | Definisi [`06`](06-erd-akuntansi.md) §8 |
| `accounting.export.create` | `accounting.export.create` | CSV jurnal/GL per rentang tanggal |

Bentuk input/output S6b dirinci ulang di PR kontrak S6b sebelum implementasinya.

## 3. Port domain (bukan tRPC)

`resolvePeriod`, `postSystemJournal`, `reverseSystemJournal` ([`06`](06-erd-akuntansi.md) §5) diekspor dari `@solva/domain` untuk modul pemilik transaksi dan dipakai di transaksi pemanggil. S3b mengganti `PRODUCTION_PORTS` inventory dengan port yang memanggil keduanya (P-12/P-13).

## 4. Pemetaan error database

| Sumber | Kode |
|---|---|
| `journal_entry_balanced` (deferred) | `INTERNAL_ERROR` (service sudah menyeimbangkan; pelanggaran = bug) |
| `journal_line_account_postable` | `VALIDATION_FAILED` |
| `journal_line_control_locked` | `CONTROL_ACCOUNT_LOCKED` |
| `journal_append_only` | `INTERNAL_ERROR` |
| `account_mapping_control_exclusive` | `INVALID_STATE_TRANSITION` |
| `account_mapping_type_match` | `VALIDATION_FAILED` |
| Unique kunci posting sumber | Replay di service; lolos → `CONFLICT` |
| Unique reversal | `REVERSAL_NOT_ALLOWED` |
| Periode tidak `OPEN` | `PERIOD_CLOSED` |

## 5. Layar (SCR-026)

- **S6a — tab "COA & mapping"** (DEF-R1A-32): daftar akun berpohon (header/detail, badge control dan purpose), tambah akun detail, ganti nama/nonaktif; daftar mapping purpose dengan status wajib, ganti akun (konfirmasi dampak: "posting berikutnya memakai akun baru; jurnal lama tidak berubah"); kas/bank.
- **S6a — tab "Kebijakan posting":** versi aktif, status review akuntan, daftar syarat yang belum terpenuhi, form pengesahan (Owner) dengan checklist C.1 sebagai teks yang harus dicentang semua.
- **S6a — tab "Jurnal" (baca):** daftar dan detail jurnal `SYSTEM`.
- **S6b:** jurnal manual (draft/approval), GL, TB, buku kas/bank, ekspor.
- Label laporan 3.1.15.1 di setiap laporan.

## 6. Keputusan terbuka

| ID | Pertanyaan | Default di kontrak | Dampak bila diubah |
|---|---|---|---|
| DEC-R1A-05 | Pembagian S6 | **Diputuskan 2026-12-19:** S6a → S3b → S6b | — |
| DEC-R1A-06 | Siapa yang mencatat pengesahan internal kebijakan posting | Permission baru `accounting.policy.approve`, Owner `T` saja (ADR-026: "Owner company") | Bila Finance juga boleh: tambah `C` untuk Finance |
| DEC-R1A-07 | Gerbang `POLICY_APPROVAL_REQUIRED` hanya di production atau di semua lingkungan | Semua lingkungan (lebih sederhana, uji mencerminkan production) | Bila hanya production: butuh penanda lingkungan deployment yang tepercaya |
