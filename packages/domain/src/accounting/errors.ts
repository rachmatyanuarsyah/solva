/**
 * Pemetaan error database akuntansi → kode error (kontrak R1a `07` §4).
 *
 * Dipakai lapisan yang memegang transaksi (procedure akuntansi, unit kerja modul
 * pemilik posting) setelah transaksi gagal. Error yang tidak dikenali dikembalikan
 * apa adanya (`null`) agar pemanggil memakai pemetaan umumnya.
 */
import { AppError, type ErrorCode } from '@solva/shared';

const BY_CONSTRAINT: Readonly<Record<string, { code: ErrorCode; message: string }>> = {
  journal_entry_balanced: { code: 'INTERNAL_ERROR', message: 'Jurnal tidak seimbang' },
  journal_line_account_postable: {
    code: 'VALIDATION_FAILED',
    message: 'Akun bukan akun detail aktif',
  },
  journal_line_control_locked: {
    code: 'CONTROL_ACCOUNT_LOCKED',
    message: 'Akun kontrol tidak dapat dipakai jurnal manual',
  },
  journal_append_only: { code: 'INTERNAL_ERROR', message: 'Jurnal bersifat append-only' },
  journal_period_open: { code: 'PERIOD_CLOSED', message: 'Periode akuntansi tidak terbuka' },
  journal_manual_transition: {
    code: 'INVALID_STATE_TRANSITION',
    message: 'Perubahan status jurnal tidak diizinkan',
  },
  journal_entries_manual_decision_ck: {
    code: 'INTERNAL_ERROR',
    message: 'Data keputusan jurnal tidak lengkap',
  },
  journal_entries_decision_reason_ck: {
    code: 'VALIDATION_FAILED',
    message: 'Alasan wajib 1–500 karakter',
  },
  account_mapping_control_exclusive: {
    code: 'INVALID_STATE_TRANSITION',
    message: 'Akun kontrol tidak dapat dipakai purpose lain',
  },
  account_mapping_type_match: {
    code: 'VALIDATION_FAILED',
    message: 'Tipe akun tidak sesuai purpose',
  },
  account_mapping_required: {
    code: 'INVALID_STATE_TRANSITION',
    message: 'Purpose wajib harus tetap punya mapping aktif',
  },
  account_mapping_append_only: { code: 'INTERNAL_ERROR', message: 'Mapping bersifat append-only' },
  account_mappings_bank_account_uq: {
    code: 'CONFLICT',
    message: 'Akun sudah dipakai kas/bank lain',
  },
  account_mappings_active_uq: {
    code: 'CONFLICT',
    message: 'Mapping berubah bersamaan; muat ulang',
  },
  account_mapping_change_requests_pending_uq: {
    code: 'CONFLICT',
    message: 'Sudah ada usulan mapping yang menunggu persetujuan',
  },
  journal_entries_reversal_uq: { code: 'REVERSAL_NOT_ALLOWED', message: 'Jurnal sudah dibalik' },
  // 07 §4: hampir tak terjangkau (advisory lock sumber); retry dengan isi sama menjadi replay.
  journal_entries_source_uq: {
    code: 'IDEMPOTENCY_CONFLICT',
    message: 'Sumber yang sama sudah diposting',
  },
  accounts_code_uq: { code: 'CONFLICT', message: 'Kode akun sudah dipakai' },
  accounts_immutable: {
    code: 'VALIDATION_FAILED',
    message: 'Hanya nama dan status akun yang dapat diubah',
  },
  accounts_mapped_active: {
    code: 'INVALID_STATE_TRANSITION',
    message: 'Akun masih dipetakan dan tidak dapat dinonaktifkan',
  },
  accounts_header_has_active_children: {
    code: 'INVALID_STATE_TRANSITION',
    message: 'Header masih punya akun detail aktif',
  },
  accounts_parent_header: {
    code: 'VALIDATION_FAILED',
    message: 'Induk akun harus header aktif berkelompok sama',
  },
  cash_bank_accounts_code_uq: { code: 'CONFLICT', message: 'Kode kas/bank sudah dipakai' },
  company_policy_approvals_kind_uq: {
    code: 'CONFLICT',
    message: 'Pengesahan jenis ini sudah dicatat',
  },
  companies_fiscal_year_lock: {
    code: 'INVALID_STATE_TRANSITION',
    message: 'Tahun buku sudah terkunci',
  },
  companies_fiscal_year_context: {
    code: 'VALIDATION_FAILED',
    message: 'Tahun buku hanya dapat diubah dari konteks company itu',
  },
  cash_bank_accounts_immutable: {
    code: 'VALIDATION_FAILED',
    message: 'Kode dan jenis kas/bank tidak dapat diubah',
  },
  accounting_periods_consistent: {
    code: 'VALIDATION_FAILED',
    message: 'Periode tidak sesuai tahun buku company',
  },
  accounting_periods_immutable: {
    code: 'INTERNAL_ERROR',
    message: 'Kunci periode tidak dapat diubah',
  },
  account_mapping_change_request_immutable: {
    code: 'INTERNAL_ERROR',
    message: 'Usulan mapping sudah diputuskan',
  },
  account_mapping_change_request_applied_match: {
    code: 'INTERNAL_ERROR',
    message: 'Mapping yang diterapkan tidak sesuai usulan',
  },
  journal_entries_manual_approval_ck: {
    code: 'INVALID_STATE_TRANSITION',
    message: 'Jurnal manual wajib diajukan dan disetujui orang lain',
  },
};

export function mapAccountingDbError(err: unknown, correlationId: string): AppError | null {
  if (typeof err !== 'object' || err === null) return null;
  const e = err as { code?: unknown; constraint?: unknown };
  if (typeof e.constraint !== 'string') return null;
  const hit = BY_CONSTRAINT[e.constraint];
  if (hit === undefined) return null;
  // Nama constraint (skema internal) tidak dikirim ke klien (pola mapDatabaseError).
  return new AppError(hit.code, hit.message, correlationId);
}
