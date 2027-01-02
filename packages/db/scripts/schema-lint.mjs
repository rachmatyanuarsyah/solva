#!/usr/bin/env node
/**
 * Schema lint — R0-07.
 *
 * Membaca katalog PostgreSQL (bukan file migration), sehingga yang diperiksa
 * adalah schema yang BENAR-BENAR terpasang. Dipakai di CI setelah migration
 * diterapkan ke database sementara.
 *
 * PENOMORAN KANONIK L-1..L-10
 * --------------------------
 * Sumber tunggal: docs/contracts/r0/06-checklist-dor.md §5. Sebelum revisi ini
 * kode memakai penomoran lain (L-4 = kolom quantity, L-7 = RLS, L-8 = status
 * CHECK, L-9 = PK uuid). Akibatnya "0 pelanggaran" TIDAK membuktikan aturan
 * kontrak: dua aturan terpenting (L-4 FK tenant, L-7 unique komposit) tidak
 * pernah diperiksa. Kode sekarang mengikuti kontrak, bukan sebaliknya.
 *
 *   L-1  Tabel bisnis wajib tenant_id
 *   L-2  Tabel transaksi wajib company_id
 *   L-3  FK ke tabel company-scoped wajib komposit
 *   L-4  Tabel dengan company_id nullable wajib FK terpisah tenant_id → tenants(id)
 *   L-5  inventory_cost_balances tanpa kolom quantity*
 *   L-6  Tidak ada float/double/real untuk uang/qty
 *   L-7  Setiap tabel company-scoped punya UNIQUE (tenant_id, company_id, id)
 *   L-8  Tabel tanpa tenant_id wajib ada di allowlist EKSPLISIT
 *   L-9  Setiap tabel ber-tenant_id punya RLS aktif
 *   L-10 Tabel bisnis daftar tertutup wajib created_by uuid NOT NULL
 *
 * Aturan tambahan (bukan L-1..L-10, tidak boleh dipakai untuk mengklaim kontrak):
 *   A-1  Tabel append-only wajib punya trigger penjaga
 *   A-2  Tabel ber-RLS wajib FORCE (owner tabel tidak boleh melewati policy)
 *   C-1  Kolom status wajib punya CHECK berisi daftar nilai
 *   P-1  PK wajib uuid (kecuali ledger berurutan)
 *   S1..S4  ADR-0034 (resolver, app_rw, hak tulis)
 *   S6   solva_scheduler: tanpa login/BYPASSRLS, hanya SELECT kolom status (DEC-R1A-29)
 *
 * Pemakaian:
 *   DATABASE_URL=postgres://... node scripts/schema-lint.mjs
 *   node scripts/schema-lint.mjs --json
 *
 * Exit code 0 = lolos, 1 = ada pelanggaran, 2 = error operasional.
 */
import process from 'node:process';
import console from 'node:console';
import pg from 'pg';

const { Client } = pg;

// ---------------------------------------------------------------------------
// Allowlist — SATU tempat, eksplisit, beralasan.
// ---------------------------------------------------------------------------

/**
 * L-8 — tabel yang SAH tidak punya `tenant_id`.
 *
 * Enam entri pertama adalah daftar yang DITETAPKAN kontrak
 * (06-checklist-dor.md §5). Empat entri berikutnya adalah tabel global yang
 * memang ada di schema 0001 tetapi TIDAK disebut kontrak; masing-masing diberi
 * alasan eksplisit di sini dan dilaporkan sebagai doc-defect (lihat laporan
 * N05), bukan ditambahkan diam-diam.
 *
 * Aturan: tabel baru TIDAK boleh lolos hanya karena namanya mirip pola
 * (`platform_*`, `*_definitions`). Ia harus ditambahkan ke Set ini secara
 * sadar, beserta alasannya.
 */
const NO_TENANT_ID_ALLOWED = new Map([
  // --- 6 entri kontrak 06-checklist-dor.md §5 ---
  ['plans', 'katalog paket platform; tidak dimiliki tenant mana pun'],
  ['tenants', 'akar hierarki; tidak ada tenant_id yang bisa me-scope barisnya'],
  ['platform_roles', 'katalog role platform; dipakai lintas tenant'],
  ['module_definitions', 'registry modul; definisi, bukan konfigurasi tenant'],
  ['config_parameter_definitions', 'registry parameter; definisi, bukan nilai tenant'],
  ['users', 'identitas global by design: satu baris per email_normalized lintas tenant'],

  // --- 4 entri tambahan: ada di schema, tidak disebut kontrak (doc-defect) ---
  ['permissions', 'katalog permission global; dirujuk role_permissions lintas tenant'],
  ['platform_role_assignments', 'pemberian role platform; subjeknya user global, bukan tenant'],
  ['user_credentials', 'hash kredensial per user global; tidak boleh tenant-scoped'],
  ['mfa_recovery_codes', 'kode pemulihan per user global; tidak boleh tenant-scoped'],

  // --- ADR-0044 ---
  ['user_mfa_totp_secrets', 'secret TOTP terenkripsi per user global; tidak boleh tenant-scoped'],

  // --- R1a S6a (kontrak r1a 06 §1.5, DEF-R1A-37) ---
  [
    'posting_policy_versions',
    'versi kebijakan posting berlaku untuk semua tenant (3.1.15.11); app_rw hanya SELECT',
  ],
]);

