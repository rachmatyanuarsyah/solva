# Model Data
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1.1 · Sumber kebenaran untuk: konvensi, ERD, katalog tabel, physical schema, migration governance, retensi

## 9. Model Data

### 9.1 Konvensi

- Primary key UUIDv7. Kolom wajib tabel bisnis: `id`, `tenant_id`, `created_at`, `updated_at`; tabel transaksi/ledger juga `company_id` dan `created_by` (nullable untuk system actor).
- Uang `NUMERIC(19,4)`; unit cost/average cost `NUMERIC(24,8)`; quantity `NUMERIC(20,6)`; rate `NUMERIC(12,8)`. Float/double dilarang.
- Waktu `timestamptz`; timezone tampilan dari company.
- Status `TEXT` dengan `CHECK`; perubahan daftar nilai lewat migration.
- Soft delete hanya untuk master data (produk, supplier, customer, kategori, konten). Dilarang untuk ledger, jurnal, movement, payment event, outbox, audit log, dan `tax_point_entries`.
- Index tenant/company pada semua jalur query; index `(status, created_at)`, referensi eksternal, `expires_at`, dan `(tenant_id, company_id, warehouse_id, sku_id, id)` pada kedua ledger inventory.

### 9.2 ERD inti

```mermaid
erDiagram
  TENANTS ||--o{ COMPANIES : memiliki
  COMPANIES ||--o{ STOREFRONTS : memiliki
  STOREFRONTS ||--o{ STOREFRONT_DOMAINS : "dilayani di"
  COMPANIES ||--o{ CUSTOMER_ACCOUNTS : memiliki
  COMPANIES ||--o{ WAREHOUSES : memiliki
  COMPANIES ||--o{ SKUS : memiliki
  CUSTOMER_ACCOUNTS ||--o{ ORDERS : membuat
  ORDERS ||--|{ ORDER_LINES : berisi
  ORDERS ||--|| PAYMENTS : dibayar
  PAYMENTS ||--o{ PAYMENT_RECEIPTS : menerima
  PAYMENT_RECEIPTS ||--o{ TAX_POINT_ENTRIES : menghasilkan
  ORDERS ||--o{ FULFILLMENTS : dipenuhi
  FULFILLMENTS ||--o{ SHIPMENTS : dikirim
  ORDERS ||--o{ SHIPPING_PASS_THROUGH_ENTRIES : "titipan ongkir"
  ORDER_LINES ||--o{ INVENTORY_RESERVATIONS : menahan
  WAREHOUSES ||--o{ INVENTORY_BALANCES : proyeksi
  INVENTORY_POSTINGS ||--|{ INVENTORY_MOVEMENTS : menulis
  INVENTORY_MOVEMENTS ||--o| INVENTORY_COST_LEDGER : dinilai
  INVENTORY_POSTINGS ||--o| JOURNAL_ENTRIES : menjurnal
  JOURNAL_ENTRIES ||--|{ JOURNAL_LINES : berisi
```

### 9.3 Katalog tabel

