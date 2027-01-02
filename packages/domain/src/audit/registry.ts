/**
 * Registry aksi audit — kontrak R1a `16` §3.2 [K].
 *
 * Setiap aksi punya kelompok, izin rincian, kalimat awam, dan daftar kunci snapshot. Hanya kunci
 * yang terdaftar dan bukan `internal` yang keluar ke tenant; kunci lain dibuang.
 */
import { EXPORT_DATASETS, isExportDataset } from '../export/registry.js';
import type { AuditAction } from './audit.js';

export const AUDIT_CATEGORIES = {
  ORDER: { label: 'Pesanan', permission: 'order.read' },
  PAYMENT: { label: 'Pembayaran', permission: 'payment.read' },
  REFUND: { label: 'Refund', permission: 'refund.read' },
  FULFILLMENT: { label: 'Pengiriman', permission: 'fulfillment.read' },
  INVENTORY: { label: 'Stok', permission: 'inventory.read' },
  PURCHASING: { label: 'Pembelian', permission: 'purchasing.read' },
  ACCOUNTING: { label: 'Akuntansi', permission: 'accounting.read' },
  CATALOG: { label: 'Katalog', permission: 'catalog.read' },
  PRICING: { label: 'Harga', permission: 'pricing.read' },
  STORE: { label: 'Pengaturan toko', permission: 'storefront.read' },
  CONTENT: { label: 'Konten toko', permission: 'cms.read' },
  CUSTOMER: { label: 'Akun customer', permission: 'customer.read' },
  /** Tanpa izin tambahan: `audit.read` saja. */
  DATA: { label: 'Data & ekspor', permission: null },
} as const;

export type AuditCategory = keyof typeof AUDIT_CATEGORIES;

/**
 * `internal`: dikenal tetapi tidak ditampilkan (id teknis). `cost`: juga butuh
 * `inventory.cost.read`. `count`: hanya jumlah isinya.
 */
export type AuditFieldKind =
  | 'internal'
  | 'text'
  | 'status'
  | 'bool'
  | 'number'
  | 'money'
  | 'cost'
  | 'count'
  | 'fields'
  | 'totals'
  | 'warehouse'
  | 'sku'
  /** Waktu, ditulis di zona waktu company aktif. */
  | 'instant'
  | 'purpose'
  | 'mediaPurpose'
  | 'report'
  | 'lineType'
  | 'category'
  | 'action'
  | 'dataset';

const F = (label: string, kind: AuditFieldKind = 'text') => ({ label, kind });
const INTERNAL = F('', 'internal');