/** Tabel tenant-scoped yang sah tidak punya company_id (bukan tabel transaksi). */
const TENANT_ONLY_TABLES = new Set([
  'companies', // companies ADALAH tabel company
  'tenant_entitlements',
  'tenant_memberships',
  'roles',
  'role_permissions',
  'role_assignments',
  'sessions',
  'inbox_processed_events',
]);

/** L-2 — tabel transaksi: WAJIB punya company_id. */
const TRANSACTION_TABLES = new Set([
  'company_memberships',
  'branches',
  'channels',
  'storefronts',
  'storefront_domains',
  'module_settings',
  'config_parameters',
  'document_sequences',
  'outbox_events',
  'idempotency_records',
  'audit_logs',
  'job_runs',
  // R1a S3a: tabel inventory wajib company_id (company-scoped, ADR-008).
  'warehouses',
  'warehouse_locations',
  'inventory_postings',
  'inventory_movements',
  'inventory_balances',
  'inventory_balance_details',
  'inventory_cost_ledger',
  'inventory_cost_balances',
  'inventory_posting_gl_links',
  'inventory_reservations',
  // R1a S6a: tabel akuntansi (kontrak r1a 06 §1).
  'accounts',
  'cash_bank_accounts',
  'account_mappings',
  'account_mapping_change_requests',
  'accounting_periods',
  'company_policy_approvals',
  'journal_entries',
  'journal_lines',
  'journal_number_counters',
  // R1a S3b: dokumen adjustment dan stock opname (kontrak r1a 04 §4.5–§4.6).
  'inventory_adjustments',
  'inventory_adjustment_lines',
  'stock_counts',
  'stock_count_lines',
  // R1a S2a: redirect storefront (kontrak r1a 08 §2.2).
  'redirects',
  // R1a S4a: cart, checkout, order, payment (kontrak r1a 09 §2).
  'customer_accounts',
  'carts',
  'cart_lines',
  'shipping_methods',
  'orders',
  'order_lines',
  'order_status_history',
  'payments',
  // R1a S5a: bukti, receipt, event payment, refund (kontrak r1a 10 §2).
  'payment_proofs',
  'payment_receipts',
  'payment_events',
  'refunds',
  // R1a S5b: alert terjadwal sekali per 24 jam (kontrak r1a 10 §6.4).
  'scheduled_alert_state',
  // R1a S5c: notifikasi email (kontrak r1a 10 §7.1).
  'notification_deliveries',
  // R1a S11: antrean consumer (kontrak r1a 17 §5.1).
  'analytics_deliveries',
  'notification_webhook_events',
  // R1a S7a: fulfillment, cost snapshot, invoice (kontrak r1a 11 §2).
  'fulfillments',
  'fulfillment_lines',
  'fulfillment_events',
  'cost_snapshots',
  'sales_invoices',
  'sales_invoice_lines',
  // R1a S7b: shipment dan titipan ongkir (kontrak r1a 11 §8.1, §8.7).
  'shipments',
  'shipment_events',
  'shipping_pass_through_entries',
  // R1a S9: rekening, bukti, dan riwayat refund (kontrak r1a 12 §2).
  'refund_destinations',
  'refund_proofs',
  'refund_events',
  // R1a S8a: supplier, PO, penerimaan barang (kontrak r1a 13 §2.1).
  'suppliers',
  'supplier_bank_accounts',
  'purchase_orders',
  'purchase_order_lines',
  'goods_receipts',
  'goods_receipt_lines',
  // R1a S8b: tagihan supplier, pembayaran, tagihan per shipment (kontrak r1a 13 §2.2, §2.3).
  'supplier_bills',
  'supplier_bill_lines',
  'supplier_payments',
  'shipment_charges',
  'fulfillment_billing_waivers',
  // R1a S10a: saldo awal (kontrak r1a 14 §2).
  'opening_balances',
  'opening_balance_lines',
  'opening_grni_items',
  'opening_deposits',
]);

/**
 * L-10 — daftar TERTUTUP tabel yang wajib `created_by uuid NOT NULL`
 * (12-amandemen-pasca-n15.md A-1). Literal, bukan pola nama.
 */
const CREATED_BY_REQUIRED = new Set([
  'document_sequences',
  'module_settings',
  'config_parameters',
  'storefronts',
  'storefront_domains',
  'branches',
  'channels',
  'companies',
  'tenant_memberships',
  'company_memberships',
  'roles',
  'role_permissions',
  'role_assignments',
  // R1a-02 (docs/contracts/r1a/01-erd-katalog-pricing.md §5): master data
  // katalog & pricing dibuat manusia → wajib created_by.
  'uoms',
  'categories',
  'brands',
  'products',
  'product_categories',
  'product_variants',
  'skus',
  'sku_barcodes',
  'sku_uom_conversions',
  'product_media',
  'price_lists',
  'price_list_items',
  // R1a S3a (docs/contracts/r1a/04-erd-inventory.md §9): gudang, ledger, reservasi.
  'warehouses',
  'warehouse_locations',
  'inventory_postings',
  'inventory_movements',
  'inventory_cost_ledger',
  'inventory_posting_gl_links',
  'inventory_reservations',
  // R1a S6a: tabel akuntansi (kontrak r1a 06 §1).
  'accounts',
  'cash_bank_accounts',
  'account_mappings',
  'account_mapping_change_requests',
  'accounting_periods',
  'company_policy_approvals',
  'journal_entries',
  'journal_lines',
  // R1a S3b (kontrak r1a 04 §9).
  'inventory_adjustments',
  'inventory_adjustment_lines',
  'stock_counts',
  'stock_count_lines',
  // R1a S4a (kontrak r1a 09 §2): master metode kirim dibuat staf.
  'shipping_methods',
  // R1a S7a (kontrak r1a 11 §2): dibuat staf atau sistem (aktor sistem untuk pembuatan otomatis).
  'fulfillments',
  'sales_invoices',
  // R1a S8a (kontrak r1a 13 §2.1).
  'suppliers',
  'purchase_orders',
  'goods_receipts',
  'supplier_bills',
  'supplier_payments',
  // R1a S10a (kontrak r1a 14 §2).
  'opening_balances',
  'opening_grni_items',
  'opening_deposits',
  // R1a S11 (kontrak r1a 17 §2.1).
  'analytics_settings',
  'analytics_destinations',
  'media_assets',
]);