| Modul | Tabel | Scope |
|---|---|---|
| Platform | `tenants`, `plans`, `tenant_entitlements`, `platform_role_assignments`, `support_access_grants`, `break_glass_events`, `platform_databases` [R6], `storefront_domains` | Platform |
| Identity | `users`, `user_credentials`, `mfa_recovery_codes`, `sessions`, `tenant_memberships`, `company_memberships`, `roles`, `role_permissions`, `role_assignments` | Platform/Tenant |
| Organisasi | `companies`, `branches`, `business_units` [R4], `channels`, `storefronts`, `module_settings`, `config_parameters`, `document_sequences` | Tenant/Company |
| Katalog | `products`, `product_variants`, `skus`, `sku_barcodes`, `categories`, `brands`, `product_media`, `uoms` | Company |
| Pricing/Promosi | `price_lists`, `price_list_items`, `pricing_rules`, `price_change_requests` [R2], `customer_groups` [R2], `promotions`, `promotion_rules`, `vouchers`, `voucher_redemptions` | Company |
| Pajak | `company_tax_profiles`, `company_tax_profile_history`, `tax_point_entries`, `tax_exports` | Company |
| Customer | `customer_accounts`, `customer_credentials`, `customer_addresses`, `customer_access_requests`, `carts`, `cart_lines`, `checkout_identity_counters`, `data_subject_requests` | Company |
| Order | `orders`, `order_lines`, `order_status_history`, `order_promotions` | Company |
| Pembayaran | `payments`, `payment_receipts`, `payment_proofs`, `payment_events`, `bank_statement_imports`, `bank_statement_lines`, `refunds`, `refund_destinations`, `refund_proofs`, `refund_events` | Company |
| Fulfillment | `fulfillments`, `fulfillment_lines`, `shipping_methods`, `shipping_quotes`, `shipments`, `shipment_lines`, `shipment_events`, `shipping_pass_through_entries`, `shipment_charges`, `fulfillment_billing_waivers` | Company |
| Retur | `return_requests`, `return_lines`, `sales_credit_notes` | Company |
| Inventory & costing | 9.6, ditambah `warehouse_locations`, `inventory_lots` [R2], `stock_counts`, `stock_count_lines`, `inventory_reservations`, `cost_snapshots`, `landed_costs` [R2], `landed_cost_allocations` [R2] | Company |
| Purchasing | `suppliers`, `purchase_orders`, `purchase_order_lines`, `supplier_bank_accounts`, `goods_receipts`, `goods_receipt_lines`, `supplier_bills`, `supplier_bill_lines`, `supplier_payments`, `supplier_returns`, `supplier_return_lines` | Company |
| Akuntansi | `accounts`, `account_mappings`, `accounting_periods`, `journal_entries`, `journal_lines`, `cash_bank_accounts`, `sales_invoices`, `sales_invoice_lines`, `posting_policy_versions` | Company |
| Saldo awal | `opening_balances`, `opening_balance_lines` (juga `opening_grni_items` milik Purchasing dan `opening_deposits` milik Payment) | Company |
| Notifikasi | `notification_templates`, `notification_deliveries` | Company |
| CMS & SEO | `content_items`, `content_revisions`, `media_assets`, `media_renditions`, `storefront_seo_settings`, `redirects` | Company |
| Analytics | `analytics_settings`, `analytics_destinations`, `consent_notices`, `consent_records`, `order_attributions`, `analytics_deliveries` | Company |
| Integrasi | `integration_connections`, `integration_external_ids`, `accounting_sync_jobs` [R3] | Company |
| Infrastruktur | `outbox_events`, `inbox_processed_events`, `idempotency_records`, `job_runs`, `audit_logs`, `export_jobs`, `export_objects` | Tenant/Company |
| Manufacturing [R5] | `bom_headers`, `bom_components`, `production_orders`, `production_material_consumptions`, `production_output_lots` | Company |

### 9.4 Tabel organisasi dan storefront

```text
tenants(
  id PK, slug UNIQUE, name, plan_id FK,
  status CHECK (status IN ('PROVISIONING','ACTIVE','SUSPENDED','OFFBOARDING','CLOSED')),
  deployment_mode CHECK (deployment_mode IN ('SAAS_SHARED','SAAS_DEDICATED','SELF_HOSTED')) DEFAULT 'SAAS_SHARED',
  created_at, updated_at
)

companies(
  id PK, tenant_id FK, legal_name, display_name, registration_no NULL, tax_id NULL,
  base_currency CHAR(3) NOT NULL DEFAULT 'IDR', timezone NOT NULL DEFAULT 'Asia/Jakarta',
  fiscal_year_start_month SMALLINT NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),   -- dikunci setelah ada posting (3.1.15.7)
  cut_over_date DATE NULL, status,
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, legal_name)
)

company_memberships(
  id PK, tenant_id, company_id, user_id, status,
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  UNIQUE (tenant_id, company_id, user_id)
)

storefronts(
  id PK, tenant_id, company_id, channel_id, name, status,
  kind CHECK (kind IN ('PUBLIC','MANUAL_ORDER')) DEFAULT 'PUBLIC',  -- MANUAL_ORDER: internal, channel MANUAL, tanpa domain, satu per company (DEC-R1A-34)
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  UNIQUE (tenant_id, company_id, id)
)

storefront_domains(
  id PK, tenant_id, company_id, storefront_id,
  domain TEXT NOT NULL,                              -- lower-case; unik global untuk VERIFIED/ACTIVE (R1a `19` §1)
  domain_type CHECK (domain_type IN ('PLATFORM_SUBDOMAIN','CUSTOM')),
  status CHECK (status IN ('PENDING_VERIFICATION','VERIFIED','ACTIVE','FAILED','DISABLED')),
  is_primary BOOLEAN NOT NULL DEFAULT false, verified_at NULL, activated_at NULL,
  FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts(tenant_id, company_id, id),
  UNIQUE (storefront_id) WHERE is_primary,                  -- partial unique index
  UNIQUE (domain) WHERE status IN ('VERIFIED','ACTIVE'),
  UNIQUE (storefront_id, domain),
  UNIQUE (storefront_id) WHERE domain_type = 'CUSTOM'
)

module_settings(
  id PK, tenant_id, company_id NULL, module_key, state, config JSONB, updated_by, updated_at,
  UNIQUE (tenant_id, company_id, module_key) NULLS NOT DISTINCT
)
```