export const AUDIT_FIELDS = {
  status: F('Status', 'status'),
  /** Disimpan untuk penelusuran (runbook pencabutan), tidak ditampilkan. */
  mediaAssetId: INTERNAL,
  mediaPurpose: F('Dipakai untuk', 'mediaPurpose'),
  domain: F('Domain'),
  slug: F('Alamat halaman'),
  orderStatus: F('Status pesanan', 'status'),
  paymentStatus: F('Status pembayaran', 'status'),
  billStatus: F('Status tagihan', 'status'),
  number: F('Nomor'),
  orderNumber: F('Nomor pesanan'),
  invoiceNumber: F('Nomor invoice'),
  code: F('Kode'),
  total: F('Total', 'money'),
  amount: F('Nominal', 'money'),
  amountReceived: F('Sudah diterima', 'money'),
  amountPaid: F('Sudah dibayar', 'money'),
  sellerAmount: F('Ditanggung toko', 'money'),
  passThroughAmount: F('Dari titipan ongkir', 'money'),
  flatFee: F('Tarif', 'money'),
  lineCount: F('Jumlah baris', 'number'),
  varianceLineCount: F('Baris berselisih', 'number'),
  orderCount: F('Jumlah pesanan', 'number'),
  rowCount: F('Jumlah baris', 'number'),
  version: F('Versi', 'number'),
  versionNo: F('Versi', 'number'),
  reasonLength: F('Panjang alasan (huruf)', 'number'),
  duplicateReasonLength: F('Panjang alasan bukti ganda (huruf)', 'number'),
  reason: F('Alasan'),
  lines: F('Jumlah baris', 'count'),
  remaining: F('Baris yang tidak diterima', 'count'),
  duplicateOrderIds: F('Pesanan dengan bukti sama', 'count'),
  locations: F('Jumlah lokasi', 'count'),
  changed: F('Yang diubah', 'fields'),
  opening: F('Pesanan lama', 'bool'),
  latePayment: F('Pembayaran terlambat', 'bool'),
  selfApproved: F('Disetujui pembuatnya', 'bool'),
  hasToken: F('Tautan pesanan aktif', 'bool'),
  showForTransfer: F('Tampil di instruksi transfer', 'bool'),
  isSellable: F('Dapat dijual', 'bool'),
  destination: F('Tujuan', 'status'),
  browserEnabled: F('Tag di browser', 'bool'),
  serverEnabled: F('Kirim dari server', 'bool'),
  paymentDeadlineAt: F('Batas bayar', 'instant'),
  transferredOn: F('Tanggal transfer'),
  paidOn: F('Tanggal bayar'),
  deliveredOn: F('Tanggal diterima'),
  deliveryBasis: F('Dasar tanggal diterima', 'status'),
  cutOverDate: F('Tanggal mulai'),
  courierCode: F('Kurir', 'status'),
  supplierType: F('Jenis supplier', 'status'),
  paymentTermDays: F('Termin (hari)', 'number'),
  accountType: F('Tipe akun', 'status'),
  accountCode: F('Kode akun'),
  accountNumberLast4: F('4 digit terakhir rekening'),
  kind: F('Jenis', 'status'),
  purpose: F('Kegunaan akun', 'purpose'),
  approvalKind: F('Jenis pengesahan', 'status'),
  from: F('Dari tanggal'),
  to: F('Sampai tanggal'),
  report: F('Laporan', 'report'),
  lineType: F('Jenis baris', 'lineType'),
  upserted: F('Harga ditambah atau diubah', 'number'),
  closed: F('Harga ditutup', 'number'),
  resumed: F('Harga dilanjutkan', 'number'),
  planCode: F('Paket'),
  category: F('Kelompok', 'category'),
  filterAction: F('Tindakan', 'action'),
  flag: F('Tanda', 'status'),
  allCompanies: F('Semua company', 'bool'),
  datasets: F('Jenis data', 'dataset'),
  warehouseId: F('Gudang', 'warehouse'),
  defaultWarehouseId: F('Gudang default', 'warehouse'),
  warehouseIds: F('Urutan gudang', 'warehouse'),
  skuId: F('Barang', 'sku'),
  quantityOnHand: F('Stok fisik', 'number'),
  quantityReserved: F('Stok dipesan', 'number'),
  averageCost: F('Harga pokok rata-rata', 'cost'),
  inventoryValue: F('Nilai persediaan', 'cost'),
  STOCK: F('Stok awal', 'totals'),
  CASH_BANK: F('Kas dan bank', 'totals'),
  CUSTOMER_DEPOSIT: F('Deposit customer', 'totals'),
  AP_OPEN: F('Utang supplier', 'totals'),
  GRNI_OPEN: F('Barang diterima belum ditagih', 'totals'),
  OTHER: F('Saldo lain', 'totals'),
  parameterKey: INTERNAL,
  replacedBy: INTERNAL,
  copiedFrom: INTERNAL,
  orderId: INTERNAL,
  paymentId: INTERNAL,
  proofId: INTERNAL,
  receiptId: INTERNAL,
  refundId: INTERNAL,
  invoiceId: INTERNAL,
  journalEntryId: INTERNAL,
  reversalOfEntryId: INTERNAL,
  postingId: INTERNAL,
  inventoryPostingId: INTERNAL,
  destinationId: INTERNAL,
  bankAccountId: INTERNAL,
  supplierId: INTERNAL,
  supplierBillId: INTERNAL,
  supplierBankAccountId: INTERNAL,
  purchaseOrderId: INTERNAL,
  cashBankAccountId: INTERNAL,
  fulfillmentId: INTERNAL,
  toFulfillmentId: INTERNAL,
  waiverId: INTERNAL,
  runId: INTERNAL,
  lastCostLedgerId: INTERNAL,
  actorId: INTERNAL,
  companyId: INTERNAL,
} as const satisfies Readonly<Record<string, { label: string; kind: AuditFieldKind }>>;

export type AuditFieldKey = keyof typeof AUDIT_FIELDS;

