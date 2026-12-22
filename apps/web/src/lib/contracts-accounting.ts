/**
 * Tipe kontrak R1a slice 6a — salinan `docs/contracts/r1a/07-kontrak-trpc-akuntansi.md`
 * §2.1 dan bentuk keluaran handler domain `packages/domain/src/accounting/admin.ts`.
 *
 * Uang adalah STRING desimal (ADR-011).
 */

export type AccountType =
  'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'COGS' | 'EXPENSE' | 'OTHER';
export type NormalBalance = 'DEBIT' | 'CREDIT' | 'BOTH';

export interface Account {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly accountType: AccountType;
  readonly normalBalance: NormalBalance | null;
  readonly isContra: boolean;
  readonly isHeader: boolean;
  readonly parentId: string | null;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly templateCode: string | null;
  readonly isControl: boolean;
  readonly mappedPurposes: readonly string[];
  readonly updatedAt: string;
}

export interface CashBankAccount {
  readonly id: string;
  readonly code: string;
  readonly kind: 'CASH' | 'BANK';
  readonly name: string;
  readonly bankName: string | null;
  readonly accountNumber: string | null;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly accountId: string | null;
  readonly accountCode: string | null;
  readonly pendingRequestId: string | null;
  readonly updatedAt: string;
}

export interface Mapping {
  readonly id: string;
  readonly purpose: string;
  readonly warehouseId: string | null;
  readonly cashBankAccountId: string | null;
  readonly accountId: string;
  readonly accountCode: string;
  readonly accountName: string;
  readonly version: number;
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly isControl: boolean;
  readonly requiredR1a: boolean;
}