Resolver storefront membaca tenant/company dari `storefronts` lewat FK di atas, bukan dari kolom `storefront_domains`.

### 9.5 Unique key utama

- `skus (tenant_id, company_id, sku_code)`; `orders (tenant_id, company_id, order_number)`.
- `journal_entries (tenant_id, company_id, journal_number)` dan source posting key (3.1.15.6).
- `supplier_bills (tenant_id, company_id, supplier_id, bill_number)`, partial untuk status selain `VOID` (DEF-R1A-110).
- `customer_accounts (tenant_id, company_id, email_normalized)`.
- `carts (tenant_id, company_id, storefront_id, customer_account_id)`, partial untuk cart akun `ACTIVE` (kontrak R1a `18` §5).
- `idempotency_records (tenant_id, operation, idempotency_key)`.
- `integration_external_ids (tenant_id, company_id, provider, external_object_type, external_id)`.
- `price_list_items`: exclusion constraint rentang efektif.
- `opening_balances`: satu baris `POSTED` per `(tenant_id, company_id)` (partial unique index).
- `payment_proofs (tenant_id, company_id, sha256)` non-unik dengan index untuk deteksi duplikat.
- `bank_statement_lines (tenant_id, company_id, cash_bank_account_id, line_hash)` unik.
- `redirects (tenant_id, company_id, storefront_id, from_path)` unik.

### 9.6 Physical schema dan migration

Nama kolom dapat mengikuti konvensi Drizzle, tetapi tipe, constraint, dan semantik wajib sama.