/** Nama awam untuk nilai `changed`. */
export const CHANGED_LABELS: Readonly<Record<string, string>> = {
  media: 'gambar',
  altText: 'teks alternatif',
  name: 'nama',
  status: 'status',
  bankName: 'nama bank',
  accountNumber: 'nomor rekening',
  accountHolder: 'nama pemilik rekening',
  showForTransfer: 'tampil di instruksi transfer',
  branchId: 'cabang',
  address: 'alamat',
  isSellable: 'dapat dijual',
  flatFee: 'tarif',
  pickupNote: 'catatan ambil di toko',
  sortOrder: 'urutan',
  privacyPolicyUrl: 'tautan kebijakan privasi',
  publicId: 'ID',
  secret: 'token',
  testEventCode: 'kode uji',
  browserEnabled: 'tag di browser',
  serverEnabled: 'kirim dari server',
  homeTitle: 'judul beranda',
  homeDescription: 'deskripsi beranda',
  blockAiCrawlers: 'larangan crawler AI',
};

export interface AuditActionSpec {
  readonly category: AuditCategory;
  /** Kata kerja untuk kalimat "{pelaku} {label} {nomor}". */
  readonly label: string;
  readonly keys: readonly AuditFieldKey[];
}

const A = (
  category: AuditCategory,
  label: string,
  ...keys: readonly AuditFieldKey[]
): AuditActionSpec => ({ category, label, keys });

const ADJUSTMENT = ['status', 'number', 'warehouseId', 'lineCount', 'postingId'] as const;
const COUNT = ['status', 'number', 'warehouseId', 'varianceLineCount', 'postingId'] as const;
const MANUAL = ['status', 'number', 'total', 'reversalOfEntryId'] as const;
const MAPPING = ['status', 'purpose', 'accountCode', 'warehouseId', 'cashBankAccountId'] as const;
const CASH_BANK = [
  'code',
  'kind',
  'status',
  'showForTransfer',
  'accountNumberLast4',
  'changed',
] as const;
const OPENING_TOTALS = [
  'STOCK',
  'CASH_BANK',
  'CUSTOMER_DEPOSIT',
  'AP_OPEN',
  'GRNI_OPEN',
  'OTHER',
] as const;
const DELIVERY = ['status', 'deliveredOn', 'deliveryBasis', 'reasonLength', 'orderId'] as const;