export interface MappingChangeRequest {
  readonly id: string;
  readonly purpose: string;
  readonly warehouseId: string | null;
  readonly cashBankAccountId: string | null;
  readonly accountId: string;
  readonly accountCode: string;
  readonly reason: string;
  readonly status: 'PENDING' | 'APPLIED' | 'REJECTED' | 'CANCELLED';
  readonly requestedBy: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly approvalFlag: 'SELF_APPROVED' | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MappingList {
  readonly mappings: readonly Mapping[];
  readonly pendingRequests: readonly MappingChangeRequest[];
}

export type ApprovalKind = 'INTERNAL' | 'PRE_SIGNOFF_TEST';

export interface PolicyApproval {
  readonly policyVersionId: string;
  readonly approvalKind: ApprovalKind;
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly signerTitle: string;
  readonly buildRef: string;
  readonly checklistRef: string;
  readonly aiReviewRef: string | null;
}

export interface PolicyVersionRef {
  readonly id: string;
  readonly versionNo: number;
  readonly effectiveFrom: string;
}

export interface PolicyStatus {
  readonly activeVersion: PolicyVersionRef;
  readonly upcomingVersions: readonly PolicyVersionRef[];
  readonly reviewStatus: 'NOT_REVIEWED' | 'ACCOUNTANT_REVIEWED';
  readonly approvals: readonly PolicyApproval[];
  readonly approved: boolean;
  readonly acceptedApprovalKinds: readonly ApprovalKind[];
  readonly missingRequirements: readonly { readonly code: string; readonly detail?: string }[];
}

export interface JournalSummary {
  readonly id: string;
  readonly journalNumber: string | null;
  readonly entryType: 'SYSTEM' | 'MANUAL';
  readonly status: string;
  readonly documentDate: string;
  readonly postedAt: string | null;
  readonly description: string;
  readonly sourceType: string | null;
  readonly sourceId: string | null;
  readonly postingPurpose: string | null;
  readonly reversalOfEntryId: string | null;
  readonly reversedByEntryId: string | null;
  readonly totalDebit: string;
  readonly periodStart: string | null;
}

export interface JournalLine {
  readonly lineNo: number;
  readonly accountId: string;
  readonly accountCode: string;
  readonly accountName: string;
  readonly debit: string;
  readonly credit: string;
  readonly description: string | null;
  readonly warehouseId: string | null;
  readonly cashBankAccountId: string | null;
  readonly postingPurpose: string | null;
}

export interface JournalEntry extends JournalSummary {
  readonly policyVersionId: string | null;
  readonly createdBy: string;
  readonly lines: readonly JournalLine[];
}

export const ACCOUNTING_PROCEDURES = {
  accountList: 'accounting.account.list',
  accountCreate: 'accounting.account.create',
  accountUpdate: 'accounting.account.update',
  cashBankList: 'accounting.cashBank.list',
  cashBankCreate: 'accounting.cashBank.create',
  cashBankUpdate: 'accounting.cashBank.update',
  mappingList: 'accounting.mapping.list',
  mappingPropose: 'accounting.mapping.propose',
  mappingApprove: 'accounting.mapping.approve',
  mappingReject: 'accounting.mapping.reject',
  mappingCancel: 'accounting.mapping.cancel',
  policyStatus: 'accounting.policy.status',
  policyApprove: 'accounting.policy.approve',
  journalList: 'accounting.journal.list',
  journalGet: 'accounting.journal.get',
} as const;

/** Label purpose (kontrak 06 §3); kode tetap ditampilkan di samping label. */
export const PURPOSE_LABEL: Record<string, string> = {
  BANK: 'Kas/bank',
  INVENTORY: 'Persediaan',
  ACCOUNTS_PAYABLE: 'Utang usaha',
  GRNI: 'Barang diterima belum ditagih',
  CUSTOMER_DEPOSIT: 'Uang muka pelanggan',
  UNIQUE_CODE_CLEARING: 'Penampung kode unik',
  SHIPPING_PASS_THROUGH: 'Titipan ongkir',
  REFUND_PAYABLE: 'Utang refund',
  OPENING_BALANCE_EQUITY: 'Ekuitas saldo awal',
  SALES_REVENUE: 'Pendapatan penjualan',
  COGS: 'HPP',
  SHIPPING_EXPENSE_SELLER: 'Beban ongkir ditanggung penjual',
  INVENTORY_ADJUSTMENT: 'Selisih persediaan',
  PAYMENT_DIFFERENCE: 'Selisih pembayaran',
  PAYMENT_UNIQUE_CODE_INCOME: 'Pendapatan kode unik',
  SHIPPING_PASS_THROUGH_SURPLUS: 'Selisih lebih titipan ongkir',
  ROUNDING_DIFFERENCE: 'Selisih pembulatan',
};

export const ACCOUNT_TYPE_LABEL: Record<AccountType, string> = {
  ASSET: 'Aset',
  LIABILITY: 'Liabilitas',
  EQUITY: 'Ekuitas',
  REVENUE: 'Pendapatan',
  COGS: 'HPP',
  EXPENSE: 'Beban',
  OTHER: 'Lain-lain',
};

export const REQUIREMENT_LABEL: Record<string, string> = {
  MAPPING_MISSING: 'Mapping wajib belum ada',
  MAPPING_REQUEST_PENDING: 'Masih ada usulan mapping yang menunggu persetujuan',
  BANK_ACCOUNT_NOT_RENAMED: 'Akun bank template (1-1201) belum diganti nama sesuai rekening',
};

/**
 * Checklist C.1 (docs/accounting/posting-signoff-checklist.md) — semua wajib dicentang.
 * Teks diringkas; rujukan lengkap ada di dokumen itu.
 */
export const SIGNOFF_CHECKLIST: readonly string[] = [
  'Nama akun bank dan kas sesuai rekening nyata; seluruh mapping purpose R1a terisi.',
  'Saya memahami dan menerima keputusan perlakuan posting di C.1 (pengakuan pendapatan/HPP saat serah ke kurir, uang muka pelanggan, ongkir titipan, kode unik, selisih harga beli, rata-rata tertimbang per gudang, larangan jurnal manual ke akun kontrol).',
  'Contoh C.3 diuji di staging dan saldo akhir setiap akun sama dengan tabel.',
  'Saldo awal (bila ada) diimpor di staging; trial balance seimbang dan Ekuitas Saldo Awal masuk akal.',
  'Seluruh test akuntansi R1a di roadmap 17.3 lulus pada build yang akan dirilis.',
  'Company berstatus non-PKP; modul tax.vat DISABLED.',
  'Laporan review agen AI atas cakupan C.2 dilampirkan dan setiap catatannya sudah ditanggapi.',
];