```text
warehouses(
  id PK, tenant_id, company_id, code, name, branch_id NULL, address NULL, status,
  warehouse_type TEXT NOT NULL DEFAULT 'PHYSICAL'
      CHECK (warehouse_type IN ('PHYSICAL','IN_TRANSIT')),
  is_sellable BOOLEAN NOT NULL DEFAULT true,
  CHECK (warehouse_type = 'PHYSICAL' OR is_sellable = false),   -- IN_TRANSIT selalu non-sellable
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id) WHERE warehouse_type = 'IN_TRANSIT'   -- partial unique index
)

inventory_postings(
  id PK, tenant_id, company_id,
  posting_type TEXT NOT NULL,          -- RECEIPT, ISSUE, TRANSFER_DISPATCH, TRANSFER_RECEIPT,
                                       -- TRANSFER_DISCREPANCY, TRANSFER_RECALL, ADJUSTMENT, STOCK_COUNT, OPENING_BALANCE,
                                       -- RETURN, SUPPLIER_RETURN, REVERSAL
  source_type, source_id, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
  journal_entry_id NULL, journal_skip_reason NULL,
  posted_at timestamptz NOT NULL, document_date date NOT NULL, effective_period_id NOT NULL,   -- 3.1.14.8
  created_by NULL, correlation_id NOT NULL,
  UNIQUE (tenant_id, company_id, posting_type, idempotency_key),
  FK (tenant_id, company_id) → companies(tenant_id, id)
)

inventory_movements(
  id PK, tenant_id, company_id, inventory_posting_id NOT NULL,
  warehouse_id, location_id NOT NULL, sku_id, lot_id NULL, stock_transfer_id NULL,
  stock_transfer_line_id NULL,
  movement_type TEXT NOT NULL,         -- OPENING_IN, RECEIPT_IN, ISSUE_OUT, TRANSFER_DISPATCH_OUT, TRANSFER_DISPATCH_IN,
                                       -- TRANSFER_RECEIPT_OUT, TRANSFER_RECEIPT_IN, TRANSFER_DISCREPANCY_OUT,
                                       -- TRANSFER_RECALL_OUT, TRANSFER_RECALL_IN, ADJUSTMENT_IN, ADJUSTMENT_OUT,
                                       -- RETURN_IN, SUPPLIER_RETURN_OUT, REVERSAL
  quantity_delta NUMERIC(20,6) NOT NULL CHECK (quantity_delta <> 0),
  reversal_of_id NULL REFERENCES inventory_movements(id),
  source_type, source_id, source_line_id, posted_at, document_date, created_by, correlation_id,
  FK (tenant_id, company_id, warehouse_id) → warehouses(tenant_id, company_id, id),
  UNIQUE (inventory_posting_id, warehouse_id, sku_id, lot_id, stock_transfer_line_id, movement_type)
    NULLS NOT DISTINCT
)

inventory_balances(
  tenant_id, company_id, warehouse_id, sku_id,
  quantity_on_hand  NUMERIC(20,6) NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
  quantity_reserved NUMERIC(20,6) NOT NULL DEFAULT 0 CHECK (quantity_reserved >= 0),
  quantity_available NUMERIC(20,6) GENERATED ALWAYS AS (quantity_on_hand - quantity_reserved) STORED,
  version BIGINT NOT NULL DEFAULT 0, updated_at,
  CHECK (quantity_reserved <= quantity_on_hand),
  PRIMARY KEY (tenant_id, company_id, warehouse_id, sku_id),
  FK (tenant_id, company_id, warehouse_id) → warehouses(tenant_id, company_id, id)
)

inventory_balance_details(
  tenant_id, company_id, warehouse_id, location_id, sku_id, lot_id NULL, stock_transfer_id NULL,
  quantity_on_hand NUMERIC(20,6) NOT NULL CHECK (quantity_on_hand >= 0),
  UNIQUE (tenant_id, company_id, warehouse_id, location_id, sku_id, lot_id, stock_transfer_id)
    NULLS NOT DISTINCT
)

inventory_cost_balances(
  tenant_id, company_id, warehouse_id, sku_id,
  inventory_value NUMERIC(19,4) NOT NULL DEFAULT 0 CHECK (inventory_value >= 0),
  average_cost NUMERIC(24,8) NOT NULL DEFAULT 0 CHECK (average_cost >= 0),
  last_cost_ledger_id NULL, version BIGINT NOT NULL DEFAULT 0, updated_at,
  PRIMARY KEY (tenant_id, company_id, warehouse_id, sku_id),
  FK (tenant_id, company_id, warehouse_id, sku_id) → inventory_balances(...)   -- 1:1
  -- TIDAK ADA kolom quantity
)

inventory_cost_ledger(
  id PK (bigint identity; urutan id = urutan posting per pool),
  tenant_id, company_id, warehouse_id, sku_id, inventory_posting_id NOT NULL,
  inventory_movement_id NULL UNIQUE REFERENCES inventory_movements(id),
  quantity_delta NUMERIC(20,6) NOT NULL, value_delta NUMERIC(19,4) NOT NULL,
  unit_cost NUMERIC(24,8), balance_quantity_after NUMERIC(20,6) NOT NULL,
  balance_value_after NUMERIC(19,4) NOT NULL, average_cost_after NUMERIC(24,8) NOT NULL,
  transaction_type, reversal_of_id NULL, posted_at, created_by,
  CHECK ((inventory_movement_id IS NULL) = (quantity_delta = 0))   -- value-only ⇔ tanpa movement
)

stock_transfers(
  id PK, tenant_id, company_id, transfer_number,
  source_warehouse_id, destination_warehouse_id,
  status TEXT NOT NULL CHECK (status IN ('DRAFT','DISPATCHED','PARTIALLY_RECEIVED','COMPLETED','CANCELLED')),
  dispatched_at NULL, completed_at NULL, version,
  CHECK (source_warehouse_id <> destination_warehouse_id),
  FK (tenant_id, company_id, source_warehouse_id) → warehouses(tenant_id, company_id, id),
  FK (tenant_id, company_id, destination_warehouse_id) → warehouses(tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, transfer_number)
)

stock_transfer_lines(
  id PK, tenant_id, company_id, stock_transfer_id, sku_id, lot_id NULL,
  planned_qty NUMERIC(20,6) NOT NULL CHECK (planned_qty > 0),
  dispatched_qty, received_qty, discrepancy_qty, recalled_qty   NUMERIC(20,6) NOT NULL DEFAULT 0,
  dispatched_value, received_value, discrepancy_value, recalled_value NUMERIC(19,4) NOT NULL DEFAULT 0,
  outstanding_qty   GENERATED ALWAYS AS (dispatched_qty - received_qty - discrepancy_qty - recalled_qty) STORED,
  outstanding_value GENERATED ALWAYS AS (dispatched_value - received_value - discrepancy_value - recalled_value) STORED,
  CHECK (outstanding_qty >= 0), CHECK (outstanding_value >= 0),
  CHECK (outstanding_qty > 0 OR outstanding_value = 0)
)

stock_transfer_discrepancies(
  id PK, tenant_id, company_id, stock_transfer_line_id, quantity NUMERIC(20,6) NOT NULL CHECK (quantity > 0),
  reason TEXT NOT NULL CHECK (reason IN ('LOST','SHORT_SHIPPED','DAMAGED_IN_TRANSIT')), note,
  status TEXT NOT NULL CHECK (status IN ('PENDING_APPROVAL','APPROVED','REJECTED')),
  reported_by NOT NULL, approved_by NULL, inventory_posting_id NULL,
  CHECK (approved_by IS NULL OR approved_by <> reported_by OR <parameter discrepancy_requires_approval = false>)
  -- syarat terakhir ditegakkan application service karena bergantung parameter company
)

inventory_reconciliation_runs(id, tenant_id, company_id, trigger, status, started_at, finished_at, checked_pools, exception_count)  -- kolom antrean: kontrak R1a 15 §2
inventory_projection_rebuilds(id, tenant_id, company_id, warehouse_id, sku_id, last_cost_ledger_id, before JSONB, after JSONB, reason, created_by, created_at)  -- insert-only, kontrak R1a 15 §2
inventory_reconciliation_exceptions(id, tenant_id, company_id, run_id, check_code, warehouse_id, sku_id, expected, actual, detail JSONB)
```