/**
 * L-10 — pengecualian EKSPLISIT (A-1). Tabel ini TIDAK memakai `created_by`;
 * bila kolom itu muncul di salah satunya, itu temuan (bukan kelalaian).
 * Isi pengecualian: tabel tanpa `tenant_id` / system log (audit_logs,
 * outbox_events, idempotency_records, inbox_processed_events, job_runs).
 */
const CREATED_BY_EXEMPT = new Set([
  'outbox_events',
  'audit_logs',
  'sessions',
  'user_credentials',
  'mfa_recovery_codes',
  'user_mfa_totp_secrets',
  'idempotency_records',
  'inbox_processed_events',
  'job_runs',
  // R1a S4a (kontrak r1a 09 §2): dibuat lewat checkout customer tanpa user staf.
  // `orders` tidak di sini: ia memakai created_actor_type + created_by NULL hanya
  // untuk CUSTOMER (CHECK orders_actor_ck).
  'customer_accounts',
  'carts',
  'cart_lines',
  'payments',
  // R1a S2d (kontrak r1a 20 §1): rendition dibuat worker; pembuat tercatat di media_assets.
  'media_renditions',
  // R1a S5a (kontrak r1a 10 §2): pembuat dicatat per kolom aktor (uploaded_by,
  // recorded_by_user_id, actor_type, created_actor_type), karena customer dan sistem
  // juga membuat baris.
  'payment_proofs',
  'payment_receipts',
  'payment_events',
  'refunds',
  // R1a S7a (kontrak r1a 11 §2): baris/riwayat/snapshot turunan dokumen induk yang mencatat
  // pembuatnya; aktor riwayat di kolom actor_type/actor_id.
  'fulfillment_lines',
  'fulfillment_events',
  'cost_snapshots',
  'sales_invoice_lines',
  // R1a S7b: riwayat memakai actor_type/actor_id; titipan memakai source_type/source_id.
  'shipment_events',
  'shipping_pass_through_entries',
  // R1a S9: pembuat di kolom set_by, uploaded_by, dan actor_type/actor_id.
  'refund_destinations',
  'refund_proofs',
  'refund_events',
  // R1a S8a: pembuat di dokumen induk atau kolom set_by.
  'supplier_bank_accounts',
  'purchase_order_lines',
  'goods_receipt_lines',
  // R1a S8b: pembuat di dokumen induk atau kolom waived_by.
  'supplier_bill_lines',
  'shipment_charges',
  'fulfillment_billing_waivers',
  // R1a S10a: pembuat di kolom imported_by.
  'opening_balance_lines',
  // R1a S2b (kontrak r1a 18 §2): dibuat customer sendiri, tanpa user staf.
  'customer_credentials',
  'customer_addresses',
  'customer_access_requests',
]);

/** A-1 — tabel yang WAJIB punya trigger append-only (ERD §6). */
const APPEND_ONLY_TABLES = new Set([
  'audit_logs',
  'outbox_events',
  'mfa_recovery_codes',
  // R1a S3a: ledger inventory (3.1.12.2, AT-INV-03).
  'inventory_postings',
  'inventory_movements',
  'inventory_cost_ledger',
  'inventory_posting_gl_links',
  // R1a S6a: mapping (kecuali penutupan valid_to), pengesahan, jurnal (06 §2).
  'account_mappings',
  'company_policy_approvals',
  'journal_entries',
  'journal_lines',
  // R1a S4a: riwayat status order (kontrak r1a 09 §2.6). order_lines memakai trigger
  // immutable dengan daftar kolom (S5 menambah kolom pembatalan), bukan append-only.
  'order_status_history',
  // R1a S11: bukti consent (kontrak r1a 17 §3.3).
  'consent_notices',
  'consent_records',
  // R1a S5a: receipt dan event payment (kontrak r1a 10 §2.3–§2.4).
  'payment_receipts',
  'payment_events',
  // R1a S5c: dedup event webhook provider (kontrak r1a 10 §7.1).
  'notification_webhook_events',
  // R1a S7a: riwayat fulfillment, cost snapshot, invoice (kontrak r1a 11 §2.3–§2.6).
  'fulfillment_events',
  'cost_snapshots',
  'sales_invoices',
  'sales_invoice_lines',
  // R1a S7b (kontrak r1a 11 §8.1, §8.7).
  'shipment_events',
  'shipping_pass_through_entries',
  // R1a S9: rekening, bukti, dan riwayat refund (kontrak r1a 12 §2).
  'refund_destinations',
  'refund_proofs',
  'refund_events',
  // R1a S8a (kontrak r1a 13 §2.1).
  'supplier_bank_accounts',
  'goods_receipt_lines',
  // R1a S8b (kontrak r1a 13 §2.3).
  'fulfillment_billing_waivers',
]);