export const AUDIT_ACTIONS: Readonly<Record<AuditAction, AuditActionSpec>> = {
  'order.cancelled': A(
    'ORDER',
    'membatalkan pesanan',
    'status',
    'paymentStatus',
    'reasonLength',
    'refundId',
  ),
  'order.lines_cancelled': A(
    'ORDER',
    'membatalkan sebagian pesanan',
    'status',
    'lines',
    'reasonLength',
    'refundId',
  ),
  'order.access_token_revoked': A('ORDER', 'mematikan tautan pesanan', 'hasToken', 'reasonLength'),
  'order.manual.created': A(
    'ORDER',
    'membuat draf pesanan manual',
    'status',
    'orderNumber',
    'total',
    'lineCount',
    'opening',
  ),
  'order.manual.updated': A(
    'ORDER',
    'mengubah draf pesanan manual',
    'status',
    'total',
    'lineCount',
  ),
  'order.manual.discarded': A('ORDER', 'membuang draf pesanan manual', 'status'),
  'order.manual.placed': A(
    'ORDER',
    'menempatkan pesanan manual',
    'status',
    'total',
    'paymentDeadlineAt',
  ),
  'opening_balance.order_voided': A(
    'ORDER',
    'membatalkan pesanan lama',
    'status',
    'total',
    'reasonLength',
    'journalEntryId',
  ),

  'payment.receipt.recorded': A(
    'PAYMENT',
    'mencatat pembayaran',
    'status',
    'amountReceived',
    'latePayment',
    'proofId',
    'receiptId',
    'journalEntryId',
  ),
  'payment.receipt.self_verified': A(
    'PAYMENT',
    'mencatat pembayaran dari bukti yang diunggahnya sendiri',
    'reasonLength',
    'paymentId',
    'receiptId',
  ),
  'payment.proof.rejected': A('PAYMENT', 'menolak bukti transfer', 'status', 'paymentStatus'),
  'payment.proof.viewed': A('PAYMENT', 'membuka bukti transfer', 'paymentId'),
  'payment.proof.duplicate_override': A(
    'PAYMENT',
    'menerima bukti transfer yang sudah dipakai pesanan lain',
    'duplicateOrderIds',
    'paymentId',
  ),

  'refund.destination_set': A(
    'REFUND',
    'mengisi rekening tujuan refund',
    'version',
    'destinationId',
  ),
  'refund.destination_viewed': A('REFUND', 'melihat rekening tujuan refund', 'destinationId'),
  'refund.proof_viewed': A('REFUND', 'membuka bukti refund', 'refundId'),
  'refund.approved': A(
    'REFUND',
    'menyetujui refund',
    'status',
    'amount',
    'destinationId',
    'journalEntryId',
  ),
  'refund.paid': A(
    'REFUND',
    'mencatat pembayaran refund',
    'status',
    'paymentStatus',
    'amount',
    'transferredOn',
    'duplicateReasonLength',
    'proofId',
    'cashBankAccountId',
    'journalEntryId',
  ),
  'refund.failed': A('REFUND', 'menandai refund gagal', 'status', 'amount', 'reasonLength'),

  'config.parameter.updated': A(
    'FULFILLMENT',
    'mengubah prioritas gudang',
    'warehouseIds',
    'parameterKey',
  ),
  'fulfillment.allocated': A('FULFILLMENT', 'mengalokasikan pengiriman', 'status', 'orderStatus'),
  'fulfillment.split': A('FULFILLMENT', 'memecah pengiriman', 'status', 'lines', 'toFulfillmentId'),
  'fulfillment.exception': A(
    'FULFILLMENT',
    'menandai masalah pengiriman',
    'status',
    'reasonLength',
  ),
  'fulfillment.handed_over': A(
    'FULFILLMENT',
    'menyerahkan barang',
    'status',
    'orderStatus',
    'invoiceNumber',
    'invoiceId',
    'inventoryPostingId',
  ),
  'fulfillment.billing_waived': A(
    'FULFILLMENT',
    'menandai ongkir tidak akan ditagih',
    'reasonLength',
    'orderId',
    'waiverId',
  ),
  'shipment.booked': A(
    'FULFILLMENT',
    'mencatat pengiriman kurir',
    'status',
    'courierCode',
    'fulfillmentId',
    'orderId',
  ),
  'shipment.cancelled': A('FULFILLMENT', 'membatalkan pengiriman kurir', ...DELIVERY),
  'shipment.delivered': A('FULFILLMENT', 'menandai barang diterima', ...DELIVERY),
  'shipment.failed': A('FULFILLMENT', 'menandai pengiriman gagal', ...DELIVERY),
  'shipment.returned': A('FULFILLMENT', 'menandai barang kembali', ...DELIVERY),
  'shipment.recipient_viewed': A(
    'FULFILLMENT',
    'melihat alamat penerima',
    'fulfillmentId',
    'orderId',
  ),

  'inventory.reconciliation.requested': A('INVENTORY', 'meminta pemeriksaan stok'),
  'inventory.projection.rebuilt': A(
    'INVENTORY',
    'menghitung ulang stok',
    'skuId',
    'warehouseId',
    'quantityOnHand',
    'quantityReserved',
    'averageCost',
    'inventoryValue',
    'reason',
    'locations',
    'lastCostLedgerId',
    'runId',
  ),
  'inventory.adjustment.submitted': A('INVENTORY', 'mengajukan adjustment stok', ...ADJUSTMENT),
  'inventory.adjustment.approved': A('INVENTORY', 'menyetujui adjustment stok', ...ADJUSTMENT),
  'inventory.adjustment.rejected': A('INVENTORY', 'menolak adjustment stok', ...ADJUSTMENT),
  'inventory.adjustment.cancelled': A('INVENTORY', 'membatalkan adjustment stok', ...ADJUSTMENT),
  'inventory.stock_count.submitted': A('INVENTORY', 'mengajukan stock opname', ...COUNT),
  'inventory.stock_count.approved': A('INVENTORY', 'menyetujui stock opname', ...COUNT),
  'inventory.stock_count.posted': A('INVENTORY', 'memposting stock opname', ...COUNT),
  'inventory.stock_count.cancelled': A('INVENTORY', 'membatalkan stock opname', ...COUNT),
  'inventory.warehouse.created': A('INVENTORY', 'membuat gudang', 'code', 'status', 'isSellable'),
  'inventory.warehouse.updated': A(
    'INVENTORY',
    'mengubah gudang',
    'code',
    'status',
    'isSellable',
    'changed',
  ),
  'inventory.warehouse.default_changed': A(
    'INVENTORY',
    'mengganti gudang default',
    'defaultWarehouseId',
    'code',
  ),

  'supplier.created': A('PURCHASING', 'membuat supplier', 'status', 'supplierType'),
  'supplier.updated': A('PURCHASING', 'mengubah supplier', 'status', 'paymentTermDays'),
  'supplier.bank_account_set': A(
    'PURCHASING',
    'mengubah rekening supplier',
    'version',
    'bankAccountId',
  ),
  'purchase_order.created': A(
    'PURCHASING',
    'membuat PO',
    'status',
    'total',
    'lineCount',
    'supplierId',
  ),
  'purchase_order.updated': A(
    'PURCHASING',
    'mengubah PO',
    'status',
    'total',
    'lineCount',
    'supplierId',
  ),
  'purchase_order.approved': A('PURCHASING', 'menyetujui PO', 'status', 'total', 'selfApproved'),
  'purchase_order.cancelled': A('PURCHASING', 'membatalkan PO', 'status', 'reasonLength'),
  'purchase_order.closed': A('PURCHASING', 'menutup PO', 'status', 'remaining', 'reasonLength'),
  'goods_receipt.posted': A(
    'PURCHASING',
    'mencatat penerimaan barang',
    'status',
    'warehouseId',
    'lineCount',
    'purchaseOrderId',
    'postingId',
  ),
  'goods_receipt.reversed': A(
    'PURCHASING',
    'membalik penerimaan barang',
    'status',
    'reasonLength',
    'purchaseOrderId',
    'postingId',
  ),
  'supplier_bill.created': A(
    'PURCHASING',
    'membuat tagihan supplier',
    'total',
    'lineCount',
    'supplierId',
  ),
  'supplier_bill.updated': A(
    'PURCHASING',
    'mengubah tagihan supplier',
    'total',
    'lineCount',
    'supplierId',
  ),
  'supplier_bill.posted': A(
    'PURCHASING',
    'memposting tagihan supplier',
    'status',
    'total',
    'sellerAmount',
    'passThroughAmount',
    'journalEntryId',
  ),
  'supplier_bill.voided': A(
    'PURCHASING',
    'membatalkan tagihan supplier',
    'status',
    'total',
    'reasonLength',
    'journalEntryId',
  ),
  'supplier_payment.recorded': A(
    'PURCHASING',
    'mencatat pembayaran supplier',
    'amount',
    'paidOn',
    'billStatus',
    'amountPaid',
    'supplierBillId',
    'supplierBankAccountId',
    'cashBankAccountId',
    'journalEntryId',
  ),
  'supplier_payment.reversed': A(
    'PURCHASING',
    'membalik pembayaran supplier',
    'status',
    'billStatus',
    'amountPaid',
    'reasonLength',
    'supplierBillId',
    'journalEntryId',
  ),

  'opening_balance.created': A(
    'ACCOUNTING',
    'membuat saldo awal',
    'status',
    'cutOverDate',
    'lineCount',
    'copiedFrom',
  ),
  'opening_balance.updated': A(
    'ACCOUNTING',
    'mengubah saldo awal',
    'cutOverDate',
    'lineType',
    'lineCount',
    'total',
  ),
  'opening_balance.validated': A(
    'ACCOUNTING',
    'mengajukan saldo awal',
    'status',
    'cutOverDate',
    ...OPENING_TOTALS,
  ),
  'opening_balance.reopened': A('ACCOUNTING', 'membuka kembali saldo awal', 'status'),
  'opening_balance.approved': A('ACCOUNTING', 'menyetujui saldo awal', 'status', 'cutOverDate'),
  'opening_balance.cancelled': A('ACCOUNTING', 'membatalkan saldo awal', 'status', 'reasonLength'),
  'opening_balance.posted': A(
    'ACCOUNTING',
    'memposting saldo awal',
    'status',
    'cutOverDate',
    ...OPENING_TOTALS,
  ),
  'opening_balance.reversed': A(
    'ACCOUNTING',
    'membalik saldo awal',
    'status',
    'cutOverDate',
    'orderCount',
    'reasonLength',
  ),
  'journal.manual.submitted': A('ACCOUNTING', 'mengajukan jurnal manual', ...MANUAL),
  'journal.manual.approved': A('ACCOUNTING', 'menyetujui jurnal manual', ...MANUAL),
  'journal.manual.rejected': A('ACCOUNTING', 'menolak jurnal manual', ...MANUAL),
  'journal.manual.cancelled': A('ACCOUNTING', 'membatalkan jurnal manual', ...MANUAL),
  'journal.manual.reversal_submitted': A(
    'ACCOUNTING',
    'mengajukan pembalikan jurnal manual',
    ...MANUAL,
  ),
  'journal.manual.reversed': A('ACCOUNTING', 'menyetujui pembalikan jurnal manual', ...MANUAL),
  'accounting.mapping.proposed': A('ACCOUNTING', 'mengusulkan mapping akun', ...MAPPING),
  'accounting.mapping.approved': A('ACCOUNTING', 'menyetujui mapping akun', ...MAPPING),
  'accounting.mapping.rejected': A('ACCOUNTING', 'menolak mapping akun', ...MAPPING),
  'accounting.mapping.cancelled': A('ACCOUNTING', 'membatalkan usulan mapping akun', ...MAPPING),
  'accounting.policy.approved': A(
    'ACCOUNTING',
    'mengesahkan kebijakan akuntansi',
    'versionNo',
    'approvalKind',
  ),
  'accounting.account.created': A('ACCOUNTING', 'membuat akun', 'code', 'accountType', 'status'),
  'accounting.account.updated': A(
    'ACCOUNTING',
    'mengubah akun',
    'code',
    'accountType',
    'status',
    'changed',
  ),
  'accounting.cash_bank.created': A('ACCOUNTING', 'membuat rekening kas/bank', ...CASH_BANK),
  'accounting.cash_bank.updated': A('ACCOUNTING', 'mengubah rekening kas/bank', ...CASH_BANK),
  'accounting.exported': A(
    'ACCOUNTING',
    'mengunduh data akuntansi',
    'kind',
    'from',
    'to',
    'rowCount',
  ),

  'catalog.media.upload': A('CATALOG', 'mengunggah gambar', 'mediaPurpose', 'status'),
  'catalog.media.attach': A(
    'CATALOG',
    'menambah gambar produk',
    'changed',
    'mediaAssetId',
    'skuId',
  ),
  'catalog.media.reorder': A('CATALOG', 'mengurutkan gambar produk', 'changed'),
  'catalog.media.update': A(
    'CATALOG',
    'mengubah teks gambar produk',
    'changed',
    'mediaAssetId',
    'skuId',
  ),
  'catalog.media.remove': A('CATALOG', 'melepas gambar produk', 'changed', 'mediaAssetId', 'skuId'),
  'catalog.media.takedown': A('CATALOG', 'mencabut gambar dari toko', 'status'),

  'pricing.price_list.activated': A('PRICING', 'mengaktifkan daftar harga', 'status'),
  'pricing.price_list.archived': A('PRICING', 'mengarsipkan daftar harga', 'status', 'replacedBy'),
  'pricing.price_list.items_changed': A(
    'PRICING',
    'mengubah isi daftar harga',
    'status',
    'upserted',
    'closed',
    'resumed',
  ),

  'cms.content.save': A('CONTENT', 'menyimpan draf konten', 'kind', 'status', 'slug'),
  'cms.content.publish': A('CONTENT', 'menerbitkan konten', 'kind', 'status', 'slug'),
  'cms.content.archive': A('CONTENT', 'mengarsipkan konten', 'kind', 'status', 'slug'),
  'cms.seo.save': A('STORE', 'mengubah pengaturan SEO toko', 'changed'),

  'storefront.domain.add': A('STORE', 'menambah domain toko', 'domain', 'status'),
  'storefront.domain.verify': A('STORE', 'memeriksa DNS domain toko', 'domain', 'status'),
  'storefront.domain.set_primary': A('STORE', 'mengganti domain utama', 'domain', 'status'),
  'storefront.domain.remove': A('STORE', 'menghapus domain toko', 'domain', 'status'),
  'storefront.domain.status_changed': A('STORE', 'mengubah status domain toko', 'domain', 'status'),

  'shipping.method.created': A('STORE', 'membuat metode kirim', 'code', 'status', 'flatFee'),
  'shipping.method.updated': A(
    'STORE',
    'mengubah metode kirim',
    'code',
    'status',
    'flatFee',
    'changed',
  ),

  'analytics.settings.updated': A('STORE', 'mengubah pengaturan analytics toko', 'changed'),
  'analytics.destination.updated': A(
    'STORE',
    'mengubah tujuan analytics',
    'destination',
    'changed',
    'browserEnabled',
    'serverEnabled',
  ),
  'analytics.server_module.changed': A(
    'STORE',
    'mengubah pengiriman analytics dari server',
    'status',
  ),
  'analytics.consent.withdrawn': A('ORDER', 'menarik persetujuan pelacakan', 'reasonLength'),
  'analytics.delivery.retried': A('STORE', 'mengulang pengiriman analytics yang gagal', 'rowCount'),

  'report.exported': A('DATA', 'mengunduh laporan', 'report', 'lineType', 'rowCount'),
  'export.requested': A('DATA', 'meminta ekspor data', 'datasets'),
  'export.downloaded': A('DATA', 'mengunduh ekspor data', 'datasets'),
  'audit.exported': A(
    'DATA',
    'mengunduh audit log',
    'from',
    'to',
    'rowCount',
    'category',
    'filterAction',
    'flag',
    'allCompanies',
    'actorId',
    'companyId',
  ),
  'tenant.provisioned': A('DATA', 'menyiapkan tenant', 'planCode'),

  'customer.account.activated': A('CUSTOMER', 'mengaktifkan akun', 'status'),
  'customer.password.reset': A('CUSTOMER', 'mengatur ulang password', 'status'),
  'customer.password.changed': A('CUSTOMER', 'mengganti password', 'status'),
  'customer.order.claimed': A('CUSTOMER', 'menambahkan pesanan tamu ke akun', 'status'),
};