Trigger wajib (di luar check constraint):

- `inventory_movements`, `inventory_cost_ledger`, `inventory_postings`: tolak `UPDATE` dan `DELETE`.
- `inventory_reservations` dan `inventory_balances`: tolak reservasi atau `quantity_reserved > 0` pada warehouse `IN_TRANSIT`.
- `inventory_movements`: tolak `movement_type` di luar daftar 3.1.12.6 butir 6 untuk warehouse `IN_TRANSIT`; tolak `stock_transfer_id` NULL untuk warehouse `IN_TRANSIT` dan non-NULL untuk warehouse fisik.
- `stock_transfers`: tolak gudang asal/tujuan bertipe `IN_TRANSIT`; tolak transisi status di luar 3.1.12.7.1.

```text
inventory_period_snapshots(
  tenant_id, company_id, warehouse_id, sku_id, accounting_period_id,
  quantity NUMERIC(20,6), value NUMERIC(19,4), last_movement_id, last_cost_ledger_id, created_at,
  PRIMARY KEY (tenant_id, company_id, warehouse_id, sku_id, accounting_period_id)
)
-- Index wajib: (tenant_id, company_id, warehouse_id, sku_id, id) pada inventory_movements dan inventory_cost_ledger
```

Data struktural (warehouse `IN_TRANSIT` dan lokasi sistemnya) dibuat oleh service provisioning company (3.1.1.5), bukan seed. Aturan migration dan schema lint: 9.8.