/** Kolom uang: presisi wajib NUMERIC. */
const MONEY_COLUMNS = new Set([
  'price',
  'base_price',
  'total_amount',
  'subtotal',
  'amount',
  'value',
  'inventory_value',
  'average_cost',
  'unit_cost',
  'balance_value_after',
  'value_delta',
  'average_cost_after',
  'debit',
  'credit',
  // R1a S3b: unit cost cadangan baris adjustment/opname (kontrak r1a 04 §9).
  'fallback_unit_cost',
  // R1a S7a: nilai issue dan invoice (kontrak r1a 11 §2.5–§2.6).
  'issue_value',
  'subtotal_net',
  'shipping_reimbursement',
  'rounding_settlement',
  'line_net_amount',
]);

/** Role yang wajib ada dan diperiksa S1/S2. */
const RESOLVER_ROLE = 'solva_resolver';
/** S6 — pemilik scheduled_job_companies() (0017, DEC-R1A-29). */
const SCHEDULER_ROLE = 'solva_scheduler';
const SCHEDULER_ALLOWED_PRIVS = new Set([
  'tenants.id:SELECT',
  'tenants.status:SELECT',
  'companies.id:SELECT',
  'companies.tenant_id:SELECT',
  'companies.status:SELECT',
]);
const APP_ROLE = 'app_rw';

/**
 * S5 — inventaris TERTUTUP fungsi SECURITY DEFINER (ADR-0034, ADR-0044).
 * Menambah fungsi = menambah baris di sini lewat PR yang disetujui pemilik
 * produk (AGENTS.md §6). `appRw`: apakah koneksi aplikasi BOLEH EXECUTE.
 * `owner`: pemilik wajib (default solva_resolver).
 */
const SECDEF_ALLOWLIST = new Map([
  ['resolve_storefront_by_host(text)', { appRw: true }],
  ['auth_find_session(text)', { appRw: true }],
  ['auth_resolve_staff_memberships(uuid)', { appRw: false }],
  // 0015 — disetujui pemilik produk 2026-12-22 (DEC-R1A-17, DEC-R1A-18, PR #132).
  ['resolve_storefront_by_host_v2(text)', { appRw: true }],
  ['outbox_pending_tenants(integer)', { appRw: true }],
  // 0017 — DEC-R1A-29 (kontrak r1a 10 §2.7): pemilik role sempit tanpa BYPASSRLS.
  ['scheduled_job_companies(uuid,uuid,integer)', { appRw: true, owner: 'solva_scheduler' }],
  // 0038 — DEC-R1A-159 (ADR-0050): izin sertifikat TLS on-demand, hanya boolean.
  ['storefront_domain_tls_allowed(text)', { appRw: true }],
]);
const SECDEF_SEARCH_PATH = 'search_path=pg_catalog, public, pg_temp';

/** Hak tulis yang tidak boleh dipegang `app_rw` pada tabel baca-saja. */
const WRITE_PRIVS = [
  ['INSERT', 'can_insert'],
  ['UPDATE', 'can_update'],
  ['DELETE', 'can_delete'],
];

// ---------------------------------------------------------------------------
// Query katalog
// ---------------------------------------------------------------------------
const Q = {
  tables: `
    SELECT c.relname AS table_name,
           c.relrowsecurity AS rls_enabled,
           c.relforcerowsecurity AS rls_forced
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'
     ORDER BY c.relname`,

  // pg_attribute, BUKAN information_schema.columns: information_schema hanya
  // menampilkan kolom tabel yang boleh diakses role yang terhubung.
  columns: `
    SELECT c.relname AS table_name,
           a.attname AS column_name,
           format_type(a.atttypid, a.atttypmod) AS data_type,
           t.typname AS udt_name,
           a.attnotnull AS not_null
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_type t ON t.oid = a.atttypid
     WHERE n.nspname = 'public'
       AND c.relkind = 'r'
       AND a.attnum > 0
       AND NOT a.attisdropped`,

  fks: `
    SELECT con.conname AS constraint_name,
           src.relname AS table_name,
           ARRAY(
             SELECT a.attname
               FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
              ORDER BY k.ord
           ) AS columns,
           tgt.relname AS target_table,
           ARRAY(
             SELECT a.attname
               FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
              ORDER BY k.ord
           ) AS target_columns
      FROM pg_constraint con
      JOIN pg_class src ON src.oid = con.conrelid
      JOIN pg_class tgt ON tgt.oid = con.confrelid
      JOIN pg_namespace n ON n.oid = src.relnamespace
     WHERE con.contype = 'f' AND n.nspname = 'public'`,

  // L-7 — unique index (termasuk yang lahir dari UNIQUE constraint).
  uniqueIndexes: `
    SELECT c.relname AS table_name,
           i.relname AS index_name,
           ARRAY(
             SELECT a.attname
               FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
              ORDER BY k.ord
           ) AS columns
      FROM pg_index ix
      JOIN pg_class i ON i.oid = ix.indexrelid
      JOIN pg_class c ON c.oid = ix.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind = 'r'
       AND ix.indisunique`,

  triggers: `
    SELECT c.relname AS table_name, t.tgname
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT t.tgisinternal AND n.nspname = 'public'`,

  policies: `
    SELECT tablename AS table_name, policyname
      FROM pg_policies WHERE schemaname = 'public'`,

  checks: `
    SELECT c.relname AS table_name, con.conname AS constraint_name, pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE con.contype = 'c' AND n.nspname = 'public'`,

  pks: `
    SELECT c.relname AS table_name,
           ARRAY(
             SELECT a.attname
               FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
              ORDER BY k.ord
           ) AS columns
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE con.contype = 'p' AND n.nspname = 'public'`,

  roles: `
    SELECT rolname, rolcanlogin, rolbypassrls, rolsuper
      FROM pg_roles
     WHERE rolname IN ('solva_resolver', 'app_rw', 'solva_scheduler')`,

  roleMemberships: `
    SELECT m.roleid::regrole::text AS granted_role,
           m.member::regrole::text AS member_role,
           m.admin_option
      FROM pg_auth_members m
     WHERE m.roleid IN (SELECT oid FROM pg_roles WHERE rolname IN ('solva_resolver', 'solva_scheduler'))`,

  // S6 — hak solva_scheduler (DEC-R1A-29): hanya SELECT kolom status tenants/companies.
  schedulerPrivs: `
    SELECT c.relname AS table_name, a.attname AS column_name, p.privilege_type
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) p
      LEFT JOIN pg_attribute a ON false
     WHERE c.relkind = 'r' AND p.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'solva_scheduler')
    UNION ALL
    SELECT c.relname, a.attname, p.privilege_type
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid AND c.relkind = 'r'
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      CROSS JOIN LATERAL aclexplode(a.attacl) p
     WHERE a.attacl IS NOT NULL
       AND p.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'solva_scheduler')`,

  secdefFunctions: `
    SELECT p.oid::regprocedure::text AS signature,
           pg_get_userbyid(p.proowner) AS owner,
           coalesce(p.proconfig, '{}') AS proconfig,
           EXISTS (
             SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
              WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
           ) AS public_execute,
           CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw')
                THEN has_function_privilege('app_rw', p.oid, 'EXECUTE') END AS app_rw_execute
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prosecdef`,

  tablePrivs: `
    SELECT c.relname AS table_name,
           has_table_privilege('app_rw', c.oid, 'INSERT') AS can_insert,
           has_table_privilege('app_rw', c.oid, 'UPDATE') AS can_update,
           has_table_privilege('app_rw', c.oid, 'DELETE') AS can_delete
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'`,
};

