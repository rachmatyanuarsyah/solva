/** Kontrak refund S9 — `docs/contracts/r1a/12-kontrak-refund.md` §3 (bentuk domain `refunds.ts`). */
import { formatDay } from './format.js';
import type { ReceiptBankAccount } from './contracts-payments.js';

export const REFUND_PROCEDURES = {
  list: 'refund.list',
  get: 'refund.get',
  setDestination: 'refund.setDestination',
  destination: 'refund.destination',
  approve: 'refund.approve',
  markPaid: 'refund.markPaid',
  markFailed: 'refund.markFailed',
  proofViewUrl: 'refund.proof.viewUrl',
} as const;

export type RefundStatus = 'REQUESTED' | 'APPROVED' | 'PAID' | 'FAILED';

export const REFUND_STATUS_LABEL: Readonly<Record<string, string>> = {
  REQUESTED: 'Diajukan',
  APPROVED: 'Disetujui, belum dibayar',
  PAID: 'Dibayar',
  FAILED: 'Transfer gagal',
};

/** Status refund di detail pesanan dan pembayaran. */
export function refundStatusText(r: {
  readonly status: string;
  readonly transferredOn: string | null;
}): string {
  if (r.status === 'PAID' && r.transferredOn !== null)
    return `dibayar ${formatDay(r.transferredOn)}`;
  return (REFUND_STATUS_LABEL[r.status] ?? r.status).toLowerCase();
}

export interface RefundListItem {
  readonly id: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly amount: string;
  readonly reason: string;
  readonly status: RefundStatus;
  readonly hasDestination: boolean;
  readonly createdAt: string;
}

export interface RefundListResult {
  readonly items: readonly RefundListItem[];
  readonly nextCursor: string | null;
}

/** Langkah berikutnya di antrean; `null` bila selesai. */
export function refundNextStep(
  r: Pick<RefundListItem, 'status' | 'hasDestination'>,
): string | null {
  switch (r.status) {
    case 'REQUESTED':
      return r.hasDestination ? 'Setujui' : 'Isi rekening customer';
    case 'APPROVED':
      return 'Transfer dan tandai dibayar';
    case 'FAILED':
      return 'Periksa rekening, setujui ulang';
    case 'PAID':
      return null;
  }
}

export type RefundActionReason =
  'STATE' | 'PERMISSION' | 'DESTINATION_REQUIRED' | 'SAME_PERSON' | 'PASS_THROUGH_MISMATCH';

export interface RefundActionState {
  readonly allowed: boolean;
  readonly reason: RefundActionReason | null;
  readonly selfApproved: boolean;
}

export interface RefundProofItem {
  readonly id: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly uploadedAt: string;
  /** Diunggah sejak persetujuan terakhir. */
  readonly current: boolean;
  readonly used: boolean;
}

export interface RefundDetail {
  readonly id: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly paymentId: string;
  readonly amount: string;
  readonly shippingAmount: string | null;
  readonly reason: string;
  readonly status: RefundStatus;
  readonly createdActorType: string;
  readonly createdByName: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly destination: {
    readonly id: string;
    readonly bankName: string;
    readonly accountNumberLast4: string;
    readonly accountHolderMasked: string;
    readonly setByName: string;
    readonly setAt: string;
  } | null;
  readonly approvedByName: string | null;
  readonly approvedAt: string | null;
  readonly paidByName: string | null;
  readonly paidAt: string | null;
  readonly transferredOn: string | null;
  readonly failureReason: string | null;
  readonly approvalImpact: {
    readonly deposit: string;
    readonly shipping: string;
    readonly payable: string;
    readonly rounding: string;
  } | null;
  readonly proofs: readonly RefundProofItem[];
  readonly events: readonly {
    readonly type: string;
    readonly fromStatus: string | null;
    readonly toStatus: string | null;
    readonly actorName: string | null;
    readonly reason: string | null;
    readonly occurredAt: string;
  }[];
  readonly actions: {
    readonly setDestination: RefundActionState;
    readonly approve: RefundActionState;
    readonly markPaid: RefundActionState;
    readonly markFailed: RefundActionState;
    readonly viewSensitive: boolean;
  };
  readonly bankAccounts: readonly ReceiptBankAccount[];
}

export interface RefundDestinationFull {
  readonly destinationId: string;
  readonly bankName: string;
  readonly accountNumber: string;
  readonly accountHolder: string;
}

/** Alasan server yang berarti data di layar basi: muat ulang, lalu minta diperiksa lagi. */
export const REFUND_STALE_REASONS: ReadonlySet<unknown> = new Set([
  'STALE_REFUND',
  'DESTINATION_CHANGED',
  'REFUND_STATE',
]);

/** Batas server: bukti sejak persetujuan terakhir (`12` §2.3). */
export const REFUND_PROOF_LIMIT = 10;

type RefusalReason = Exclude<RefundActionReason, 'STATE'>;

/** Teks saat aksi tidak tersedia; `STATE` tidak ditampilkan (bagiannya disembunyikan). */
export const APPROVE_REFUSAL: Readonly<Record<RefusalReason, string>> = {
  PERMISSION: 'Refund disetujui oleh Owner atau Finance.',
  DESTINATION_REQUIRED: 'Refund dapat disetujui setelah rekening customer diisi.',
  SAME_PERSON:
    'Anda membuat refund ini atau mengisi rekeningnya, jadi orang lain yang harus menyetujui.',
  PASS_THROUGH_MISMATCH:
    'Titipan ongkir pesanan ini belum lengkap, jadi refund belum dapat disetujui. Hubungi pengelola sistem.',
};
export const PAY_REFUSAL: Readonly<
  Record<Extract<RefusalReason, 'PERMISSION' | 'SAME_PERSON'>, string>
> = {
  PERMISSION: 'Refund dibayar oleh Owner atau Finance.',
  SAME_PERSON: 'Anda yang menyetujui refund ini, jadi orang lain yang harus menandai dibayar.',
};