### 9.7 Tabel tambahan (pajak, saldo awal, pembayaran, ongkir, analytics, notifikasi, kebijakan posting)

```text
company_tax_profiles(
  tenant_id, company_id PK-pair, vat_state CHECK (vat_state IN ('DISABLED','ACTIVE')),   -- DRAINING ditambahkan bersama lifecycle modul penuh [R3]
  vat_rate NUMERIC(12,8) NULL, vat_base_ratio NUMERIC(12,8) NULL, prices_include_tax BOOLEAN,
  effective_from DATE NULL, tax_identity_no NULL, version BIGINT
)
company_tax_profile_history(… salinan setiap versi profil, actor, alasan, regulation_refs JSONB NOT NULL, ai_review_ref NULL,
  checked_by NULL, approved_by NULL, approved_at NULL, created_at)   -- 3.1.7.8

tax_point_entries(
  id PK, tenant_id, company_id, order_id, payment_receipt_id NULL, credit_note_id NULL, refund_id NULL,
  entry_type CHECK (entry_type IN ('SALE','CANCELLATION','RETURN')),
  tax_point_date DATE NOT NULL, dpp NUMERIC(19,4) NOT NULL, vat NUMERIC(19,4) NOT NULL,
  vat_rate_applied NUMERIC(12,8), buyer_tax_identity NULL, exported_in_id NULL, created_at
)

opening_balances(id PK, tenant_id, company_id, cut_over_date DATE, status, approved_by, posted_at, inventory_posting_id, journal_entry_id)   -- kolom lengkap, opening_grni_items, dan opening_deposits: kontrak R1a 14 §2
opening_balance_lines(
  id PK, opening_balance_id, line_type CHECK (line_type IN ('STOCK','AP_OPEN','GRNI_OPEN','CUSTOMER_DEPOSIT','CASH_BANK','OTHER')),
  warehouse_id NULL, sku_id NULL, lot_id NULL, qty NULL, unit_cost NULL,
  supplier_id NULL, external_ref NULL, due_date NULL, order_id NULL,
  account_id NULL, cash_bank_account_id NULL, amount NUMERIC(19,4), side CHECK (side IN ('DR','CR')), source_row INT
)

payment_proofs(id PK, tenant_id, company_id, payment_id, object_key, sha256 CHAR(64), uploaded_by_type, review_status, checklist JSONB)
bank_statement_imports(id PK, tenant_id, company_id, cash_bank_account_id, file_object_key, imported_by, row_count)
bank_statement_lines(id PK, import_id, tenant_id, company_id, cash_bank_account_id, txn_date, amount, description,
  line_hash CHAR(64), match_status CHECK (match_status IN ('UNMATCHED','SUGGESTED','CONFIRMED','IGNORED')), payment_receipt_id NULL)

shipping_pass_through_entries(
  id PK, tenant_id, company_id, order_id, shipment_id NULL,
  entry_type CHECK (entry_type IN ('COLLECTED','COURIER_BILLED','REFUNDED','SURPLUS_CLOSED','COURIER_BILL_VOIDED','SURPLUS_REOPENED','COLLECTION_REVERSED')),
  amount NUMERIC(19,4) NOT NULL, source_type, source_id, reversal_of_id NULL, created_at
)   -- saldo titipan per order = SUM(COLLECTED, COURIER_BILL_VOIDED, SURPLUS_REOPENED) − SUM(lainnya) ≥ 0

analytics_settings(storefront_id PK, tenant_id, company_id, privacy_policy_url, policy_version)
analytics_destinations(id PK, tenant_id, company_id, storefront_id, destination, public_id, secret terenkripsi, test_event_code NULL,
  environment, browser_enabled, server_enabled, UNIQUE(storefront_id, destination))
order_attributions(id PK, order_id UNIQUE per company, tenant_id, company_id, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
  gclid, fbclid, ttclid, fbp, fbc, ttp, landing_path, referrer, consent_state JSONB, user_agent,
  storefront_id, subject_ref NULL, ga_client_id NULL, ga_session_id NULL, analytics_withdrawn_at NULL, marketing_withdrawn_at NULL)
consent_notices(notice_hash, tenant_id, company_id, storefront_id, body)
consent_records(id PK, tenant_id, company_id, storefront_id, subject_ref, categories JSONB, recipients, policy_version, notice_hash, granted_at, withdrawn_at NULL)
analytics_deliveries(id PK, tenant_id, company_id, storefront_id, order_id, refund_id NULL, event_name, event_id, destination CHECK (destination IN ('GA4','META','TIKTOK')),
  status, skip_reason NULL, attempts, next_attempt_at, last_error NULL, sent_at NULL, UNIQUE (tenant_id, company_id, event_id, destination))

notification_templates(id PK, tenant_id, company_id, storefront_id NULL, template_key, channel, subject, body, version, active)
notification_deliveries(id PK, tenant_id, company_id, event_id, template_key, recipient_hash, channel, status, attempts,
  provider_message_id NULL, UNIQUE (event_id, template_key, recipient_hash))

checkout_identity_counters(tenant_id, company_id, storefront_id, identity_type CHECK (identity_type IN ('EMAIL','DEVICE','IP','CUSTOMER')),
  identity_hash, unpaid_count INT CHECK (unpaid_count >= 0), PRIMARY KEY (tenant_id, company_id, storefront_id, identity_type, identity_hash))

redirects(id PK, tenant_id, company_id, storefront_id, from_path, to_path NULL, status_code CHECK (status_code IN (301,410)), source CHECK (source IN ('AUTO_SLUG','AUTO_DELETE','MANUAL')))
data_subject_requests(id PK, tenant_id, company_id, customer_id, request_type CHECK (request_type IN ('ACCESS','CORRECTION','DELETION')), status, due_at, completed_at)
posting_policy_versions(
  id PK, version_no INT UNIQUE, effective_from, content_ref, 
  review_status CHECK (review_status IN ('NOT_REVIEWED','ACCOUNTANT_REVIEWED')) DEFAULT 'NOT_REVIEWED',
  accountant_name NULL, accountant_reviewed_at NULL, accountant_report_ref NULL
)   -- platform-scoped: satu kebijakan berlaku untuk semua tenant
company_policy_approvals(tenant_id, company_id, policy_version_id, approved_by, approved_at, checklist_ref, ai_review_ref NULL,
  PRIMARY KEY (tenant_id, company_id, policy_version_id))
landed_cost_allocations(id PK, tenant_id, company_id, landed_cost_line_id, goods_receipt_line_id,
  allocation_basis_used CHECK (allocation_basis_used IN ('VALUE','QUANTITY','WEIGHT')), basis_value NUMERIC(24,8),
  allocated_amount NUMERIC(19,4), inventory_amount NUMERIC(19,4), cogs_amount NUMERIC(19,4))   -- [R2] 3.1.14.9
mfa_recovery_codes(id PK, user_id, code_hash, used_at NULL)
break_glass_events(id PK, tenant_id, target_user_id, requested_by, approved_by, verification_evidence_ref, action, created_at)
```

### 9.8 Migration governance

- Setiap perubahan schema lewat migration berversi, review, rencana rollback/forward-fix, dan test otomatis. `drizzle-kit push`/schema sync di production dilarang.
- Perubahan berpotensi destruktif memakai expand → migrate (backfill resumable dan idempotent) → contract.
- Seed data terpisah dari migration; data struktural company dibuat service provisioning.
- Backup sebelum migration berisiko; uji migration dan restore di staging.
- **Schema lint di CI wajib gagal** bila: tabel bisnis tanpa `tenant_id`; tabel transaksi tanpa `company_id`; **tabel apa pun** yang membawa `tenant_id` + `company_id` dan memiliki FK ke tabel company-scoped tanpa FK komposit; kolom `quantity*` di `inventory_cost_balances`; kolom float/double untuk uang atau quantity.

### 9.9 Retensi

- Log aplikasi 30 hari (NFR-015). Data transaksi, jurnal, dan audit log mengikuti OD-12.
- Bukti transfer disimpan sepanjang retensi transaksi, di bucket privat dengan versioning; akses hanya lewat signed URL berumur ≤ 5 menit.
- Data pribadi customer yang dihapus atas permintaan dianonimkan; dokumen transaksi tetap ada (12.5).
