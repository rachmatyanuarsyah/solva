/**
 * Registry ekspor data company — kontrak R1a `16` §4 [K] (FR-008, DEC-R1A-108–122).
 *
 * Memutuskan SETIAP tabel dan kolom schema: ikut di jenis data mana, atau tidak ikut dan alasannya.
 * Uji membandingkannya dengan schema (AT-EXP-03); tabel atau kolom baru wajib diputuskan di sini.
 * Jangan pernah memasukkan kolom yang disembunyikan layar dari pemegang izin jenis datanya.
 */
export const EXPORT_FORMAT_VERSION = 1;

interface DatasetSpec {
  readonly label: string;
  readonly description: string;
  /** Semua wajib dipegang dengan scope efektif minimal COMPANY, selain `export.create`. */
  readonly permissions: readonly string[];
  /** Memuat kontak orang: layar memperingatkan. */
  readonly personal?: true;
}

export const EXPORT_DATASETS = {
  catalog: {
    label: 'Katalog',
    description: 'Produk, varian, SKU, barcode, satuan, kategori, merek, dan daftar foto.',
    permissions: ['catalog.read'],
  },
  pricing: {
    label: 'Harga',
    description: 'Price list dan harganya.',
    permissions: ['pricing.read'],
  },
  content: {
    label: 'Konten toko',
    description: 'Halaman, artikel, versi yang terbit, dan pengaturan SEO.',
    permissions: ['cms.read'],
  },
  customer: {
    label: 'Customer',
    description: 'Akun customer, penerima dan alamat per order, dan nama pengirim transfer.',
    permissions: ['customer.read'],
    personal: true,
  },
  order: {
    label: 'Order',
    description:
      'Order, barisnya, riwayat status, sumber kunjungan, metode kirim, channel, dan storefront.',
    permissions: ['order.read'],
  },
  fulfillment: {
    label: 'Pengiriman',
    description: 'Fulfillment, shipment, nomor resi, dan riwayat status.',
    permissions: ['fulfillment.read'],
  },
  payment: {
    label: 'Pembayaran',
    description: 'Payment, uang yang diterima, riwayat status, dan deposit saldo awal.',
    permissions: ['payment.read'],
  },
  refund: {
    label: 'Refund',
    description: 'Refund dan riwayat statusnya, tanpa rekening tujuan.',
    permissions: ['refund.read'],
  },
  inventory: {
    label: 'Stok',
    description: 'Gudang, lokasi, saldo, pergerakan, reservasi, adjustment, dan stok opname.',
    permissions: ['inventory.read'],
  },
  inventoryCost: {
    label: 'Nilai persediaan',
    description: 'Harga pokok, ledger dan saldo biaya, hitung ulang, dan pemeriksaan stok.',
    permissions: ['inventory.cost.read'],
  },
  purchasing: {
    label: 'Pembelian',
    description: 'Supplier dan kontaknya, PO, penerimaan, tagihan, pembayaran, dan ongkir.',
    permissions: ['purchasing.read'],
    personal: true,
  },
  accounting: {
    label: 'Akuntansi',
    description: 'Akun, kas dan bank, periode, jurnal, invoice, dan dokumen saldo awal.',
    permissions: ['accounting.read', 'accounting.export.create'],
  },
} as const satisfies Readonly<Record<string, DatasetSpec>>;

export type ExportDataset = keyof typeof EXPORT_DATASETS;
export const EXPORT_DATASET_KEYS = Object.keys(EXPORT_DATASETS) as readonly ExportDataset[];
export const isExportDataset = (v: unknown): v is ExportDataset =>
  typeof v === 'string' && Object.hasOwn(EXPORT_DATASETS, v);