export const AUDIT_FLAGS: Readonly<Record<string, string>> = {
  SELF_APPROVED: 'Disetujui sendiri',
  DUPLICATE_PROOF: 'Bukti dipakai dua kali',
};

/** Nilai kode → kata awam. Kode yang tidak ada di sini ditampilkan apa adanya. */
export const STATUS_LABELS: Readonly<Record<string, string>> = {
  ...AUDIT_FLAGS,
  DRAFT: 'Draf',
  PAGE: 'Halaman',
  ARTICLE: 'Artikel',
  PUBLISHED: 'Terbit',
  PENDING: 'Menunggu',
  PENDING_APPROVAL: 'Menunggu persetujuan',
  SUBMITTED: 'Diajukan',
  VALIDATED: 'Diajukan',
  APPROVED: 'Disetujui',
  REJECTED: 'Ditolak',
  APPLIED: 'Diterapkan',
  POSTED: 'Diposting',
  REVERSED: 'Dibalik',
  CANCELLED: 'Dibatalkan',
  VOIDED: 'Dibatalkan',
  COUNTING: 'Sedang dihitung',
  ACTIVE: 'Aktif',
  INACTIVE: 'Nonaktif',
  REGISTERED: 'Terdaftar',
  DISABLED: 'Nonaktif',
  PENDING_VERIFICATION: 'Menunggu verifikasi',
  VERIFIED: 'Terverifikasi',
  GA4: 'Google Analytics',
  META: 'Meta',
  TIKTOK: 'TikTok',
  ARCHIVED: 'Diarsipkan',
  PLACED: 'Menunggu pembayaran',
  CONFIRMED: 'Dikonfirmasi',
  IN_FULFILLMENT: 'Diproses',
  PARTIALLY_FULFILLED: 'Dikirim sebagian',
  FULFILLED: 'Selesai dikirim',
  COMPLETED: 'Selesai',
  EXPIRED: 'Kedaluwarsa',
  UNDER_REVIEW: 'Diperiksa',
  PAID: 'Lunas',
  PARTIALLY_PAID: 'Dibayar sebagian',
  UNPAID: 'Belum dibayar',
  PARTIALLY_REFUNDED: 'Direfund sebagian',
  REFUNDED: 'Direfund',
  REQUESTED: 'Diminta',
  FAILED: 'Gagal',
  ACCEPTED: 'Diterima',
  ALLOCATED: 'Dialokasikan',
  PICKING: 'Diambil',
  PACKED: 'Dikemas',
  HANDED_OVER: 'Diserahkan',
  EXCEPTION: 'Bermasalah',
  BOOKED: 'Dipesan',
  DELIVERED: 'Diterima',
  RETURNED: 'Kembali',
  PARTIALLY_RECEIVED: 'Diterima sebagian',
  RECEIVED: 'Diterima',
  CLOSED: 'Ditutup',
  CASH: 'Kas',
  BANK: 'Bank',
  JOURNAL: 'Jurnal',
  GENERAL_LEDGER: 'Buku besar',
  INTERNAL: 'Internal',
  PRE_SIGNOFF_TEST: 'Uji sebelum pengesahan',
  ASSET: 'Aset',
  LIABILITY: 'Kewajiban',
  EQUITY: 'Ekuitas',
  REVENUE: 'Pendapatan',
  COGS: 'Harga pokok penjualan',
  EXPENSE: 'Beban',
  OTHER: 'Lainnya',
  VOID: 'Dibatalkan',
  RETURN_TO_SENDER: 'Kembali ke pengirim',
  ACTUAL: 'Bukti dari kurir',
  ASSUMED: 'Perkiraan',
  GOODS: 'Barang',
  COURIER: 'Kurir',
  SELF: 'Diantar sendiri',
};

