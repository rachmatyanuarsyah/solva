/**
 * Tipe kontrak R1a S5a admin — `docs/contracts/r1a/10-kontrak-pembayaran.md` §4.2, §5 dan
 * bentuk keluaran handler domain (`packages/domain/src/payment/review.ts`). Uang = STRING
 * desimal (ADR-011); jumlah receipt = rupiah bulat.
 */

export const PAYMENT_PROCEDURES = {
  reviewQueue: 'payment.reviewQueue',
  get: 'payment.get',
  proofViewUrl: 'payment.proof.viewUrl',
  recordReceipt: 'payment.recordReceipt',
  rejectProof: 'payment.rejectProof',
} as const;

export const PROOF_STATUS_LABEL: Readonly<Record<string, string>> = {
  SUBMITTED: 'Menunggu review',
  ACCEPTED: 'Diterima',
  REJECTED: 'Ditolak',
};

export const PAYMENT_EVENT_LABEL: Readonly<Record<string, string>> = {
  REVIEW_SLA_BREACHED: 'Melewati SLA review',
  EXPIRED: 'Kedaluwarsa',
  LATE_PAYMENT_RECOVERED: 'Late payment dipulihkan',
  LATE_PAYMENT_REFUND: 'Late payment direfund',
  REFUND_PAID: 'Refund dibayar',
};

export interface ReviewQueueItem {
  readonly paymentId: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly storefrontId: string;
  readonly paymentStatus: string;
  readonly amountDue: string;
  readonly amountReceived: string;
  readonly proofId: string;
  readonly uploadedAt: string;
  readonly reviewStartedAt: string;
  readonly slaBreached: boolean;
  readonly hasDuplicate: boolean;
  readonly isLatePayment: boolean;
}

export interface ReviewQueuePage {
  readonly items: readonly ReviewQueueItem[];
  readonly nextCursor: string | null;
}

export interface PaymentProofView {
  readonly id: string;
  readonly status: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly uploadedBy: string;
  /** Bukti diunggah pengguna yang sedang login: receipt butuh alasan (DEC-R1A-36). */
  readonly uploadedByCaller: boolean;
  readonly uploadedAt: string;
  readonly rejectReason: string | null;
  readonly reviewedAt: string | null;
  readonly duplicateOrderNumbers: readonly string[];
  readonly duplicateOverrideReason: string | null;
  readonly selfVerificationReason: string | null;
}

export interface ReceiptBankAccount {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly bankName: string | null;
  readonly accountNumberLast4: string | null;
}

/** `OPENING_DEPOSIT` = pesanan lama yang dibayar sebelum memakai Solva (kontrak R1a `14` §4). */
export type PaymentMethod = 'MANUAL_TRANSFER' | 'OPENING_DEPOSIT';

/** Pengganti receipt untuk pesanan lama. */
export interface OpeningDepositView {
  readonly goods: string;
  readonly shipping: string;
  readonly recordedAt: string;
}

export interface PaymentDetail {
  readonly id: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly method: PaymentMethod;
  readonly openingDeposit: OpeningDepositView | null;
  readonly status: string;
  readonly amountDue: string;
  readonly amountReceived: string;
  readonly partiallyReceived: boolean;
  readonly deadlineAt: string;
  readonly underReviewSince: string | null;
  readonly paidAt: string | null;
  readonly proofs: readonly PaymentProofView[];
  readonly receipts: readonly {
    readonly id: string;
    readonly proofId: string;
    readonly amount: string;
    readonly cashBankAccountId: string;
    readonly transferDate: string;
    readonly senderName: string;
    readonly latePayment: boolean;
    readonly journalEntryId: string;
    readonly recordedAt: string;
  }[];
  readonly events: readonly {
    readonly eventType: string;
    readonly fromStatus: string | null;
    readonly toStatus: string | null;
    readonly actorType: string;
    readonly occurredAt: string;
  }[];
  readonly refunds: readonly {
    readonly id: string;
    readonly amount: string;
    readonly reason: string;
    readonly status: string;
    readonly transferredOn: string | null;
    readonly createdAt: string;
  }[];
  /** Pemegang `payment.recordReceipt` company-wide (scope yang ditegakkan server). */
  readonly canRecordReceipt: boolean;
  /** Kosong tanpa `payment.recordReceipt`. */
  readonly receiptAccounts: readonly ReceiptBankAccount[];
}

export interface RecordReceiptInput {
  readonly paymentId: string;
  readonly proofId: string;
  readonly amount: string;
  readonly cashBankAccountId: string;
  readonly transferDate: string;
  readonly senderName: string;
  readonly checklist: {
    readonly amount: boolean;
    readonly date: boolean;
    readonly account: boolean;
    readonly sender: boolean;
  };
  readonly duplicateOverrideReason?: string;
  /** Wajib bila bukti diunggah pemanggil sendiri (DEC-R1A-36), 10–500 karakter. */
  readonly selfVerificationReason?: string;
}

export interface RecordReceiptResult {
  readonly receiptId: string;
  readonly paymentStatus: string;
  readonly amountReceived: string;
  readonly orderStatus: string;
  readonly journalEntryId: string;
  readonly refundId: string | null;
}

/** Ringkasan bukti + receipt di `order.get` (`null` tanpa `payment.read`). */
export interface OrderPaymentProofs {
  readonly paymentId: string;
  readonly openingDeposit: OpeningDepositView | null;
  readonly amountReceived: string;
  readonly partiallyReceived: boolean;
  readonly proofs: readonly {
    readonly id: string;
    readonly status: string;
    readonly uploadedAt: string;
    readonly rejectReason: string | null;
  }[];
  readonly receipts: readonly {
    readonly id: string;
    readonly amount: string;
    readonly transferDate: string;
    readonly recordedAt: string;
  }[];
  readonly refunds: readonly {
    readonly id: string;
    readonly amount: string;
    readonly reason: string;
    readonly status: string;
    readonly transferredOn: string | null;
    readonly createdAt: string;
  }[];
}

export const REFUND_REASON_LABEL: Readonly<Record<string, string>> = {
  OVERPAYMENT: 'Kelebihan bayar',
  LATE_PAYMENT_UNRESERVABLE: 'Late payment, stok tidak tersedia',
  LATE_PAYMENT_OUT_OF_WINDOW: 'Late payment di luar jendela',
  ORDER_CANCELLED: 'Pesanan dibatalkan',
  LINE_CANCELLED: 'Sebagian barang dibatalkan',
};

export interface CancelOrderResult {
  readonly orderId: string;
  readonly orderStatus: 'CANCELLED';
  readonly paymentStatus: string | null;
  readonly refundId: string | null;
}