/** Alasan sebuah kolom atau tabel tidak ikut. */
export const SKIP_REASONS = {
  SCOPE: 'tenant dan company sudah tertulis di manifest',
  FREE_TEXT: 'teks bebas yang diketik staf; dapat memuat nama atau telepon customer',
  OPEN_JSON: 'kunci dan isinya bebas diketik, jadi tidak dapat diputuskan per kunci',
  SECRET: 'hash, token, kunci, atau rekening bank',
  PROOF: 'data berkas bukti',
  CUSTOMER: 'catatan alamat yang diketik customer',
  TRACKING: 'consent dan identitas pelacakan pengunjung',
  INTERNAL: 'data teknis platform',
  DERIVED: 'turunan dari kolom atau tabel lain yang ikut',
  SETTINGS: 'pengaturan tenant, company, atau platform',
  IDENTITY: 'pengguna, role, atau sesi',
  OTHER_EXPORT: 'punya unduhan sendiri',
} as const;
export type SkipReason = keyof typeof SKIP_REASONS;

export interface ExportFileSpec {
  readonly dataset: ExportDataset;
  /** Nama berkas tanpa folder dan akhiran; default nama tabel. */
  readonly file?: string;
  /** Nama kolom dipisah spasi, dipakai juga sebagai kepala CSV. */
  readonly columns: string;
  /** Kolom CSV dari satu kunci jsonb: nama → [kolom, ...jalur]. */
  readonly json?: Readonly<Record<string, readonly [string, ...string[]]>>;
  /** Kolom yang hanya keluar 4 karakter terakhir: nama CSV → kolom. */
  readonly last4?: Readonly<Record<string, string>>;
  /** Syarat SQL tetap; bukan masukan pengguna. */
  readonly where?: string;
}

export interface ExportTableSpec {
  readonly files: readonly ExportFileSpec[];
  readonly skip?: Readonly<Record<string, SkipReason>>;
  /** Kunci (atau `kunci.anak`) kolom jsonb yang tidak ikut; yang ikut dibaca dari `json`. */
  readonly skipKeys?: Readonly<Record<string, Readonly<Record<string, SkipReason>>>>;
}

const one = (
  dataset: ExportDataset,
  columns: string,
  skip?: Readonly<Record<string, SkipReason>>,
): ExportTableSpec => ({ files: [{ dataset, columns }], ...(skip === undefined ? {} : { skip }) });