export const PURPOSE_LABELS: Readonly<Record<string, string>> = {
  BANK: 'Kas dan bank',
  INVENTORY: 'Persediaan',
  INVENTORY_IN_TRANSIT: 'Persediaan dalam perjalanan',
  VAT_INPUT: 'PPN masukan',
  ACCOUNTS_PAYABLE: 'Utang supplier',
  GRNI: 'Barang diterima, belum ditagih',
  CUSTOMER_DEPOSIT: 'Deposit customer',
  UNIQUE_CODE_CLEARING: 'Kode unik',
  SHIPPING_PASS_THROUGH: 'Titipan ongkir',
  REFUND_PAYABLE: 'Utang refund',
  VAT_OUTPUT: 'PPN keluaran',
  OPENING_BALANCE_EQUITY: 'Ekuitas saldo awal',
  SALES_REVENUE: 'Penjualan',
  SALES_RETURNS: 'Retur penjualan',
  COGS: 'Harga pokok penjualan',
  SHIPPING_EXPENSE_SELLER: 'Ongkir ditanggung toko',
  INVENTORY_ADJUSTMENT: 'Selisih persediaan',
  PAYMENT_DIFFERENCE: 'Selisih pembayaran',
  INVENTORY_TRANSFER_LOSS: 'Kehilangan saat transfer stok',
  PURCHASE_PRICE_VARIANCE: 'Selisih harga pembelian',
  PAYMENT_UNIQUE_CODE_INCOME: 'Pendapatan kode unik',
  SHIPPING_PASS_THROUGH_SURPLUS: 'Kelebihan titipan ongkir',
  ROUNDING_DIFFERENCE: 'Selisih pembulatan',
};