// ---------------------------------------------------------------------------
// Aturan
// ---------------------------------------------------------------------------
function runLint(cat) {
  const violations = [];
  const add = (rule, table, message) => violations.push({ rule, table, message });

  const colsByTable = new Map();
  for (const c of cat.columns) {
    if (!colsByTable.has(c.table_name)) colsByTable.set(c.table_name, []);
    colsByTable.get(c.table_name).push(c);
  }
  const has = (t, col) => (colsByTable.get(t) ?? []).some((c) => c.column_name === col);
  const colMeta = (t, col) => (colsByTable.get(t) ?? []).find((c) => c.column_name === col);
  const tableNames = cat.tables.map((t) => t.table_name);
  const tableMeta = new Map(cat.tables.map((t) => [t.table_name, t]));

  const policiesByTable = new Map();
  for (const p of cat.policies) {
    if (!policiesByTable.has(p.table_name)) policiesByTable.set(p.table_name, []);
    policiesByTable.get(p.table_name).push(p.policyname);
  }

  const triggersByTable = new Map();
  for (const t of cat.triggers) {
    if (!triggersByTable.has(t.table_name)) triggersByTable.set(t.table_name, []);
    triggersByTable.get(t.table_name).push(t.tgname);
  }

  // -------------------------------------------------------------------------
  // L-1 — tabel bisnis tanpa tenant_id
  // -------------------------------------------------------------------------
  for (const t of tableNames) {
    if (NO_TENANT_ID_ALLOWED.has(t)) continue;
    if (!has(t, 'tenant_id')) {
      add('L-1', t, 'tabel bisnis tanpa kolom tenant_id (dan tidak ada di allowlist L-8)');
    }
  }

  // -------------------------------------------------------------------------
  // L-2 — tabel transaksi tanpa company_id
  // -------------------------------------------------------------------------
  for (const t of tableNames) {
    if (NO_TENANT_ID_ALLOWED.has(t) || TENANT_ONLY_TABLES.has(t)) continue;
    if (!has(t, 'company_id')) {
      add(
        'L-2',
        t,
        'tabel transaksi tanpa kolom company_id (dan tidak ada di allowlist tenant-only)',
      );
    }
  }
  // Daftar eksplisit: entri yang hilang dari schema adalah temuan (rename/drop
  // tanpa memperbarui lint), bukan dokumentasi basi.
  for (const t of TRANSACTION_TABLES) {
    if (!tableNames.includes(t)) continue;
    if (!has(t, 'company_id')) {
      add('L-2', t, 'terdaftar sebagai tabel transaksi tetapi tanpa kolom company_id');
    }
  }

  // -------------------------------------------------------------------------
  // L-3 — FK ke tabel company-scoped wajib komposit
  // -------------------------------------------------------------------------
  const companyScoped = new Set(
    tableNames.filter((t) => has(t, 'tenant_id') && has(t, 'company_id')),
  );
  for (const fk of cat.fks) {
    if (!companyScoped.has(fk.target_table)) continue;
    if (!companyScoped.has(fk.table_name)) continue; // sumber platform-scoped: bukan urusan L-3
    const cols = fk.columns;
    const composite = cols.includes('tenant_id') && cols.includes('company_id') && cols.length >= 3;
    if (!composite) {
      add(
        'L-3',
        fk.table_name,
        `FK ${fk.constraint_name} → ${fk.target_table} tidak komposit (kolom: ${cols.join(', ')})`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // L-4 — company_id nullable wajib FK terpisah tenant_id → tenants(id)
  // -------------------------------------------------------------------------
  // Alasan: FK komposit (tenant_id, company_id) memakai MATCH SIMPLE. Bila
  // company_id IS NULL, PostgreSQL tidak memeriksa FK sama sekali — termasuk
  // tidak memeriksa tenant_id. Tanpa FK satu kolom ini, baris dengan tenant_id
  // palsu dan company_id NULL lolos (INV-15).
  for (const t of tableNames) {
    const cid = colMeta(t, 'company_id');
    if (!cid || cid.not_null) continue; // hanya tabel company_id NULLABLE
    const hasTenantFk = cat.fks.some(
      (fk) =>
        fk.table_name === t &&
        fk.target_table === 'tenants' &&
        fk.columns.length === 1 &&
        fk.columns[0] === 'tenant_id',
    );
    if (!hasTenantFk) {
      add(
        'L-4',
        t,
        'company_id nullable tanpa FK terpisah tenant_id → tenants(id) — celah MATCH SIMPLE: baris dengan tenant_id palsu + company_id NULL lolos',
      );
    }
  }

  // -------------------------------------------------------------------------
  // L-5 — inventory_cost_balances tanpa kolom quantity*
  // -------------------------------------------------------------------------
  if (colsByTable.has('inventory_cost_balances')) {
    for (const c of colsByTable.get('inventory_cost_balances')) {
      if (/^quantity/i.test(c.column_name)) {
        add(
          'L-5',
          'inventory_cost_balances',
          `kolom ${c.column_name} dilarang (satu sumber quantity; ADR-009)`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // L-6 — tidak ada float/double/real untuk uang/qty
  // -------------------------------------------------------------------------
  for (const c of cat.columns) {
    const isFloat =
      ['double precision', 'real'].includes(c.data_type) ||
      ['float4', 'float8'].includes(c.udt_name);
    if (!isFloat) continue;
    const looksMoney =
      MONEY_COLUMNS.has(c.column_name) ||
      /(amount|price|cost|value|total|subtotal|balance)/i.test(c.column_name);
    const looksQty = /(quantity|qty)/i.test(c.column_name);
    if (looksMoney || looksQty) {
      add(
        'L-6',
        c.table_name,
        `kolom ${c.column_name} bertipe ${c.data_type} — uang/quantity wajib NUMERIC (ADR-011)`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // L-7 — setiap tabel company-scoped punya UNIQUE (tenant_id, company_id, id)
  // -------------------------------------------------------------------------
  // Unique ini adalah TARGET FK komposit. Tanpa ia, tabel anak tidak bisa
  // membentuk FK (tenant_id, company_id, id) dan isolasi company turun menjadi
  // janji di kode.
  const uniqueColsByTable = new Map();
  for (const u of cat.uniqueIndexes) {
    if (!uniqueColsByTable.has(u.table_name)) uniqueColsByTable.set(u.table_name, []);
    uniqueColsByTable.get(u.table_name).push(u.columns);
  }
  for (const t of companyScoped) {
    const ok = (uniqueColsByTable.get(t) ?? []).some(
      (cols) =>
        cols.length === 3 &&
        cols[0] === 'tenant_id' &&
        cols[1] === 'company_id' &&
        cols[2] === 'id',
    );
    if (!ok) {
      add(
        'L-7',
        t,
        'tabel company-scoped tanpa UNIQUE (tenant_id, company_id, id) — FK komposit tidak bisa dibentuk',
      );
    }
  }

  // -------------------------------------------------------------------------
  // L-8 — tabel tanpa tenant_id wajib ada di allowlist EKSPLISIT
  // -------------------------------------------------------------------------
  // Bukan pola nama: `platform_*` atau `*_definitions` TIDAK otomatis lolos.
  for (const t of tableNames) {
    if (has(t, 'tenant_id')) continue;
    if (!NO_TENANT_ID_ALLOWED.has(t)) {
      add(
        'L-8',
        t,
        'tabel tanpa tenant_id tidak ada di allowlist eksplisit — tabel baru tidak boleh lolos diam-diam',
      );
    }
  }

  // -------------------------------------------------------------------------
  // L-9 — setiap tabel ber-tenant_id punya RLS aktif
  // -------------------------------------------------------------------------
  for (const t of tableNames) {
    if (!has(t, 'tenant_id')) continue;
    const meta = tableMeta.get(t);
    if (!meta?.rls_enabled) {
      add('L-9', t, 'tabel ber-tenant_id tanpa RLS aktif (relrowsecurity = false)');
    }
  }

  // -------------------------------------------------------------------------
  // L-10 — tabel bisnis daftar tertutup wajib created_by uuid NOT NULL
  // -------------------------------------------------------------------------
  // Daftar tertutup literal (A-1), bukan pola nama. Tabel yang hilang dari
  // schema adalah temuan (rename/drop tanpa memperbarui lint).
  for (const t of CREATED_BY_REQUIRED) {
    if (!tableNames.includes(t)) {
      add('L-10', t, 'tabel daftar tertutup L-10 tidak ada di schema');
      continue;
    }
    const c = colMeta(t, 'created_by');
    if (!c) {
      add('L-10', t, 'tabel daftar tertutup tanpa kolom created_by (A-1)');
      continue;
    }
    if (c.udt_name !== 'uuid') {
      add('L-10', t, `created_by bertipe ${c.data_type} — wajib uuid`);
    }
    if (!c.not_null) {
      add('L-10', t, 'created_by nullable — wajib NOT NULL (A-1)');
    }
  }
  for (const t of CREATED_BY_EXEMPT) {
    if (!tableNames.includes(t)) continue;
    if (has(t, 'created_by')) {
      add(
        'L-10',
        t,
        'tabel pengecualian A-1 memakai created_by — pengecualian eksplisit, bukan pola',
      );
    }
  }

  // -------------------------------------------------------------------------
  // A-1 — tabel append-only wajib punya trigger
  // -------------------------------------------------------------------------
  for (const t of APPEND_ONLY_TABLES) {
    if (!tableNames.includes(t)) continue;
    if (!(triggersByTable.get(t) ?? []).length) {
      add('A-1', t, 'tabel append-only tanpa trigger penjaga UPDATE/DELETE');
    }
  }

  // -------------------------------------------------------------------------
  // A-2 — tabel ber-RLS wajib FORCE
  // -------------------------------------------------------------------------
  for (const t of tableNames) {
    if (!has(t, 'tenant_id')) continue;
    const meta = tableMeta.get(t);
    if (meta?.rls_enabled && !meta.rls_forced) {
      add('A-2', t, 'RLS aktif tetapi tidak FORCE (owner tabel melewati policy)');
    }
    if (meta?.rls_enabled && !(policiesByTable.get(t) ?? []).length) {
      add('A-2', t, 'RLS aktif tetapi tidak ada policy');
    }
  }

  // -------------------------------------------------------------------------
  // C-1 — kolom status wajib punya CHECK berisi daftar nilai
  // -------------------------------------------------------------------------
  for (const c of cat.columns) {
    if (c.column_name !== 'status') continue;
    const checks = (cat.checks ?? []).filter((k) => k.table_name === c.table_name);
    const guarded = checks.some(
      (k) => /status/i.test(k.def) && (/= ANY \(ARRAY\[/i.test(k.def) || /IN \(/i.test(k.def)),
    );
    if (!guarded) {
      add('C-1', c.table_name, 'kolom status tanpa CHECK (status IN (...))');
    }
  }

  // -------------------------------------------------------------------------
  // P-1 — PK wajib uuid
  // -------------------------------------------------------------------------
  const BIGINT_PK_ALLOWED = new Set(['inventory_cost_ledger']);
  const COMPOSITE_PK_ALLOWED = new Set(['inbox_processed_events']);
  for (const pk of cat.pks) {
    if (BIGINT_PK_ALLOWED.has(pk.table_name)) continue;
    const cols = (colsByTable.get(pk.table_name) ?? []).filter((c) =>
      pk.columns.includes(c.column_name),
    );
    if (COMPOSITE_PK_ALLOWED.has(pk.table_name) && cols.some((c) => c.udt_name === 'uuid'))
      continue;
    for (const c of cols) {
      if (c.udt_name !== 'uuid') {
        add(
          'P-1',
          pk.table_name,
          `PK ${c.column_name} bertipe ${c.udt_name} — wajib uuid (UUIDv7)`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // S1..S4 — ADR-0034. Semua gagal-tertutup.
  // -------------------------------------------------------------------------
  const roles = new Map((cat.roles ?? []).map((r) => [r.rolname, r]));

  for (const m of cat.roleMemberships ?? []) {
    add(
      'S1',
      'pg_auth_members',
      `role ${m.granted_role} diberikan kepada ${m.member_role}${m.admin_option ? ' (WITH ADMIN OPTION)' : ''} — tidak ada role lain yang boleh SET ROLE menjadi role SECURITY DEFINER`,
    );
  }

  // S6 — solva_scheduler: tanpa login/BYPASSRLS, hak baca kolom status saja (DEC-R1A-29).
  const scheduler = roles.get(SCHEDULER_ROLE);
  if (scheduler) {
    if (scheduler.rolcanlogin) add('S6', SCHEDULER_ROLE, 'rolcanlogin = true');
    if (scheduler.rolbypassrls) add('S6', SCHEDULER_ROLE, 'rolbypassrls = true');
    if (scheduler.rolsuper) add('S6', SCHEDULER_ROLE, 'rolsuper = true');
    for (const p of cat.schedulerPrivs ?? []) {
      const key = `${p.table_name}.${p.column_name ?? '*'}:${p.privilege_type}`;
      if (!SCHEDULER_ALLOWED_PRIVS.has(key)) {
        add('S6', SCHEDULER_ROLE, `hak di luar daftar: ${key}`);
      }
    }
  }

  const expectedRoles = [RESOLVER_ROLE, APP_ROLE];
  const missingRoles = expectedRoles.filter((n) => !roles.has(n));
  if (missingRoles.length) {
    add(
      'S2',
      'pg_roles',
      `role wajib tidak ada: ${missingRoles.join(', ')} — role yang hilang bukan role yang patuh`,
    );
  }
  const resolver = roles.get(RESOLVER_ROLE);
  if (resolver) {
    if (resolver.rolcanlogin) {
      add('S2', RESOLVER_ROLE, 'rolcanlogin = true — resolver bukan jalur koneksi');
    }
    if (!resolver.rolbypassrls) {
      add(
        'S2',
        RESOLVER_ROLE,
        'rolbypassrls = false — fungsi SECURITY DEFINER miliknya akan fail-closed',
      );
    }
  }
  const appRw = roles.get(APP_ROLE);
  if (appRw && appRw.rolbypassrls) {
    add('S2', APP_ROLE, 'rolbypassrls = true — koneksi aplikasi tidak boleh melewati RLS');
  }

  // S5 — fungsi SECURITY DEFINER: daftar tertutup, milik resolver,
  // search_path terkunci (pg_temp terakhir), tanpa EXECUTE untuk PUBLIC.
  const seenSecdef = new Set();
  for (const f of cat.secdefFunctions ?? []) {
    seenSecdef.add(f.signature);
    const allowed = SECDEF_ALLOWLIST.get(f.signature);
    if (!allowed) {
      add(
        'S5',
        f.signature,
        'fungsi SECURITY DEFINER di luar daftar tertutup (butuh approval pemilik)',
      );
      continue;
    }
    const owner = allowed.owner ?? RESOLVER_ROLE;
    if (f.owner !== owner) {
      add('S5', f.signature, `dimiliki ${f.owner} — wajib ${owner}`);
    }
    if (!(f.proconfig ?? []).includes(SECDEF_SEARCH_PATH)) {
      add('S5', f.signature, `search_path tidak terkunci — wajib "${SECDEF_SEARCH_PATH}"`);
    }
    if (f.public_execute) {
      add('S5', f.signature, 'EXECUTE untuk PUBLIC — wajib dicabut');
    }
    if (f.app_rw_execute === true && !allowed.appRw) {
      add('S5', f.signature, `${APP_ROLE} dapat EXECUTE — fungsi ini hanya untuk jalur auth`);
    }
  }
  for (const sig of SECDEF_ALLOWLIST.keys()) {
    if (!seenSecdef.has(sig)) {
      add('S5', sig, 'fungsi SECURITY DEFINER dalam daftar tidak ada / bukan SECURITY DEFINER');
    }
  }

  if (!appRw) {
    add('S3', APP_ROLE, `role ${APP_ROLE} tidak ada — hak tulis tidak bisa diverifikasi`);
    add('S4', APP_ROLE, `role ${APP_ROLE} tidak ada — tabel writable tidak bisa diverifikasi`);
  } else {
    for (const p of cat.tablePrivs ?? []) {
      // S3 — tenants/users/tenant_entitlements baca-saja.
      if (['tenants', 'users', 'tenant_entitlements'].includes(p.table_name)) {
        for (const [priv, flag] of WRITE_PRIVS) {
          if (p[flag]) {
            add(
              'S3',
              p.table_name,
              `${APP_ROLE} masih memegang ${priv} pada ${p.table_name} — hak tulis wajib dicabut`,
            );
          }
        }
      }

      // S4 — setiap tabel yang WRITABLE oleh app_rw wajib tenant-scoped + RLS.
      const writable = WRITE_PRIVS.some(([, flag]) => p[flag]);
      if (!writable) continue;
      const meta = tableMeta.get(p.table_name);
      const hasTenantId = has(p.table_name, 'tenant_id');
      if (!hasTenantId) {
        add('S4', p.table_name, `${APP_ROLE} bisa menulis tabel tanpa tenant_id`);
        continue;
      }
      if (!meta?.rls_enabled)
        add(
          'S4',
          p.table_name,
          `${APP_ROLE} bisa menulis tabel tenant-scoped yang RLS-nya TIDAK aktif`,
        );
      if (!meta?.rls_forced)
        add(
          'S4',
          p.table_name,
          `${APP_ROLE} bisa menulis tabel tenant-scoped yang RLS-nya tidak FORCE`,
        );
      if (!(policiesByTable.get(p.table_name) ?? []).length)
        add('S4', p.table_name, `${APP_ROLE} bisa menulis tabel tenant-scoped tanpa policy RLS`);
    }
  }

  return violations;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL wajib di-set');
  process.exit(2);
}

const client = new Client({ connectionString: url });
try {
  await client.connect();
  const cat = {};
  for (const [k, sql] of Object.entries(Q)) {
    if (k === 'tablePrivs') continue;
    cat[k] = (await client.query(sql)).rows;
  }
  const roleNames = new Set(cat.roles.map((r) => r.rolname));
  cat.tablePrivs = roleNames.has(APP_ROLE) ? (await client.query(Q.tablePrivs)).rows : [];

  // `pg` mengembalikan kolom array Postgres sebagai string literal ("{a,b}").
  const toArray = (v) =>
    Array.isArray(v)
      ? v
      : typeof v === 'string'
        ? v
            .replace(/^\{|\}$/g, '')
            .split(',')
            .filter(Boolean)
        : [];
  for (const fk of cat.fks) {
    fk.columns = toArray(fk.columns);
    fk.target_columns = toArray(fk.target_columns);
  }
  for (const pk of cat.pks) pk.columns = toArray(pk.columns);
  for (const u of cat.uniqueIndexes) u.columns = toArray(u.columns);

  const violations = runLint(cat);
  const asJson = process.argv.includes('--json');

  if (asJson) {
    console.log(JSON.stringify({ tables: cat.tables.length, violations }, null, 2));
  } else {
    console.log(
      `schema-lint: ${cat.tables.length} tabel diperiksa, ${violations.length} pelanggaran`,
    );
    for (const v of violations) {
      console.log(`  ✗ ${v.rule}  ${v.table}: ${v.message}`);
    }
    if (!violations.length) {
      console.log(
        '  ✓ L-1..L-10 (kontrak 06-checklist-dor.md §5) + A-1/A-2/C-1/P-1 + S1..S6 lolos',
      );
    }
  }
  process.exit(violations.length ? 1 : 0);
} catch (err) {
  console.error('schema-lint gagal:', err.message);
  process.exit(2);
} finally {
  await client.end().catch(() => {});
}
