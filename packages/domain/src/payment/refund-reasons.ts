/** Alasan refund penutup (`10` §2.5). Berkas daun: dipakai saat modul lain dimuat. */
export const CLOSING_REFUND_REASONS = [
  'LATE_PAYMENT_UNRESERVABLE',
  'LATE_PAYMENT_OUT_OF_WINDOW',
  'ORDER_CANCELLED',
] as const;