export const REPORT_LABELS: Readonly<Record<string, string>> = {
  OPENING_BALANCE: 'Saldo awal',
  OPEN_DEPOSITS: 'Deposit customer terbuka',
  OPEN_GRNI: 'Barang diterima, belum ditagih',
  OPEN_PASS_THROUGH: 'Titipan ongkir terbuka',
  OPEN_PAYABLES: 'Utang supplier terbuka',
  VALUATION: 'Valuasi persediaan',
};

export const LINE_TYPE_LABELS: Readonly<Record<string, string>> = {
  STOCK: 'Stok awal',
  CASH_BANK: 'Kas dan bank',
  CUSTOMER_DEPOSIT: 'Deposit customer',
  AP_OPEN: 'Utang supplier',
  GRNI_OPEN: 'Barang diterima, belum ditagih',
  OTHER: 'Saldo lain',
};

/** Kata awam untuk satu nilai kode; `undefined` = kode tanpa label (diuji, AT-AUD-02). */
const MEDIA_PURPOSE_LABELS: Readonly<Record<string, string>> = {
  PRODUCT: 'Gambar produk',
  CONTENT: 'Gambar konten',
};

export function codeLabel(kind: AuditFieldKind, value: string): string | undefined {
  const map = {
    status: STATUS_LABELS,
    purpose: PURPOSE_LABELS,
    mediaPurpose: MEDIA_PURPOSE_LABELS,
    report: REPORT_LABELS,
    lineType: LINE_TYPE_LABELS,
  }[kind as string];
  if (map !== undefined) return map[value];
  if (kind === 'category') return AUDIT_CATEGORIES[value as AuditCategory]?.label;
  if (kind === 'dataset') return isExportDataset(value) ? EXPORT_DATASETS[value].label : undefined;
  if (kind === 'action') return AUDIT_ACTIONS[value as AuditAction]?.label;
  return undefined;
}