/** `tenant_id` dan `company_id` setiap tabel tidak ditulis ulang (`SCOPE`). */
export const EXPORT_TABLES: Readonly<Record<string, ExportTableSpec | SkipReason>> = {
  // --- Katalog dan harga ---------------------------------------------------
  products: one(
    'catalog',
    'id name slug description primary_category_id brand_id seo_title seo_description status deleted_at created_by created_at updated_at',
    { attributes: 'OPEN_JSON', search_document: 'DERIVED' },
  ),
  product_variants: one(
    'catalog',
    'id product_id name sort_order status created_by created_at updated_at',
    { option_values: 'OPEN_JSON' },
  ),
  skus: one(
    'catalog',
    'id product_id variant_id sku_code name base_uom_id track_inventory base_price tax_category weight_grams length_mm width_mm height_mm status deleted_at created_by created_at updated_at',
  ),
  sku_barcodes: one('catalog', 'id sku_id barcode created_by created_at'),
  uoms: one('catalog', 'id code name status created_by created_at updated_at'),
  sku_uom_conversions: one(
    'catalog',
    'id sku_id base_uom_id uom_id conversion_to_base created_by created_at updated_at',
  ),
  categories: one(
    'catalog',
    'id parent_id name slug description sort_order status deleted_at created_by created_at updated_at',
  ),
  product_categories: one('catalog', 'id product_id category_id created_by created_at'),
  brands: one('catalog', 'id name slug status deleted_at created_by created_at updated_at'),
  product_media: one(
    'catalog',
    'id product_id sku_id object_key alt_text sort_order created_by created_at updated_at',
    // Berkas gambar dan rendition tidak diekspor (kontrak R1a `20` §6).
    { media_asset_id: 'INTERNAL' },
  ),
  media_assets: 'INTERNAL',
  media_renditions: 'DERIVED',
  price_lists: one(
    'pricing',
    'id channel_id name currency rounding_rule status activated_at created_by created_at updated_at',
  ),
  price_list_items: one(
    'pricing',
    'id price_list_id sku_id price min_qty effective_from effective_until created_by created_at updated_at',
  ),

  // --- Konten (kontrak R1a `20` §6) ----------------------------------------
  content_items: one(
    'content',
    'id storefront_id kind status slug page_role published_revision_id first_published_at created_by created_at updated_at',
    { draft_revision_id: 'INTERNAL' },
  ),
  content_revisions: {
    files: [
      {
        dataset: 'content',
        columns:
          'id content_item_id slug page_role title summary body category_label author_name seo_title seo_description created_by created_at',
        // Draf dan revisi lama tidak ikut; hanya yang sedang ditunjuk sebagai terbit.
        where:
          "EXISTS (SELECT 1 FROM content_items i WHERE i.published_revision_id = content_revisions.id AND i.status = 'PUBLISHED')",
      },
    ],
    skip: { cover_asset_id: 'INTERNAL' },
  },
  storefront_seo_settings: one(
    'content',
    'id storefront_id home_title home_description block_ai_crawlers created_by created_at updated_at',
  ),

  // --- Customer dan order --------------------------------------------------
  customer_accounts: one(
    'customer',
    'id email full_name phone kind activated_at created_at updated_at',
    { email_normalized: 'DERIVED' },
  ),
  // S2b (kontrak r1a 18 §2): alamat tersimpan ikut jenis "Customer"; kredensial dan
  // permintaan tautan tidak pernah diekspor [K].
  customer_addresses: one(
    'customer',
    'id customer_account_id label recipient_name phone line1 line2 district city province postal_code is_default last_used_at created_at updated_at',
    { note: 'CUSTOMER' },
  ),
  customer_credentials: 'SECRET',
  customer_access_requests: 'SECRET',
  orders: {
    files: [
      {
        dataset: 'order',
        columns:
          'id storefront_id channel_id order_number customer_account_id shipping_method_id status placed_at payment_deadline_at currency subtotal_amount discount_amount tax_amount prices_include_tax shipping_amount unique_code_amount total_amount is_opening opening_locked account_linked_at created_actor_type created_by created_at updated_at',
      },
      {
        dataset: 'customer',
        file: 'order_recipients',
        columns: 'id customer_account_id',
        json: {
          customer_name: ['snapshot', 'customer', 'fullName'],
          customer_email: ['snapshot', 'customer', 'email'],
          customer_phone: ['snapshot', 'customer', 'phone'],
          recipient_name: ['snapshot', 'address', 'recipientName'],
          recipient_phone: ['snapshot', 'address', 'phone'],
          address_line1: ['snapshot', 'address', 'line1'],
          address_line2: ['snapshot', 'address', 'line2'],
          district: ['snapshot', 'address', 'district'],
          city: ['snapshot', 'address', 'city'],
          province: ['snapshot', 'address', 'province'],
          postal_code: ['snapshot', 'address', 'postalCode'],
        },
      },
    ],
    skip: {
      checkout_email_hash: 'SECRET',
      checkout_device_hash: 'SECRET',
      checkout_ip_hash: 'SECRET',
      access_token_hash: 'SECRET',
      opening_editors: 'INTERNAL',
    },
    skipKeys: {
      snapshot: {
        'address.note': 'CUSTOMER',
        draft: 'INTERNAL',
        paymentDeadlineAt: 'DERIVED',
        paymentMethod: 'DERIVED',
        policy: 'INTERNAL',
        pricing: 'INTERNAL',
        shippingMethod: 'DERIVED',
        source: 'INTERNAL',
        storefrontId: 'DERIVED',
        tax: 'DERIVED',
        uniqueCodeMode: 'DERIVED',
      },
    },
  },
  order_lines: {
    files: [
      {
        dataset: 'order',
        columns:
          'id order_id line_no sku_id product_id sku_code product_name sku_name track_inventory qty qty_cancelled unit_price price_source price_list_id price_list_item_id line_gross_amount discount_amount tax_amount line_net_amount warehouse_id created_at',
      },
      {
        dataset: 'inventoryCost',
        file: 'order_line_cost_estimates',
        columns: 'id order_id sku_id estimated_unit_cost',
      },
    ],
  },
  order_status_history: one(
    'order',
    'id order_id from_status to_status actor_type actor_id occurred_at',
    { reason: 'FREE_TEXT' },
  ),
  shipping_methods: one(
    'order',
    'id storefront_id code name method_type flat_fee status sort_order created_by created_at updated_at',
    { pickup_note: 'FREE_TEXT' },
  ),
  channels: one('order', 'id code name status created_by created_at updated_at'),
  storefronts: one('order', 'id channel_id name kind status created_by created_at updated_at'),

  // --- Pengiriman ----------------------------------------------------------
  fulfillments: one(
    'fulfillment',
    'id order_id warehouse_id fulfillment_number status split_from_id handed_over_at handed_over_by inventory_posting_id sales_invoice_id created_by created_at updated_at',
    { exception_reason: 'FREE_TEXT' },
  ),
  fulfillment_lines: one(
    'fulfillment',
    'id fulfillment_id order_id order_line_id sku_id qty qty_cancelled reservation_id created_at updated_at',
  ),
  fulfillment_events: {
    files: [
      {
        dataset: 'fulfillment',
        columns:
          'id fulfillment_id event_type from_status to_status actor_type actor_id occurred_at',
        json: {
          from_fulfillment_id: ['data', 'fromFulfillmentId'],
          to_fulfillment_id: ['data', 'toFulfillmentId'],
        },
      },
    ],
    skip: { reason: 'FREE_TEXT' },
    skipKeys: { data: { lines: 'DERIVED' } },
  },
  shipments: one(
    'fulfillment',
    'id order_id fulfillment_id status courier_code courier_name tracking_number booked_at booked_by delivery_basis delivered_on created_by created_at updated_at',
    { tracking_key: 'DERIVED', status_reason: 'FREE_TEXT' },
  ),
  shipment_events: one(
    'fulfillment',
    'id shipment_id from_status to_status delivery_basis delivered_on actor_type actor_id occurred_at',
    { reason: 'FREE_TEXT' },
  ),

  // --- Pembayaran dan refund -----------------------------------------------
  payments: one(
    'payment',
    'id order_id method status amount_due amount_received unique_code_mode unique_code deadline_at partially_received under_review_since paid_at expired_at cancelled_at created_at updated_at',
  ),
  payment_receipts: {
    files: [
      {
        dataset: 'payment',
        columns:
          'id payment_id amount cash_bank_account_id transfer_date late_payment journal_entry_id recorded_by_user_id recorded_at',
      },
      {
        dataset: 'customer',
        file: 'payment_senders',
        columns: 'id payment_id sender_name',
      },
    ],
    skip: { proof_id: 'PROOF', checklist: 'INTERNAL' },
  },
  payment_events: {
    files: [
      {
        dataset: 'payment',
        columns:
          'id payment_id event_type from_status to_status review_period_start actor_type actor_id occurred_at',
        json: {
          amount: ['data', 'amount'],
          receipt_id: ['data', 'receiptId'],
          refund_id: ['data', 'refundId'],
          refund_amount: ['data', 'refundAmount'],
          order_cancelled: ['data', 'orderCancelled'],
          opening_balance_id: ['data', 'openingBalanceId'],
          opening_deposit_reversed: ['data', 'openingDepositReversed'],
        },
      },
    ],
    skipKeys: { data: { proofId: 'PROOF', rejectedProofs: 'PROOF', reason: 'FREE_TEXT' } },
  },
  opening_deposits: one(
    'payment',
    'id opening_balance_id order_id payment_id goods_amount shipping_amount journal_entry_id reversed_at reversal_journal_id created_by created_at',
  ),
  payment_proofs: 'PROOF',
  refunds: one(
    'refund',
    'id order_id payment_id amount shipping_amount deposit_amount reason status source_receipt_id created_actor_type created_by_user_id created_at approved_by approved_at approval_flag approval_journal_id cash_bank_account_id transferred_on paid_by paid_at payment_flag payment_journal_id updated_at',
    {
      destination_id: 'SECRET',
      proof_id: 'PROOF',
      duplicate_override_reason: 'FREE_TEXT',
      failure_reason: 'FREE_TEXT',
    },
  ),
  refund_events: {
    files: [
      {
        dataset: 'refund',
        columns: 'id refund_id event_type from_status to_status actor_type actor_id occurred_at',
        json: { self_approved: ['data', 'selfApproved'] },
      },
    ],
    skip: { reason: 'FREE_TEXT' },
    skipKeys: {
      data: {
        destinationId: 'SECRET',
        version: 'SECRET',
        proofId: 'PROOF',
        duplicateProof: 'PROOF',
      },
    },
  },
  refund_destinations: 'SECRET',
  refund_proofs: 'PROOF',

  // --- Stok ----------------------------------------------------------------
  warehouses: one(
    'inventory',
    'id code name branch_id warehouse_type is_sellable is_default status created_by created_at updated_at',
    { address: 'OPEN_JSON' },
  ),
  warehouse_locations: one(
    'inventory',
    'id warehouse_id code name is_default is_system status created_by created_at updated_at',
  ),
  inventory_postings: one(
    'inventory',
    'id posting_type source_type source_id occurred_at document_date posted_at effective_period_id reversal_of_posting_id created_by',
    { idempotency_key: 'SECRET', request_hash: 'SECRET', correlation_id: 'INTERNAL' },
  ),
  inventory_movements: one(
    'inventory',
    'id inventory_posting_id warehouse_id location_id sku_id lot_id stock_transfer_id stock_transfer_line_id movement_type quantity_delta reversal_of_id source_type source_id source_line_id posted_at document_date created_by',
    { correlation_id: 'INTERNAL' },
  ),
  inventory_balances: one(
    'inventory',
    'id warehouse_id sku_id quantity_on_hand quantity_reserved quantity_available updated_at',
    { version: 'INTERNAL' },
  ),
  inventory_balance_details: one(
    'inventory',
    'id warehouse_id location_id sku_id lot_id stock_transfer_id quantity_on_hand updated_at',
  ),
  inventory_reservations: one(
    'inventory',
    'id warehouse_id sku_id source_type source_id quantity quantity_consumed quantity_released quantity_remaining status expires_at created_by created_at updated_at',
  ),
  inventory_adjustments: one(
    'inventory',
    'id adjustment_number warehouse_id reason document_date status submitted_by submitted_at decided_by decided_at self_approved inventory_posting_id created_by created_at updated_at',
    { note: 'FREE_TEXT', decision_reason: 'FREE_TEXT' },
  ),
  inventory_adjustment_lines: {
    files: [
      {
        dataset: 'inventory',
        columns:
          'id adjustment_id warehouse_id sku_id location_id quantity_delta created_by created_at',
      },
      {
        dataset: 'inventoryCost',
        file: 'inventory_adjustment_line_costs',
        columns: 'id adjustment_id sku_id fallback_unit_cost',
        where: 'fallback_unit_cost IS NOT NULL',
      },
    ],
    skip: { note: 'FREE_TEXT' },
  },
  stock_counts: one(
    'inventory',
    'id count_number warehouse_id document_date scope_sku_ids status counting_started_by counting_started_at submitted_by submitted_at approved_by approved_at self_approved posted_by posted_at cancelled_by cancelled_at inventory_posting_id created_by created_at updated_at',
    { note: 'FREE_TEXT', cancel_reason: 'FREE_TEXT' },
  ),
  stock_count_lines: {
    files: [
      {
        dataset: 'inventory',
        columns:
          'id stock_count_id warehouse_id sku_id location_id snapshot_qty counted_qty system_qty_at_count variance_qty counted_by counted_at created_by created_at',
      },
      {
        dataset: 'inventoryCost',
        file: 'stock_count_line_costs',
        columns: 'id stock_count_id sku_id fallback_unit_cost',
        where: 'fallback_unit_cost IS NOT NULL',
      },
    ],
  },

  // --- Nilai persediaan ----------------------------------------------------
  inventory_cost_ledger: one(
    'inventoryCost',
    'id warehouse_id sku_id inventory_posting_id inventory_movement_id quantity_delta value_delta unit_cost balance_quantity_after balance_value_after average_cost_after transaction_type reversal_of_id posted_at created_by',
  ),
  inventory_cost_balances: one(
    'inventoryCost',
    'id warehouse_id sku_id inventory_value average_cost last_cost_ledger_id updated_at',
    { version: 'INTERNAL' },
  ),
  cost_snapshots: one(
    'inventoryCost',
    'id snapshot_type order_id fulfillment_id order_line_id fulfillment_line_id warehouse_id sku_id qty unit_cost issue_value inventory_movement_id cost_ledger_id created_at',
  ),
  inventory_projection_rebuilds: {
    files: [
      {
        dataset: 'inventoryCost',
        columns: 'id warehouse_id sku_id last_cost_ledger_id created_by created_at',
        json: {
          quantity_on_hand_before: ['before', 'quantityOnHand'],
          quantity_on_hand_after: ['after', 'quantityOnHand'],
          quantity_reserved_before: ['before', 'quantityReserved'],
          quantity_reserved_after: ['after', 'quantityReserved'],
          average_cost_before: ['before', 'averageCost'],
          average_cost_after: ['after', 'averageCost'],
          inventory_value_before: ['before', 'inventoryValue'],
          inventory_value_after: ['after', 'inventoryValue'],
          locations_before: ['before', 'locations'],
          locations_after: ['after', 'locations'],
        },
      },
    ],
    skip: { reason: 'FREE_TEXT' },
    skipKeys: {
      before: { lastCostLedgerId: 'DERIVED' },
      after: { lastCostLedgerId: 'DERIVED' },
    },
  },
  // Jumlah selisih R-11 tampil di layar pemeriksaan stok; angka saldonya hanya di Akuntansi.
  inventory_reconciliation_runs: {
    files: [
      {
        dataset: 'inventoryCost',
        columns:
          'id trigger status scheduled_for requested_by started_at finished_at checked_pools exception_count error_code',
        json: {
          r01_exceptions: ['exceptions_by_check', 'R-01'],
          r02_exceptions: ['exceptions_by_check', 'R-02'],
          r03_exceptions: ['exceptions_by_check', 'R-03'],
          r04_exceptions: ['exceptions_by_check', 'R-04'],
          r05_exceptions: ['exceptions_by_check', 'R-05'],
          r06_exceptions: ['exceptions_by_check', 'R-06'],
          r07_exceptions: ['exceptions_by_check', 'R-07'],
          r08_exceptions: ['exceptions_by_check', 'R-08'],
          r09_exceptions: ['exceptions_by_check', 'R-09'],
          r11_exceptions: ['exceptions_by_check', 'R-11'],
        },
      },
    ],
    skip: { claimed_until: 'INTERNAL', attempts: 'INTERNAL' },
  },
  inventory_reconciliation_exceptions: {
    files: [
      {
        dataset: 'inventoryCost',
        columns: 'id run_id position check_code warehouse_id sku_id expected actual',
        json: {
          part: ['detail', 'part'],
          location_id: ['detail', 'locationId'],
          movement_id: ['detail', 'movementId'],
          movement_ids: ['detail', 'movementIds'],
          cost_ledger_id: ['detail', 'costLedgerId'],
        },
        where: "check_code <> 'R-11'",
      },
      {
        dataset: 'accounting',
        file: 'ledger_reconciliation_exceptions',
        columns: 'id run_id position check_code expected actual',
        json: { purpose: ['detail', 'purpose'] },
        where: "check_code = 'R-11'",
      },
    ],
  },

  // --- Pembelian -----------------------------------------------------------
  suppliers: one(
    'purchasing',
    'id supplier_type name contact_name phone email address tax_id payment_term_days status created_by created_at updated_at',
  ),
  supplier_bank_accounts: 'SECRET',
  purchase_orders: one(
    'purchasing',
    'id po_number supplier_id supplier_type status order_date expected_date approved_by approved_at cancelled_by cancelled_at closed_by closed_at created_by created_at updated_at',
    { note: 'FREE_TEXT', status_reason: 'FREE_TEXT' },
  ),
  purchase_order_lines: one(
    'purchasing',
    'id purchase_order_id line_no sku_id warehouse_id purchase_uom_id base_uom_id conversion_to_base quantity unit_price tax_creditable quantity_received',
  ),
  goods_receipts: one(
    'purchasing',
    'id receipt_number purchase_order_id warehouse_id status document_date delivery_note total_value inventory_posting_id reversal_posting_id reversed_by reversed_at created_by created_at updated_at',
    { note: 'FREE_TEXT', reversal_reason: 'FREE_TEXT' },
  ),
  goods_receipt_lines: one(
    'purchasing',
    'id goods_receipt_id purchase_order_id purchase_order_line_id warehouse_id location_id line_no quantity quantity_base unit_cost_base value',
  ),
  supplier_bills: one(
    'purchasing',
    'id bill_type supplier_id supplier_type bill_number bill_date due_date total amount_paid status journal_entry_id void_journal_id posted_by posted_at voided_by voided_at created_by created_at updated_at',
    { void_reason: 'FREE_TEXT' },
  ),
  supplier_bill_lines: one(
    'purchasing',
    'id supplier_bill_id line_no shipment_id order_id charge_kind amount pass_through_amount seller_amount',
  ),
  supplier_payments: one(
    'purchasing',
    'id supplier_bill_id cash_bank_account_id paid_on amount reference status journal_entry_id reversal_journal_id reversed_by reversed_at created_by created_at updated_at',
    { supplier_bank_account_id: 'SECRET', reversal_reason: 'FREE_TEXT' },
  ),
  opening_grni_items: one(
    'purchasing',
    'id opening_balance_id supplier_id supplier_type reference document_date value reversed_at created_by created_at',
  ),
  shipping_pass_through_entries: one(
    'purchasing',
    'id order_id shipment_id entry_type amount source_type source_id reversal_of_id created_at',
  ),
  shipment_charges: one(
    'purchasing',
    'id shipment_id order_id bill_line_id bill_number charge_kind pass_through_amount voided_at created_at',
  ),
  fulfillment_billing_waivers: one(
    'purchasing',
    'id fulfillment_id order_id waived_by created_at',
    { reason: 'FREE_TEXT' },
  ),

  // --- Akuntansi -----------------------------------------------------------
  accounts: one(
    'accounting',
    'id code name account_type normal_balance is_contra is_header parent_id status template_code created_by created_at updated_at',
  ),
  cash_bank_accounts: {
    files: [
      {
        dataset: 'accounting',
        columns:
          'id code kind name bank_name status show_for_transfer created_by created_at updated_at',
        last4: { account_number_last4: 'account_number' },
      },
    ],
    skip: { account_holder: 'SECRET' },
  },
  account_mappings: one(
    'accounting',
    'id purpose warehouse_id cash_bank_account_id account_id version valid_from valid_to created_by created_at',
  ),
  account_mapping_change_requests: one(
    'accounting',
    'id purpose warehouse_id cash_bank_account_id account_id status requested_by decided_by decided_at approval_flag applied_mapping_id created_by created_at updated_at',
    { reason: 'FREE_TEXT', decision_reason: 'FREE_TEXT' },
  ),
  accounting_periods: one(
    'accounting',
    'id fiscal_year period_no start_date end_date status created_by created_at updated_at',
  ),
  company_policy_approvals: one(
    'accounting',
    'id policy_version_id approval_kind approved_by approved_at signer_title build_ref checklist_ref ai_review_ref created_by created_at',
  ),
  journal_entries: one(
    'accounting',
    'id journal_number entry_type status effective_period_id accounting_date document_date posted_at description source_type source_id source_version posting_purpose policy_version_id reversal_of_entry_id submitted_by submitted_at approved_by approval_flag decided_by decided_at created_by created_at updated_at',
    {
      posted_txid: 'INTERNAL',
      idempotency_key: 'SECRET',
      request_hash: 'SECRET',
      correlation_id: 'INTERNAL',
      decision_reason: 'FREE_TEXT',
    },
  ),
  journal_lines: one(
    'accounting',
    'id journal_entry_id line_no account_id debit credit description warehouse_id cash_bank_account_id posting_purpose_line created_by created_at',
  ),
  sales_invoices: one(
    'accounting',
    'id invoice_number order_id fulfillment_id invoice_date subtotal_net tax_amount shipping_reimbursement rounding_settlement total journal_entry_id created_by created_at',
  ),
  // `description` disusun server dari nama barang di order.
  sales_invoice_lines: one(
    'accounting',
    'id sales_invoice_id order_id fulfillment_id line_kind order_line_id fulfillment_line_id sku_id description qty unit_price line_net_amount tax_amount created_at',
  ),
  opening_balances: one(
    'accounting',
    'id cut_over_date status validated_by validated_at approved_by approved_at self_approved posted_by posted_at inventory_posting_id journal_entry_id reversed_by reversed_at reversal_posting_id reversal_journal_id cancelled_by cancelled_at created_by created_at updated_at',
    { reversal_reason: 'FREE_TEXT', cancel_reason: 'FREE_TEXT', last_editors: 'INTERNAL' },
  ),
  opening_balance_lines: one(
    'accounting',
    'id opening_balance_id line_type source_row warehouse_id location_id sku_id qty unit_cost supplier_id supplier_type external_ref document_date due_date order_id account_id cash_bank_account_id amount side imported_by created_at',
  ),
  inventory_posting_gl_links: one(
    'accounting',
    'id inventory_posting_id posting_purpose journal_entry_id skip_reason created_by created_at',
  ),

  // --- Tidak ikut ----------------------------------------------------------
  audit_logs: 'OTHER_EXPORT',
  tenants: 'SETTINGS',
  companies: 'SETTINGS',
  branches: 'SETTINGS',
  plans: 'SETTINGS',
  tenant_entitlements: 'SETTINGS',
  posting_policy_versions: 'SETTINGS',
  config_parameter_definitions: 'SETTINGS',
  config_parameters: 'SETTINGS',
  module_definitions: 'SETTINGS',
  module_settings: 'SETTINGS',
  storefront_domains: 'SETTINGS',
  redirects: 'SETTINGS',
  analytics_settings: 'SETTINGS',
  analytics_destinations: 'SECRET',
  consent_notices: 'TRACKING',
  analytics_deliveries: 'TRACKING',
  order_attributions: one(
    'order',
    'order_id utm_source utm_medium utm_campaign utm_content utm_term landing_path referrer created_at',
    {
      id: 'INTERNAL',
      storefront_id: 'DERIVED',
      consent_state: 'TRACKING',
      subject_ref: 'TRACKING',
      analytics_withdrawn_at: 'TRACKING',
      marketing_withdrawn_at: 'TRACKING',
      ga_client_id: 'TRACKING',
      ga_session_id: 'TRACKING',
      gclid: 'TRACKING',
      fbclid: 'TRACKING',
      ttclid: 'TRACKING',
      fbp: 'TRACKING',
      fbc: 'TRACKING',
      ttp: 'TRACKING',
      user_agent: 'TRACKING',
    },
  ),
  consent_records: 'TRACKING',
  users: 'IDENTITY',
  user_credentials: 'IDENTITY',
  user_mfa_totp_secrets: 'IDENTITY',
  mfa_recovery_codes: 'IDENTITY',
  sessions: 'IDENTITY',
  tenant_memberships: 'IDENTITY',
  company_memberships: 'IDENTITY',
  roles: 'IDENTITY',
  role_permissions: 'IDENTITY',
  role_assignments: 'IDENTITY',
  permissions: 'IDENTITY',
  platform_roles: 'IDENTITY',
  platform_role_assignments: 'IDENTITY',
  carts: 'INTERNAL',
  cart_lines: 'INTERNAL',
  document_sequences: 'INTERNAL',
  journal_number_counters: 'INTERNAL',
  export_jobs: 'INTERNAL',
  export_objects: 'INTERNAL',
  idempotency_records: 'INTERNAL',
  inbox_processed_events: 'INTERNAL',
  outbox_events: 'INTERNAL',
  job_runs: 'INTERNAL',
  notification_deliveries: 'INTERNAL',
  notification_webhook_events: 'INTERNAL',
  scheduled_alert_state: 'INTERNAL',
};

export interface PlannedFile extends ExportFileSpec {
  readonly table: string;
  /** Jalur di dalam ZIP. */
  readonly path: string;
}

/** Berkas untuk jenis data terpilih, dalam urutan registry. */
export function plannedFiles(datasets: readonly ExportDataset[]): PlannedFile[] {
  return Object.entries(EXPORT_TABLES).flatMap(([table, spec]) =>
    typeof spec === 'string'
      ? []
      : spec.files
          .filter((f) => datasets.includes(f.dataset))
          .map((f) => ({ ...f, table, path: `${f.dataset}/${f.file ?? table}.csv` })),
  );
}
