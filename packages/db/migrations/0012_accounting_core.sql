-- 0012_accounting_core.sql — R1a slice S6a: akuntansi inti
--
-- Kontrak: docs/contracts/r1a/06-erd-akuntansi.md, 07-kontrak-trpc-akuntansi.md.
-- FR-110, FR-111, FR-113. ADR-002/011/017/019/026. DEF-R1A-25..38.
--
-- Isi:
--   * companies.first_period_start + trigger kunci tahun buku diperketat (§1.4, DEF-R1A-36)
--   * accounts, cash_bank_accounts, account_mappings (berversi), account_mapping_change_requests
--   * accounting_periods, journal_number_counters
--   * posting_policy_versions (platform, versi 1), company_policy_approvals
--   * journal_entries, journal_lines
--   * fungsi template COA (dibangkitkan dari Lampiran B), provisioning per company,
--     pembentukan periode, backfill company yang sudah ada
--
-- Database menjaga: jurnal POSTED seimbang saat commit, baris hanya ke akun detail ACTIVE,
-- jurnal MANUAL tidak menyentuh control account, jurnal POSTED/SYSTEM append-only,
-- tipe/kontra akun sesuai purpose, control account eksklusif, satu akun per kas/bank,
-- purpose wajib R1a selalu terpetakan, kunci tahun buku diisi sekali, periode sesuai bulan
-- tahun buku, baris jurnal POSTED hanya dari transaksi pemostingnya (posted_txid), maker-checker
-- jurnal MANUAL dan keputusan usulan mapping. TIDAK ditegakkan DB: perubahan mapping oleh user
-- wajib lewat usulan (service, kontrak 07 §2.1); DB tidak membedakan aktor sistem dari user.
--
-- Nama constraint/trigger dikunci: dipetakan ke kode error (kontrak 07 §4).
-- Forward-only, idempotent. Migrator wajib superuser atau BYPASSRLS (backfill §9).

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0012: migrator % wajib superuser atau BYPASSRLS (backfill akuntansi di bawah FORCE RLS)',
      current_user;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 1. companies: periode pertama + kunci tahun buku (06 §1.4)
-- ---------------------------------------------------------------------------
ALTER TABLE companies ADD COLUMN IF NOT EXISTS first_period_start date;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'companies_first_period_start_ck') THEN
    ALTER TABLE companies ADD CONSTRAINT companies_first_period_start_ck
      CHECK (first_period_start IS NULL OR extract(day FROM first_period_start) = 1);
  END IF;
END;
$$;

-- Backfill first_period_start SEBELUM trigger diganti (DEF-R1A-36: bulan created_at di zona
-- waktu company), agar company yang tahun bukunya sudah terkunci tidak menggagalkan 0012.
UPDATE companies
   SET first_period_start = date_trunc('month', (created_at AT TIME ZONE timezone))::date
 WHERE first_period_start IS NULL;

-- Pengganti fungsi 0001: kunci diisi sekali; bulan tahun buku dan periode pertama beku
-- setelah terkunci. Pengisian first_period_start dari NULL (data pra-0012) tetap boleh.
CREATE OR REPLACE FUNCTION companies_fiscal_year_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.fiscal_year_locked_at IS NOT NULL THEN
    IF NEW.fiscal_year_locked_at IS DISTINCT FROM OLD.fiscal_year_locked_at
       OR NEW.fiscal_year_start_month IS DISTINCT FROM OLD.fiscal_year_start_month
       OR (OLD.first_period_start IS NOT NULL
           AND NEW.first_period_start IS DISTINCT FROM OLD.first_period_start) THEN
      RAISE EXCEPTION 'tahun buku company % terkunci sejak %', OLD.id, OLD.fiscal_year_locked_at
        USING ERRCODE = 'check_violation', CONSTRAINT = 'companies_fiscal_year_lock';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- Sebelum tahun buku terkunci (belum ada jurnal POSTED), perubahan bulan tahun buku atau
-- periode pertama membangun ulang periode company agar fiscal_year/period_no tetap benar
-- (3.1.15.7, 06 §1.4). Setelah terkunci perubahan itu ditolak companies_fiscal_year_lock.
CREATE OR REPLACE FUNCTION companies_fiscal_year_rebuild() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Policy companies (R0) tingkat tenant: dari konteks company lain, periode company ini tidak
  -- terlihat (RLS) dan rebuild akan terlewat diam-diam. Tolak.
  IF (NEW.fiscal_year_start_month IS DISTINCT FROM OLD.fiscal_year_start_month
      OR NEW.first_period_start IS DISTINCT FROM OLD.first_period_start)
     AND coalesce(nullif(current_setting('app.company_id', true), ''), NEW.id::text) <> NEW.id::text THEN
    RAISE EXCEPTION 'tahun buku company % hanya dapat diubah dari konteks company itu', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'companies_fiscal_year_context';
  END IF;
  IF NEW.fiscal_year_locked_at IS NULL AND NEW.first_period_start IS NOT NULL
     AND (NEW.fiscal_year_start_month IS DISTINCT FROM OLD.fiscal_year_start_month
          OR NEW.first_period_start IS DISTINCT FROM OLD.first_period_start)
     AND EXISTS (SELECT 1 FROM accounting_periods p WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.id)
  THEN
    DELETE FROM accounting_periods WHERE tenant_id = NEW.tenant_id AND company_id = NEW.id;
    PERFORM accounting_ensure_periods(
      NEW.tenant_id, NEW.id, NEW.first_period_start,
      accounting_fiscal_year_end(greatest(NEW.first_period_start, (now() AT TIME ZONE NEW.timezone)::date),
                                 NEW.fiscal_year_start_month),
      '00000000-0000-7000-8000-000000000000');
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS companies_fiscal_year_rebuild ON companies;
CREATE TRIGGER companies_fiscal_year_rebuild AFTER UPDATE ON companies
  FOR EACH ROW EXECUTE FUNCTION companies_fiscal_year_rebuild();

-- ---------------------------------------------------------------------------
-- 2. Purpose (06 §3): tipe akun, control, kontra, wajib R1a
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION accounting_purposes()
RETURNS TABLE (purpose text, account_type text, is_control boolean, is_contra boolean, required_r1a boolean)
LANGUAGE sql IMMUTABLE AS $$
  SELECT * FROM (VALUES
    ('BANK',                          'ASSET',     false, false, true),
    ('INVENTORY',                     'ASSET',     true,  false, true),
    ('INVENTORY_IN_TRANSIT',          'ASSET',     true,  false, false),
    ('VAT_INPUT',                     'ASSET',     false, false, false),
    ('ACCOUNTS_PAYABLE',              'LIABILITY', true,  false, true),
    ('GRNI',                          'LIABILITY', true,  false, true),
    ('CUSTOMER_DEPOSIT',              'LIABILITY', true,  false, true),
    ('UNIQUE_CODE_CLEARING',          'LIABILITY', true,  false, true),
    ('SHIPPING_PASS_THROUGH',         'LIABILITY', true,  false, true),
    ('REFUND_PAYABLE',                'LIABILITY', true,  false, true),
    ('VAT_OUTPUT',                    'LIABILITY', false, false, false),
    ('OPENING_BALANCE_EQUITY',        'EQUITY',    false, false, true),
    ('SALES_REVENUE',                 'REVENUE',   false, false, true),
    ('SALES_RETURNS',                 'REVENUE',   false, true,  false),
    ('COGS',                          'COGS',      false, false, true),
    ('SHIPPING_EXPENSE_SELLER',       'EXPENSE',   false, false, true),
    ('INVENTORY_ADJUSTMENT',          'EXPENSE',   false, false, true),
    ('PAYMENT_DIFFERENCE',            'EXPENSE',   false, false, true),
    ('INVENTORY_TRANSFER_LOSS',       'EXPENSE',   false, false, false),
    ('PURCHASE_PRICE_VARIANCE',       'EXPENSE',   false, false, false),
    ('PAYMENT_UNIQUE_CODE_INCOME',    'OTHER',     false, false, true),
    ('SHIPPING_PASS_THROUGH_SURPLUS', 'OTHER',     false, false, true),
    ('ROUNDING_DIFFERENCE',           'OTHER',     false, false, true)
  ) AS t(purpose, account_type, is_control, is_contra, required_r1a)
$$;

-- ---------------------------------------------------------------------------
-- 3. Tabel master
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS accounts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  account_type text NOT NULL,
  normal_balance text,
  is_contra boolean NOT NULL DEFAULT false,
  is_header boolean NOT NULL DEFAULT false,
  parent_id uuid,
  status text NOT NULL DEFAULT 'ACTIVE',
  template_code text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT accounts_company_fk FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CONSTRAINT accounts_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT accounts_code_uq UNIQUE (tenant_id, company_id, code),
  CONSTRAINT accounts_parent_fk FOREIGN KEY (tenant_id, company_id, parent_id)
    REFERENCES accounts (tenant_id, company_id, id),
  CONSTRAINT accounts_code_ck CHECK (code ~ '^[1-68]-[0-9]{4}$'),
  CONSTRAINT accounts_name_ck CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT accounts_status_ck CHECK (status IN ('ACTIVE', 'INACTIVE')),
  CONSTRAINT accounts_type_ck CHECK (account_type = CASE left(code, 1)
    WHEN '1' THEN 'ASSET' WHEN '2' THEN 'LIABILITY' WHEN '3' THEN 'EQUITY' WHEN '4' THEN 'REVENUE'
    WHEN '5' THEN 'COGS' WHEN '6' THEN 'EXPENSE' WHEN '8' THEN 'OTHER' END),
  -- CASE (bukan OR) agar NULL tidak meloloskan CHECK.
  CONSTRAINT accounts_normal_balance_ck CHECK (CASE
    WHEN normal_balance IS NULL THEN is_header
    WHEN normal_balance = 'BOTH' THEN left(code, 1) = '8'
    WHEN normal_balance NOT IN ('DEBIT', 'CREDIT') THEN false
    WHEN left(code, 1) = '8' THEN true
    ELSE normal_balance = CASE
      WHEN (left(code, 1) IN ('1', '5', '6')) <> is_contra THEN 'DEBIT' ELSE 'CREDIT' END
  END),
  CONSTRAINT accounts_contra_ck CHECK (NOT is_contra OR (left(code, 1) <> '8' AND NOT is_header)),
  CONSTRAINT accounts_parent_ck CHECK ((parent_id IS NULL) = is_header)
);

CREATE TABLE IF NOT EXISTS cash_bank_accounts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  code text NOT NULL,
  kind text NOT NULL,
  name text NOT NULL,
  bank_name text,
  account_number text,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cash_bank_accounts_company_fk FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CONSTRAINT cash_bank_accounts_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT cash_bank_accounts_code_uq UNIQUE (tenant_id, company_id, code),
  CONSTRAINT cash_bank_accounts_code_ck CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'),
  CONSTRAINT cash_bank_accounts_kind_ck CHECK (kind IN ('CASH', 'BANK')),
  CONSTRAINT cash_bank_accounts_name_ck CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT cash_bank_accounts_status_ck CHECK (status IN ('ACTIVE', 'INACTIVE')),
  CONSTRAINT cash_bank_accounts_bank_fields_ck CHECK (kind = 'BANK' OR (bank_name IS NULL AND account_number IS NULL))
);

CREATE TABLE IF NOT EXISTS account_mappings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  purpose text NOT NULL,
  warehouse_id uuid,
  cash_bank_account_id uuid,
  account_id uuid NOT NULL,
  version integer NOT NULL,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_mappings_company_fk FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CONSTRAINT account_mappings_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT account_mappings_account_fk FOREIGN KEY (tenant_id, company_id, account_id)
    REFERENCES accounts (tenant_id, company_id, id),
  CONSTRAINT account_mappings_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT account_mappings_cash_bank_fk FOREIGN KEY (tenant_id, company_id, cash_bank_account_id)
    REFERENCES cash_bank_accounts (tenant_id, company_id, id),
  CONSTRAINT account_mappings_purpose_ck CHECK (purpose IN (
    'BANK', 'INVENTORY', 'INVENTORY_IN_TRANSIT', 'VAT_INPUT', 'ACCOUNTS_PAYABLE', 'GRNI',
    'CUSTOMER_DEPOSIT', 'UNIQUE_CODE_CLEARING', 'SHIPPING_PASS_THROUGH', 'REFUND_PAYABLE',
    'VAT_OUTPUT', 'OPENING_BALANCE_EQUITY', 'SALES_REVENUE', 'SALES_RETURNS', 'COGS',
    'SHIPPING_EXPENSE_SELLER', 'INVENTORY_ADJUSTMENT', 'PAYMENT_DIFFERENCE',
    'INVENTORY_TRANSFER_LOSS', 'PURCHASE_PRICE_VARIANCE', 'PAYMENT_UNIQUE_CODE_INCOME',
    'SHIPPING_PASS_THROUGH_SURPLUS', 'ROUNDING_DIFFERENCE'
  )),
  CONSTRAINT account_mappings_dimension_ck CHECK (
    (warehouse_id IS NULL OR purpose = 'INVENTORY')
    AND ((cash_bank_account_id IS NOT NULL) = (purpose = 'BANK'))
  ),
  CONSTRAINT account_mappings_version_ck CHECK (version >= 1),
  CONSTRAINT account_mappings_validity_ck CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE UNIQUE INDEX IF NOT EXISTS account_mappings_active_uq ON account_mappings (
  tenant_id, company_id, purpose,
  coalesce(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(cash_bank_account_id, '00000000-0000-0000-0000-000000000000'::uuid)
) WHERE valid_to IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS account_mappings_version_uq ON account_mappings (
  tenant_id, company_id, purpose,
  coalesce(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(cash_bank_account_id, '00000000-0000-0000-0000-000000000000'::uuid),
  version
);
CREATE UNIQUE INDEX IF NOT EXISTS account_mappings_bank_account_uq
  ON account_mappings (tenant_id, company_id, account_id)
  WHERE purpose = 'BANK' AND valid_to IS NULL;
CREATE INDEX IF NOT EXISTS account_mappings_account_idx
  ON account_mappings (tenant_id, company_id, account_id) WHERE valid_to IS NULL;

CREATE TABLE IF NOT EXISTS account_mapping_change_requests (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  purpose text NOT NULL,
  warehouse_id uuid,
  cash_bank_account_id uuid,
  account_id uuid NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  requested_by uuid NOT NULL,
  decided_by uuid,
  decided_at timestamptz,
  decision_reason text,
  approval_flag text,
  applied_mapping_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_mapping_change_requests_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id),
  CONSTRAINT account_mapping_change_requests_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT account_mapping_change_requests_account_fk FOREIGN KEY (tenant_id, company_id, account_id)
    REFERENCES accounts (tenant_id, company_id, id),
  CONSTRAINT account_mapping_change_requests_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT account_mapping_change_requests_cash_bank_fk FOREIGN KEY (tenant_id, company_id, cash_bank_account_id)
    REFERENCES cash_bank_accounts (tenant_id, company_id, id),
  CONSTRAINT account_mapping_change_requests_applied_fk FOREIGN KEY (tenant_id, company_id, applied_mapping_id)
    REFERENCES account_mappings (tenant_id, company_id, id),
  CONSTRAINT account_mapping_change_requests_purpose_ck CHECK (purpose IN (
    'BANK', 'INVENTORY', 'INVENTORY_IN_TRANSIT', 'VAT_INPUT', 'ACCOUNTS_PAYABLE', 'GRNI',
    'CUSTOMER_DEPOSIT', 'UNIQUE_CODE_CLEARING', 'SHIPPING_PASS_THROUGH', 'REFUND_PAYABLE',
    'VAT_OUTPUT', 'OPENING_BALANCE_EQUITY', 'SALES_REVENUE', 'SALES_RETURNS', 'COGS',
    'SHIPPING_EXPENSE_SELLER', 'INVENTORY_ADJUSTMENT', 'PAYMENT_DIFFERENCE',
    'INVENTORY_TRANSFER_LOSS', 'PURCHASE_PRICE_VARIANCE', 'PAYMENT_UNIQUE_CODE_INCOME',
    'SHIPPING_PASS_THROUGH_SURPLUS', 'ROUNDING_DIFFERENCE'
  )),
  CONSTRAINT account_mapping_change_requests_dimension_ck CHECK (
    (warehouse_id IS NULL OR purpose = 'INVENTORY')
    AND ((cash_bank_account_id IS NOT NULL) = (purpose = 'BANK'))
  ),
  CONSTRAINT account_mapping_change_requests_reason_ck CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  CONSTRAINT account_mapping_change_requests_status_ck
    CHECK (status IN ('PENDING', 'APPLIED', 'REJECTED', 'CANCELLED')),
  CONSTRAINT account_mapping_change_requests_decision_ck CHECK (
    (status = 'PENDING') = (decided_by IS NULL AND decided_at IS NULL)
  ),
  CONSTRAINT account_mapping_change_requests_applied_ck CHECK (
    (status = 'APPLIED') = (applied_mapping_id IS NOT NULL)
  ),
  -- Maker-checker (matriks R0 05 §5): penyetuju ≠ pengusul kecuali SELF_APPROVED.
  CONSTRAINT account_mapping_change_requests_maker_checker_ck CHECK (
    status <> 'APPLIED' OR decided_by <> requested_by OR coalesce(approval_flag, '') = 'SELF_APPROVED'
  ),
  CONSTRAINT account_mapping_change_requests_flag_ck CHECK (
    approval_flag IS NULL OR (approval_flag = 'SELF_APPROVED' AND status = 'APPLIED' AND decided_by = requested_by)
  ),
  CONSTRAINT account_mapping_change_requests_cancel_ck CHECK (status <> 'CANCELLED' OR decided_by = requested_by)
);
CREATE UNIQUE INDEX IF NOT EXISTS account_mapping_change_requests_pending_uq ON account_mapping_change_requests (
  tenant_id, company_id, purpose,
  coalesce(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(cash_bank_account_id, '00000000-0000-0000-0000-000000000000'::uuid)
) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS accounting_periods (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  fiscal_year integer NOT NULL,
  period_no smallint NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  status text NOT NULL DEFAULT 'OPEN',
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT accounting_periods_company_fk FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CONSTRAINT accounting_periods_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT accounting_periods_start_uq UNIQUE (tenant_id, company_id, start_date),
  CONSTRAINT accounting_periods_no_uq UNIQUE (tenant_id, company_id, fiscal_year, period_no),
  CONSTRAINT accounting_periods_no_ck CHECK (period_no BETWEEN 1 AND 12),
  -- Periode = bulan kalender penuh; dengan start_date unik, tumpang tindih mustahil.
  CONSTRAINT accounting_periods_month_ck CHECK (
    extract(day FROM start_date) = 1
    AND end_date = (start_date + interval '1 month' - interval '1 day')::date
  ),
  CONSTRAINT accounting_periods_status_ck CHECK (status IN ('OPEN', 'CLOSING', 'CLOSED')),
  -- R1a: hanya OPEN (3.1.15.7); constraint ini dihapus migration R1b.
  CONSTRAINT accounting_periods_r1a_open_ck CHECK (status NOT IN ('CLOSING', 'CLOSED'))
);

CREATE TABLE IF NOT EXISTS journal_number_counters (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  fiscal_year integer NOT NULL,
  last_no bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT journal_number_counters_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id),
  CONSTRAINT journal_number_counters_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT journal_number_counters_year_uq UNIQUE (tenant_id, company_id, fiscal_year),
  CONSTRAINT journal_number_counters_last_ck CHECK (last_no BETWEEN 0 AND 999999)
);

-- ---------------------------------------------------------------------------
-- 4. Kebijakan posting (06 §1.5–1.6, ADR-026)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS posting_policy_versions (
  id uuid PRIMARY KEY,
  version_no integer NOT NULL,
  effective_from timestamptz NOT NULL,
  content_ref text NOT NULL,
  review_status text NOT NULL DEFAULT 'NOT_REVIEWED',
  accountant_name text,
  accountant_reviewed_at timestamptz,
  accountant_report_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT posting_policy_versions_no_uq UNIQUE (version_no),
  CONSTRAINT posting_policy_versions_no_ck CHECK (version_no >= 1),
  CONSTRAINT posting_policy_versions_status_ck CHECK (review_status IN ('NOT_REVIEWED', 'ACCOUNTANT_REVIEWED')),
  CONSTRAINT posting_policy_versions_review_ck CHECK (
    review_status = 'NOT_REVIEWED'
    OR (accountant_name IS NOT NULL AND accountant_reviewed_at IS NOT NULL AND accountant_report_ref IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS company_policy_approvals (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  policy_version_id uuid NOT NULL,
  approval_kind text NOT NULL,
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  signer_title text NOT NULL,
  build_ref text NOT NULL,
  checklist_ref text NOT NULL,
  ai_review_ref text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_policy_approvals_kind_uq UNIQUE (tenant_id, company_id, policy_version_id, approval_kind),
  CONSTRAINT company_policy_approvals_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id),
  CONSTRAINT company_policy_approvals_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT company_policy_approvals_version_fk FOREIGN KEY (policy_version_id)
    REFERENCES posting_policy_versions (id),
  CONSTRAINT company_policy_approvals_kind_ck CHECK (approval_kind IN ('INTERNAL', 'PRE_SIGNOFF_TEST')),
  CONSTRAINT company_policy_approvals_text_ck CHECK (
    btrim(signer_title) <> '' AND btrim(build_ref) <> '' AND btrim(checklist_ref) <> ''
  )
);

INSERT INTO posting_policy_versions (id, version_no, effective_from, content_ref)
VALUES (
  '00000000-0000-7000-8000-0000000001a1', 1, '2026-01-01 00:00:00+07',
  'docs/requirements/15-akuntansi.md#31154@27316905eb545a29627da8e676e63aa0571196e8'
)
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 5. Jurnal (06 §1.7–1.8)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS journal_entries (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  journal_number text,
  entry_type text NOT NULL,
  status text NOT NULL,
  effective_period_id uuid,
  document_date date NOT NULL,
  posted_at timestamptz,
  description text NOT NULL,
  source_type text,
  source_id uuid,
  source_version integer,
  posting_purpose text,
  -- Transaksi puncak yang memposting jurnal (diisi trigger, bukan klien): hanya transaksi ini
  -- yang boleh menambah baris (journal_lines_insert_guard).
  posted_txid xid8,
  policy_version_id uuid,
  idempotency_key text,
  request_hash text,
  reversal_of_entry_id uuid,
  submitted_by uuid,
  approved_by uuid,
  approval_flag text,
  correlation_id uuid NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT journal_entries_company_fk FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CONSTRAINT journal_entries_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT journal_entries_number_uq UNIQUE (tenant_id, company_id, journal_number),
  CONSTRAINT journal_entries_period_fk FOREIGN KEY (tenant_id, company_id, effective_period_id)
    REFERENCES accounting_periods (tenant_id, company_id, id),
  CONSTRAINT journal_entries_reversal_fk FOREIGN KEY (tenant_id, company_id, reversal_of_entry_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  CONSTRAINT journal_entries_policy_fk FOREIGN KEY (policy_version_id) REFERENCES posting_policy_versions (id),
  CONSTRAINT journal_entries_number_ck CHECK (journal_number IS NULL OR journal_number ~ '^JU-[0-9]{4}-[0-9]{6}$'),
  CONSTRAINT journal_entries_type_ck CHECK (entry_type IN ('SYSTEM', 'MANUAL')),
  CONSTRAINT journal_entries_status_ck CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'POSTED', 'REJECTED')),
  CONSTRAINT journal_entries_description_ck CHECK (char_length(btrim(description)) BETWEEN 1 AND 500),
  CONSTRAINT journal_entries_posted_ck CHECK (
    (status = 'POSTED') = (journal_number IS NOT NULL AND effective_period_id IS NOT NULL AND posted_at IS NOT NULL)
  ),
  CONSTRAINT journal_entries_system_ck CHECK (
    entry_type <> 'SYSTEM' OR (
      status = 'POSTED' AND source_type IS NOT NULL AND source_id IS NOT NULL
      AND coalesce(source_version, 0) >= 1
      AND posting_purpose IS NOT NULL AND policy_version_id IS NOT NULL
      AND coalesce(request_hash, '') ~ '^[0-9a-f]{64}$'
      AND idempotency_key IS NULL AND submitted_by IS NULL AND approved_by IS NULL AND approval_flag IS NULL
    )
  ),
  CONSTRAINT journal_entries_manual_ck CHECK (
    entry_type <> 'MANUAL' OR (
      source_type IS NULL AND source_id IS NULL AND source_version IS NULL AND posting_purpose IS NULL
    )
  ),
  CONSTRAINT journal_entries_flag_ck CHECK (approval_flag IS NULL OR approval_flag = 'SELF_APPROVED'),
  -- Maker-checker jurnal MANUAL (matriks R0 05 §5): POSTED wajib diajukan dan disetujui;
  -- penyetuju ≠ pengaju kecuali SELF_APPROVED (3.1.2.4).
  CONSTRAINT journal_entries_manual_approval_ck CHECK (
    entry_type <> 'MANUAL' OR status NOT IN ('POSTED', 'PENDING_APPROVAL') OR (
      submitted_by IS NOT NULL AND (status = 'PENDING_APPROVAL' OR (
        approved_by IS NOT NULL
        AND (approved_by <> submitted_by OR coalesce(approval_flag, '') = 'SELF_APPROVED')
      ))
    )
  ),
  CONSTRAINT journal_entries_reversal_self_ck CHECK (reversal_of_entry_id IS DISTINCT FROM id)
);
-- Kunci posting sumber (3.1.15.6), berlaku juga untuk reversal (06 §1.7).
CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_source_uq
  ON journal_entries (tenant_id, company_id, source_type, source_id, posting_purpose)
  WHERE entry_type = 'SYSTEM';
CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_reversal_uq
  ON journal_entries (tenant_id, company_id, reversal_of_entry_id)
  WHERE reversal_of_entry_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_idempotency_uq
  ON journal_entries (tenant_id, company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS journal_entries_posted_idx
  ON journal_entries (tenant_id, company_id, posted_at, journal_number) WHERE status = 'POSTED';

CREATE TABLE IF NOT EXISTS journal_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  journal_entry_id uuid NOT NULL,
  line_no integer NOT NULL,
  account_id uuid NOT NULL,
  debit numeric(19, 4) NOT NULL DEFAULT 0,
  credit numeric(19, 4) NOT NULL DEFAULT 0,
  description text,
  warehouse_id uuid,
  cash_bank_account_id uuid,
  posting_purpose_line text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT journal_lines_company_fk FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CONSTRAINT journal_lines_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT journal_lines_line_uq UNIQUE (tenant_id, company_id, journal_entry_id, line_no),
  CONSTRAINT journal_lines_entry_fk FOREIGN KEY (tenant_id, company_id, journal_entry_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  CONSTRAINT journal_lines_account_fk FOREIGN KEY (tenant_id, company_id, account_id)
    REFERENCES accounts (tenant_id, company_id, id),
  CONSTRAINT journal_lines_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT journal_lines_cash_bank_fk FOREIGN KEY (tenant_id, company_id, cash_bank_account_id)
    REFERENCES cash_bank_accounts (tenant_id, company_id, id),
  CONSTRAINT journal_lines_line_no_ck CHECK (line_no >= 1),
  CONSTRAINT journal_lines_amount_ck CHECK (debit >= 0 AND credit >= 0 AND ((debit > 0) <> (credit > 0)))
);
CREATE INDEX IF NOT EXISTS journal_lines_account_idx ON journal_lines (tenant_id, company_id, account_id);
CREATE INDEX IF NOT EXISTS journal_lines_cash_bank_idx
  ON journal_lines (tenant_id, company_id, cash_bank_account_id) WHERE cash_bank_account_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 6. Trigger penegak (06 §2)
-- ---------------------------------------------------------------------------

-- 6a. accounts: struktur beku; hanya name/status/updated_at bergerak.
CREATE OR REPLACE FUNCTION accounts_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  p record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.parent_id IS NOT NULL THEN
      SELECT is_header, status, code INTO p FROM accounts
       WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.parent_id
       FOR SHARE;
      IF NOT p.is_header OR left(p.code, 1) <> left(NEW.code, 1) OR p.status <> 'ACTIVE' THEN
        RAISE EXCEPTION 'akun %: parent harus header ACTIVE berkelompok sama', NEW.code
          USING ERRCODE = 'check_violation', CONSTRAINT = 'accounts_parent_header';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.code IS DISTINCT FROM OLD.code OR NEW.account_type IS DISTINCT FROM OLD.account_type
     OR NEW.normal_balance IS DISTINCT FROM OLD.normal_balance OR NEW.is_contra IS DISTINCT FROM OLD.is_contra
     OR NEW.is_header IS DISTINCT FROM OLD.is_header OR NEW.parent_id IS DISTINCT FROM OLD.parent_id
     OR NEW.template_code IS DISTINCT FROM OLD.template_code OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'akun %: hanya nama dan status yang dapat diubah', OLD.code
      USING ERRCODE = 'check_violation', CONSTRAINT = 'accounts_immutable';
  END IF;

  IF NEW.status = 'INACTIVE' AND OLD.status = 'ACTIVE' THEN
    IF EXISTS (
      SELECT 1 FROM account_mappings m
       WHERE m.tenant_id = OLD.tenant_id AND m.company_id = OLD.company_id
         AND m.account_id = OLD.id AND m.valid_to IS NULL
    ) THEN
      RAISE EXCEPTION 'akun % masih dipetakan', OLD.code
        USING ERRCODE = 'check_violation', CONSTRAINT = 'accounts_mapped_active';
    END IF;
    IF OLD.is_header AND EXISTS (
      SELECT 1 FROM accounts c
       WHERE c.tenant_id = OLD.tenant_id AND c.company_id = OLD.company_id
         AND c.parent_id = OLD.id AND c.status = 'ACTIVE'
    ) THEN
      RAISE EXCEPTION 'header % masih punya akun detail aktif', OLD.code
        USING ERRCODE = 'check_violation', CONSTRAINT = 'accounts_header_has_active_children';
    END IF;
  END IF;
  IF NEW.status = 'ACTIVE' AND OLD.status = 'INACTIVE' AND OLD.parent_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM accounts p2
       WHERE p2.tenant_id = OLD.tenant_id AND p2.company_id = OLD.company_id
         AND p2.id = OLD.parent_id AND p2.status = 'ACTIVE'
       FOR SHARE
    ) THEN
      RAISE EXCEPTION 'akun %: header tidak aktif', OLD.code
        USING ERRCODE = 'check_violation', CONSTRAINT = 'accounts_parent_header';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS accounts_guard ON accounts;
CREATE TRIGGER accounts_guard BEFORE INSERT OR UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION accounts_guard();

-- Kas/bank: identitas dan kode (kunci idempotensi provisioning) beku.
CREATE OR REPLACE FUNCTION cash_bank_accounts_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id OR NEW.code IS DISTINCT FROM OLD.code
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'kas/bank %: kode dan jenis tidak dapat diubah', OLD.code
      USING ERRCODE = 'check_violation', CONSTRAINT = 'cash_bank_accounts_immutable';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS cash_bank_accounts_guard ON cash_bank_accounts;
CREATE TRIGGER cash_bank_accounts_guard BEFORE UPDATE ON cash_bank_accounts
  FOR EACH ROW EXECUTE FUNCTION cash_bank_accounts_guard();

-- 6b. account_mappings: tipe/kontra sesuai purpose, akun detail ACTIVE, control eksklusif.
CREATE OR REPLACE FUNCTION account_mappings_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a record;
  pp record;
BEGIN
  -- Kunci akun agar dua mapping paralel ke akun yang sama terserialisasi.
  SELECT account_type, is_contra, is_header, status, code INTO a FROM accounts
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.account_id
   FOR UPDATE;
  SELECT * INTO pp FROM accounting_purposes() x WHERE x.purpose = NEW.purpose;

  IF a.is_header OR a.status <> 'ACTIVE'
     OR a.account_type <> pp.account_type OR a.is_contra <> pp.is_contra THEN
    RAISE EXCEPTION 'purpose % butuh akun detail ACTIVE bertipe % (kontra: %); akun % tidak sesuai',
      NEW.purpose, pp.account_type, pp.is_contra, a.code
      USING ERRCODE = 'check_violation', CONSTRAINT = 'account_mapping_type_match';
  END IF;

  IF EXISTS (
    SELECT 1 FROM account_mappings m JOIN accounting_purposes() o ON o.purpose = m.purpose
     WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id
       AND m.account_id = NEW.account_id AND m.valid_to IS NULL AND m.id <> NEW.id
       AND (
         o.is_control <> pp.is_control
         OR (pp.is_control AND m.purpose <> NEW.purpose)
       )
  ) THEN
    RAISE EXCEPTION 'akun % tidak dapat dipakai purpose % (control eksklusif)', a.code, NEW.purpose
      USING ERRCODE = 'check_violation', CONSTRAINT = 'account_mapping_control_exclusive';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS account_mappings_insert_guard ON account_mappings;
CREATE TRIGGER account_mappings_insert_guard BEFORE INSERT ON account_mappings
  FOR EACH ROW EXECUTE FUNCTION account_mappings_insert_guard();

-- Append-only kecuali penutupan valid_to (NULL → nilai) sekali.
CREATE OR REPLACE FUNCTION account_mappings_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE'
     OR OLD.valid_to IS NOT NULL OR NEW.valid_to IS NULL
     OR (to_jsonb(NEW) - 'valid_to') IS DISTINCT FROM (to_jsonb(OLD) - 'valid_to') THEN
    RAISE EXCEPTION 'account_mappings append-only: hanya penutupan valid_to yang diizinkan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'account_mapping_append_only';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS account_mappings_append_only ON account_mappings;
CREATE TRIGGER account_mappings_append_only BEFORE UPDATE OR DELETE ON account_mappings
  FOR EACH ROW EXECUTE FUNCTION account_mappings_append_only();

-- Purpose wajib R1a (selain BANK dan override gudang) tidak boleh tanpa mapping aktif saat commit.
CREATE OR REPLACE FUNCTION account_mapping_required() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.warehouse_id IS NULL AND NEW.purpose <> 'BANK'
     AND EXISTS (SELECT 1 FROM accounting_purposes() x WHERE x.purpose = NEW.purpose AND x.required_r1a)
     AND NOT EXISTS (
       SELECT 1 FROM account_mappings m
        WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id
          AND m.purpose = NEW.purpose AND m.warehouse_id IS NULL AND m.valid_to IS NULL
     ) THEN
    RAISE EXCEPTION 'purpose wajib % tanpa mapping aktif', NEW.purpose
      USING ERRCODE = 'check_violation', CONSTRAINT = 'account_mapping_required';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS account_mapping_required ON account_mappings;
CREATE CONSTRAINT TRIGGER account_mapping_required
  AFTER UPDATE ON account_mappings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION account_mapping_required();

-- 6c. Usulan mapping: kunci usulan beku; hanya status keputusan yang bergerak.
CREATE OR REPLACE FUNCTION account_mapping_change_requests_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status <> 'PENDING'
     OR NEW.purpose IS DISTINCT FROM OLD.purpose OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
     OR NEW.cash_bank_account_id IS DISTINCT FROM OLD.cash_bank_account_id
     OR NEW.account_id IS DISTINCT FROM OLD.account_id OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'usulan mapping hanya dapat diputuskan sekali'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'account_mapping_change_request_immutable';
  END IF;
  IF NEW.status = 'APPLIED' AND NOT EXISTS (
    SELECT 1 FROM account_mappings m
     WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id AND m.id = NEW.applied_mapping_id
       AND m.valid_to IS NULL AND m.created_at >= NEW.created_at
       AND m.purpose = NEW.purpose AND m.account_id = NEW.account_id
       AND m.warehouse_id IS NOT DISTINCT FROM NEW.warehouse_id
       AND m.cash_bank_account_id IS NOT DISTINCT FROM NEW.cash_bank_account_id
  ) THEN
    RAISE EXCEPTION 'mapping yang diterapkan tidak sesuai usulan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'account_mapping_change_request_applied_match';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS account_mapping_change_requests_guard ON account_mapping_change_requests;
CREATE TRIGGER account_mapping_change_requests_guard BEFORE UPDATE OR DELETE ON account_mapping_change_requests
  FOR EACH ROW EXECUTE FUNCTION account_mapping_change_requests_guard();

-- 6d. Periode: kunci periode beku; hapus hanya bila belum ada jurnal (FK menjaga).
CREATE OR REPLACE FUNCTION accounting_periods_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  co record;
  m integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- fiscal_year/period_no wajib sesuai bulan tahun buku company; tidak sebelum periode pertama.
    SELECT fiscal_year_start_month, first_period_start INTO co FROM companies
     WHERE tenant_id = NEW.tenant_id AND id = NEW.company_id
     FOR SHARE;
    m := extract(month FROM NEW.start_date)::int;
    IF co.first_period_start IS NULL OR NEW.start_date < co.first_period_start
       OR NEW.period_no <> ((m - co.fiscal_year_start_month + 12) % 12) + 1
       OR NEW.fiscal_year <> extract(year FROM NEW.start_date)::int
                             - (CASE WHEN m >= co.fiscal_year_start_month THEN 0 ELSE 1 END) THEN
      RAISE EXCEPTION 'periode % tidak sesuai tahun buku company', NEW.start_date
        USING ERRCODE = 'check_violation', CONSTRAINT = 'accounting_periods_consistent';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.fiscal_year IS DISTINCT FROM OLD.fiscal_year OR NEW.period_no IS DISTINCT FROM OLD.period_no
     OR NEW.start_date IS DISTINCT FROM OLD.start_date OR NEW.end_date IS DISTINCT FROM OLD.end_date THEN
    RAISE EXCEPTION 'kunci periode tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'accounting_periods_immutable';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS accounting_periods_guard ON accounting_periods;
CREATE TRIGGER accounting_periods_guard BEFORE INSERT OR UPDATE ON accounting_periods
  FOR EACH ROW EXECUTE FUNCTION accounting_periods_guard();

-- 6e. Append-only murni.
CREATE OR REPLACE FUNCTION accounting_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% bersifat append-only: % ditolak', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_append_only';
END;
$$;
DROP TRIGGER IF EXISTS company_policy_approvals_append_only ON company_policy_approvals;
CREATE TRIGGER company_policy_approvals_append_only BEFORE UPDATE OR DELETE ON company_policy_approvals
  FOR EACH ROW EXECUTE FUNCTION accounting_append_only();

-- 6f. journal_entries: POSTED/REJECTED/SYSTEM beku; tidak pernah dihapus.
CREATE OR REPLACE FUNCTION journal_entries_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status IN ('POSTED', 'REJECTED') OR OLD.entry_type = 'SYSTEM'
     OR NEW.entry_type IS DISTINCT FROM OLD.entry_type OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'journal_entries %: % ditolak (append-only)', OLD.id, TG_OP
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_append_only';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS journal_entries_guard ON journal_entries;
CREATE TRIGGER journal_entries_guard BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION journal_entries_guard();

-- Periode POSTED wajib OPEN; posting pertama mengunci tahun buku company (06 §1.4).
CREATE OR REPLACE FUNCTION journal_entries_posting() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st text;
  bad text;
BEGIN
  -- Nilai klien diabaikan: hanya trigger yang menentukan transaksi pemosting.
  NEW.posted_txid := NULL;
  IF NEW.status = 'POSTED' AND (TG_OP = 'INSERT' OR OLD.status <> 'POSTED') THEN
    NEW.posted_txid := pg_current_xact_id();
    IF NEW.entry_type = 'MANUAL' AND TG_OP = 'UPDATE' THEN
      -- Ditegakkan ulang saat posting (06 §7): akun masih detail ACTIVE dan bukan control.
      SELECT a.code INTO bad FROM journal_lines l JOIN accounts a
        ON a.tenant_id = l.tenant_id AND a.company_id = l.company_id AND a.id = l.account_id
       WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id AND l.journal_entry_id = NEW.id
         AND (a.is_header OR a.status <> 'ACTIVE')
       LIMIT 1;
      IF bad IS NOT NULL THEN
        RAISE EXCEPTION 'akun % bukan akun detail ACTIVE', bad
          USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_line_account_postable';
      END IF;
      SELECT a.code INTO bad FROM journal_lines l
        JOIN accounts a ON a.tenant_id = l.tenant_id AND a.company_id = l.company_id AND a.id = l.account_id
        JOIN account_mappings m ON m.tenant_id = l.tenant_id AND m.company_id = l.company_id
                               AND m.account_id = l.account_id AND m.valid_to IS NULL
        JOIN accounting_purposes() p ON p.purpose = m.purpose AND p.is_control
       WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id AND l.journal_entry_id = NEW.id
       LIMIT 1;
      IF bad IS NOT NULL THEN
        RAISE EXCEPTION 'akun % adalah control account', bad
          USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_line_control_locked';
      END IF;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.posted_txid := OLD.posted_txid;
  END IF;
  IF NEW.status = 'POSTED' AND (TG_OP = 'INSERT' OR OLD.status <> 'POSTED') THEN
    SELECT status INTO st FROM accounting_periods
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.effective_period_id
     FOR SHARE;
    IF st IS DISTINCT FROM 'OPEN' THEN
      RAISE EXCEPTION 'periode % tidak OPEN', NEW.effective_period_id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_period_open';
    END IF;
    UPDATE companies SET fiscal_year_locked_at = now()
     WHERE tenant_id = NEW.tenant_id AND id = NEW.company_id AND fiscal_year_locked_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS journal_entries_posting ON journal_entries;
CREATE TRIGGER journal_entries_posting BEFORE INSERT OR UPDATE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION journal_entries_posting();

-- Seimbang saat commit (journal_entry_balanced).
CREATE OR REPLACE FUNCTION journal_entry_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  e_id uuid;
  e_status text;
  n integer;
  d numeric;
  c numeric;
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN
    e_id := NEW.id;
  ELSE
    e_id := NEW.journal_entry_id;
  END IF;
  SELECT status INTO e_status FROM journal_entries
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = e_id;
  IF e_status = 'POSTED' THEN
    SELECT count(*), coalesce(sum(debit), 0), coalesce(sum(credit), 0) INTO n, d, c
      FROM journal_lines
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND journal_entry_id = e_id;
    IF n < 2 OR d <> c OR d = 0 THEN
      RAISE EXCEPTION 'jurnal % tidak seimbang (% baris, debit %, kredit %)', e_id, n, d, c
        USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_entry_balanced';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS journal_entry_balanced ON journal_entries;
CREATE CONSTRAINT TRIGGER journal_entry_balanced
  AFTER INSERT OR UPDATE ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_balanced();
-- Per baris juga: tanpa ini, `SET CONSTRAINTS ALL IMMEDIATE` menjalankan pemeriksaan header lebih
-- awal dan baris sesudahnya tidak diperiksa lagi (review #113 B-A). Biaya O(N²) per jurnal diterima.
DROP TRIGGER IF EXISTS journal_line_balanced ON journal_lines;
CREATE CONSTRAINT TRIGGER journal_line_balanced
  AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_balanced();

-- Baris: akun detail ACTIVE; MANUAL tidak ke control account; jurnal POSTED hanya menerima
-- baris di transaksi yang sama dengan header-nya.
CREATE OR REPLACE FUNCTION journal_lines_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a record;
  e record;
BEGIN
  SELECT entry_type, status, posted_txid INTO e FROM journal_entries
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.journal_entry_id
   FOR SHARE;
  -- MANUAL: baris hanya ke DRAFT. POSTED: hanya oleh transaksi pemostingnya (posted_txid).
  IF (e.entry_type = 'MANUAL' AND e.status <> 'DRAFT')
     OR (e.status = 'POSTED' AND e.posted_txid IS DISTINCT FROM pg_current_xact_id()) THEN
    RAISE EXCEPTION 'jurnal % sudah % ; baris tidak dapat ditambah', NEW.journal_entry_id, e.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_append_only';
  END IF;

  SELECT is_header, status, code INTO a FROM accounts
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.account_id
   FOR SHARE;
  IF a.is_header OR a.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'akun % bukan akun detail ACTIVE', a.code
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_line_account_postable';
  END IF;

  IF e.entry_type = 'MANUAL' AND EXISTS (
    SELECT 1 FROM account_mappings m JOIN accounting_purposes() p ON p.purpose = m.purpose
     WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id
       AND m.account_id = NEW.account_id AND m.valid_to IS NULL AND p.is_control
  ) THEN
    RAISE EXCEPTION 'akun % adalah control account', a.code
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_line_control_locked';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS journal_lines_insert_guard ON journal_lines;
CREATE TRIGGER journal_lines_insert_guard BEFORE INSERT ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION journal_lines_insert_guard();

-- UPDATE/DELETE baris hanya untuk jurnal MANUAL berstatus DRAFT [S6b].
CREATE OR REPLACE FUNCTION journal_lines_change_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM journal_entries e
     WHERE e.tenant_id = OLD.tenant_id AND e.company_id = OLD.company_id AND e.id = OLD.journal_entry_id
       AND e.entry_type = 'MANUAL' AND e.status = 'DRAFT'
  ) OR (TG_OP = 'UPDATE' AND (
    NEW.journal_entry_id IS DISTINCT FROM OLD.journal_entry_id
    OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
  )) THEN
    RAISE EXCEPTION 'journal_lines append-only: % ditolak', TG_OP
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_append_only';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS journal_lines_change_guard ON journal_lines;
CREATE TRIGGER journal_lines_change_guard BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION journal_lines_change_guard();

-- ---------------------------------------------------------------------------
-- 7. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY[
    'accounts', 'cash_bank_accounts', 'account_mappings', 'account_mapping_change_requests',
    'accounting_periods', 'journal_number_counters', 'company_policy_approvals',
    'journal_entries', 'journal_lines'
  ];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM app_rw', t);
      IF t = 'company_policy_approvals' THEN
        EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO app_rw', t);
      ELSIF t IN ('accounting_periods', 'journal_lines') THEN
        -- Periode dihapus saat first_period_start dimajukan (FK menolak bila ada jurnal);
        -- baris jurnal dihapus hanya untuk draft MANUAL (trigger).
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO app_rw', t);
      ELSE
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO app_rw', t);
      END IF;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    REVOKE ALL ON TABLE public.posting_policy_versions FROM app_rw;
    GRANT SELECT ON TABLE public.posting_policy_versions TO app_rw;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Template COA (Lampiran B) dan provisioning per company (06 §6)
-- ---------------------------------------------------------------------------
-- BEGIN GENERATED coa-template
-- Dihasilkan `node scripts/gen-coa-template.mjs` dari docs/accounting/coa-template.md (B.2).
-- Jangan disunting dengan tangan.
CREATE OR REPLACE FUNCTION accounting_coa_template()
RETURNS TABLE (code text, name text, account_type text, normal_balance text, is_contra boolean,
               is_header boolean, parent_code text, purpose text, purpose_release text)
LANGUAGE sql IMMUTABLE AS $coa$
  SELECT * FROM (VALUES
    ('1-0000', 'Aset', 'ASSET', 'DEBIT', false, true, NULL, NULL, NULL),
    ('1-1100', 'Kas', 'ASSET', 'DEBIT', false, false, '1-0000', 'BANK', 'R1a'),
    ('1-1201', 'Bank — (isi nama bank dan nomor rekening)', 'ASSET', 'DEBIT', false, false, '1-0000', 'BANK', 'R1a'),
    ('1-1300', 'Piutang Usaha', 'ASSET', 'DEBIT', false, false, '1-0000', 'ACCOUNTS_RECEIVABLE', 'R4'),
    ('1-1400', 'Persediaan Barang Dagang', 'ASSET', 'DEBIT', false, false, '1-0000', 'INVENTORY', 'R1a'),
    ('1-1410', 'Persediaan dalam Perjalanan', 'ASSET', 'DEBIT', false, false, '1-0000', 'INVENTORY_IN_TRANSIT', 'R1b'),
    ('1-1500', 'PPN Masukan', 'ASSET', 'DEBIT', false, false, '1-0000', 'VAT_INPUT', 'R1b'),
    ('1-1600', 'Uang Muka Pembelian', 'ASSET', 'DEBIT', false, false, '1-0000', NULL, NULL),
    ('1-1700', 'Kliring Payment Gateway', 'ASSET', 'DEBIT', false, false, '1-0000', 'PAYMENT_CLEARING', 'R3'),
    ('1-1800', 'Biaya Dibayar di Muka', 'ASSET', 'DEBIT', false, false, '1-0000', NULL, NULL),
    ('1-2100', 'Peralatan', 'ASSET', 'DEBIT', false, false, '1-0000', NULL, NULL),
    ('1-2190', 'Akumulasi Penyusutan Peralatan', 'ASSET', 'CREDIT', true, false, '1-0000', NULL, NULL),
    ('2-0000', 'Liabilitas', 'LIABILITY', 'CREDIT', false, true, NULL, NULL, NULL),
    ('2-1100', 'Utang Usaha', 'LIABILITY', 'CREDIT', false, false, '2-0000', 'ACCOUNTS_PAYABLE', 'R1a'),
    ('2-1200', 'Barang Diterima Belum Ditagih', 'LIABILITY', 'CREDIT', false, false, '2-0000', 'GRNI', 'R1a'),
    ('2-1300', 'Uang Muka Pelanggan', 'LIABILITY', 'CREDIT', false, false, '2-0000', 'CUSTOMER_DEPOSIT', 'R1a'),
    ('2-1310', 'Penampung Kode Unik', 'LIABILITY', 'CREDIT', false, false, '2-0000', 'UNIQUE_CODE_CLEARING', 'R1a'),
    ('2-1320', 'Titipan Ongkos Kirim', 'LIABILITY', 'CREDIT', false, false, '2-0000', 'SHIPPING_PASS_THROUGH', 'R1a'),
    ('2-1330', 'Utang Refund Pelanggan', 'LIABILITY', 'CREDIT', false, false, '2-0000', 'REFUND_PAYABLE', 'R1a'),
    ('2-1400', 'PPN Keluaran', 'LIABILITY', 'CREDIT', false, false, '2-0000', 'VAT_OUTPUT', 'R1b'),
    ('2-1410', 'Utang Pajak Lainnya', 'LIABILITY', 'CREDIT', false, false, '2-0000', NULL, NULL),
    ('2-1500', 'Akrual Biaya Landed Cost', 'LIABILITY', 'CREDIT', false, false, '2-0000', 'LANDED_COST_ACCRUAL', 'R2'),
    ('2-1600', 'Kliring Marketplace', 'LIABILITY', 'CREDIT', false, false, '2-0000', 'MARKETPLACE_CLEARING', 'R3'),
    ('2-1900', 'Utang Lain-lain', 'LIABILITY', 'CREDIT', false, false, '2-0000', NULL, NULL),
    ('3-0000', 'Ekuitas', 'EQUITY', 'CREDIT', false, true, NULL, NULL, NULL),
    ('3-1000', 'Modal Disetor', 'EQUITY', 'CREDIT', false, false, '3-0000', NULL, NULL),
    ('3-2000', 'Ekuitas Saldo Awal', 'EQUITY', 'CREDIT', false, false, '3-0000', 'OPENING_BALANCE_EQUITY', 'R1a'),
    ('3-3000', 'Laba Ditahan', 'EQUITY', 'CREDIT', false, false, '3-0000', NULL, NULL),
    ('3-4000', 'Prive / Dividen', 'EQUITY', 'DEBIT', true, false, '3-0000', NULL, NULL),
    ('4-0000', 'Pendapatan', 'REVENUE', 'CREDIT', false, true, NULL, NULL, NULL),
    ('4-1000', 'Penjualan', 'REVENUE', 'CREDIT', false, false, '4-0000', 'SALES_REVENUE', 'R1a'),
    ('4-1100', 'Retur Penjualan', 'REVENUE', 'DEBIT', true, false, '4-0000', 'SALES_RETURNS', 'R1b'),
    ('5-0000', 'Harga Pokok Penjualan', 'COGS', 'DEBIT', false, true, NULL, NULL, NULL),
    ('5-1000', 'Harga Pokok Penjualan', 'COGS', 'DEBIT', false, false, '5-0000', 'COGS', 'R1a'),
    ('5-1100', 'Penyesuaian HPP Landed Cost', 'COGS', 'DEBIT', false, false, '5-0000', 'COGS_LANDED_COST_ADJUSTMENT', 'R2'),
    ('6-0000', 'Beban', 'EXPENSE', 'DEBIT', false, true, NULL, NULL, NULL),
    ('6-1100', 'Beban Pengiriman Ditanggung Penjual', 'EXPENSE', 'DEBIT', false, false, '6-0000', 'SHIPPING_EXPENSE_SELLER', 'R1a'),
    ('6-1200', 'Beban Komisi dan Biaya Marketplace', 'EXPENSE', 'DEBIT', false, false, '6-0000', 'MARKETPLACE_FEES', 'R3'),
    ('6-1300', 'Beban Iklan dan Promosi', 'EXPENSE', 'DEBIT', false, false, '6-0000', NULL, NULL),
    ('6-2100', 'Beban Selisih Persediaan', 'EXPENSE', 'DEBIT', false, false, '6-0000', 'INVENTORY_ADJUSTMENT', 'R1a'),
    ('6-2200', 'Beban Kehilangan Persediaan dalam Perjalanan', 'EXPENSE', 'DEBIT', false, false, '6-0000', 'INVENTORY_TRANSFER_LOSS', 'R1b'),
    ('6-2300', 'Beban Selisih Harga Pembelian', 'EXPENSE', 'DEBIT', false, false, '6-0000', 'PURCHASE_PRICE_VARIANCE', 'R1b'),
    ('6-3100', 'Beban Gaji', 'EXPENSE', 'DEBIT', false, false, '6-0000', NULL, NULL),
    ('6-3200', 'Beban Sewa', 'EXPENSE', 'DEBIT', false, false, '6-0000', NULL, NULL),
    ('6-3300', 'Beban Listrik, Air, dan Internet', 'EXPENSE', 'DEBIT', false, false, '6-0000', NULL, NULL),
    ('6-3400', 'Beban Administrasi Bank', 'EXPENSE', 'DEBIT', false, false, '6-0000', NULL, NULL),
    ('6-3500', 'Beban Selisih Pembayaran', 'EXPENSE', 'DEBIT', false, false, '6-0000', 'PAYMENT_DIFFERENCE', 'R1a'),
    ('6-3600', 'Beban Penyusutan', 'EXPENSE', 'DEBIT', false, false, '6-0000', NULL, NULL),
    ('6-3900', 'Beban Lain-lain', 'EXPENSE', 'DEBIT', false, false, '6-0000', NULL, NULL),
    ('8-0000', 'Pendapatan dan Beban Lain', 'OTHER', NULL, false, true, NULL, NULL, NULL),
    ('8-1100', 'Pendapatan Kode Unik', 'OTHER', 'CREDIT', false, false, '8-0000', 'PAYMENT_UNIQUE_CODE_INCOME', 'R1a'),
    ('8-1200', 'Surplus Titipan Ongkos Kirim', 'OTHER', 'CREDIT', false, false, '8-0000', 'SHIPPING_PASS_THROUGH_SURPLUS', 'R1a'),
    ('8-1300', 'Pendapatan Bunga Bank', 'OTHER', 'CREDIT', false, false, '8-0000', NULL, NULL),
    ('8-1900', 'Selisih Pembulatan', 'OTHER', 'BOTH', false, false, '8-0000', 'ROUNDING_DIFFERENCE', 'R1a')
  ) AS t(code, name, account_type, normal_balance, is_contra, is_header, parent_code, purpose, purpose_release)
$coa$;
-- END GENERATED coa-template

-- Akhir tahun buku yang memuat tanggal p_d untuk bulan awal tahun buku p_start_month.
CREATE OR REPLACE FUNCTION accounting_fiscal_year_end(p_d date, p_start_month smallint)
RETURNS date LANGUAGE sql IMMUTABLE AS $$
  SELECT (make_date(
    extract(year FROM p_d)::int - CASE WHEN extract(month FROM p_d) >= p_start_month THEN 0 ELSE 1 END,
    p_start_month, 1) + interval '12 months' - interval '1 day')::date
$$;

-- Bentuk periode bulanan yang belum ada untuk rentang [p_from, p_to] (06 §1.4).
-- SECURITY INVOKER: dipanggil migrator (backfill) dan app_rw di bawah RLS.
CREATE OR REPLACE FUNCTION accounting_ensure_periods(
  p_tenant uuid, p_company uuid, p_from date, p_to date, p_actor uuid
) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  s smallint;
  m date;
  fy integer;
  n integer := 0;
BEGIN
  SELECT fiscal_year_start_month INTO s FROM companies WHERE tenant_id = p_tenant AND id = p_company;
  IF s IS NULL THEN
    RAISE EXCEPTION 'company % tidak ditemukan', p_company;
  END IF;
  m := date_trunc('month', p_from)::date;
  WHILE m <= p_to LOOP
    fy := CASE WHEN extract(month FROM m) >= s THEN extract(year FROM m) ELSE extract(year FROM m) - 1 END;
    INSERT INTO accounting_periods (id, tenant_id, company_id, fiscal_year, period_no, start_date, end_date, created_by)
    VALUES (gen_random_uuid(), p_tenant, p_company, fy,
            ((extract(month FROM m)::int - s + 12) % 12) + 1,
            m, (m + interval '1 month' - interval '1 day')::date, p_actor)
    ON CONFLICT (tenant_id, company_id, start_date) DO NOTHING;
    IF FOUND THEN
      n := n + 1;
    END IF;
    m := (m + interval '1 month')::date;
  END LOOP;
  RETURN n;
END;
$$;

-- Provisioning akuntansi satu company, idempotent (06 §6): first_period_start, akun
-- Lampiran B, kas/bank KAS + BANK-1, mapping wajib R1a, periode s.d. akhir tahun buku.
-- SECURITY INVOKER: dipakai backfill 0012 dan langkah provisioning ensureCompanyAccounting.
CREATE OR REPLACE FUNCTION accounting_provision_company(
  p_tenant uuid, p_company uuid, p_actor uuid, p_first_period_start date DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  co record;
  t record;
  fps date;
  fy_end date;
  cb_id uuid;
  acc_id uuid;
BEGIN
  SELECT * INTO co FROM companies WHERE tenant_id = p_tenant AND id = p_company FOR UPDATE;
  IF co.id IS NULL THEN
    RAISE EXCEPTION 'company % tidak ditemukan', p_company;
  END IF;

  fps := coalesce(co.first_period_start,
                  date_trunc('month', coalesce(p_first_period_start, (now() AT TIME ZONE co.timezone)::date))::date);
  IF co.first_period_start IS NULL THEN
    UPDATE companies SET first_period_start = fps WHERE tenant_id = p_tenant AND id = p_company;
  END IF;

  -- Header dulu (parent), lalu detail.
  FOR t IN SELECT * FROM accounting_coa_template() ORDER BY is_header DESC, code LOOP
    INSERT INTO accounts (id, tenant_id, company_id, code, name, account_type, normal_balance,
                          is_contra, is_header, parent_id, template_code, created_by)
    SELECT gen_random_uuid(), p_tenant, p_company, t.code, t.name, t.account_type, t.normal_balance,
           t.is_contra, t.is_header,
           (SELECT id FROM accounts h WHERE h.tenant_id = p_tenant AND h.company_id = p_company
                                       AND h.code = t.parent_code),
           t.code, p_actor
    WHERE NOT EXISTS (
      SELECT 1 FROM accounts x WHERE x.tenant_id = p_tenant AND x.company_id = p_company AND x.code = t.code
    );
  END LOOP;

  -- Kas/bank template: KAS → 1-1100, BANK-1 → 1-1201 (06 §1.2).
  FOR t IN SELECT * FROM (VALUES ('KAS', 'CASH', 'Kas', '1-1100'), ('BANK-1', 'BANK', 'Bank 1', '1-1201'))
             AS v(code, kind, name, acc_code) LOOP
    SELECT id INTO cb_id FROM cash_bank_accounts
     WHERE tenant_id = p_tenant AND company_id = p_company AND code = t.code;
    IF cb_id IS NULL THEN
      cb_id := gen_random_uuid();
      INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, created_by)
      VALUES (cb_id, p_tenant, p_company, t.code, t.kind, t.name, p_actor);
      SELECT id INTO acc_id FROM accounts
       WHERE tenant_id = p_tenant AND company_id = p_company AND code = t.acc_code;
      INSERT INTO account_mappings (id, tenant_id, company_id, purpose, cash_bank_account_id, account_id,
                                    version, created_by)
      VALUES (gen_random_uuid(), p_tenant, p_company, 'BANK', cb_id, acc_id, 1, p_actor);
    END IF;
  END LOOP;

  -- Mapping wajib R1a dari kolom purpose Lampiran B (selain BANK).
  FOR t IN
    SELECT tpl.purpose, tpl.code FROM accounting_coa_template() tpl
      JOIN accounting_purposes() p ON p.purpose = tpl.purpose
     WHERE p.required_r1a AND tpl.purpose <> 'BANK'
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM account_mappings m
       WHERE m.tenant_id = p_tenant AND m.company_id = p_company
         AND m.purpose = t.purpose AND m.warehouse_id IS NULL
    ) THEN
      INSERT INTO account_mappings (id, tenant_id, company_id, purpose, account_id, version, created_by)
      SELECT gen_random_uuid(), p_tenant, p_company, t.purpose, a.id, 1, p_actor
        FROM accounts a WHERE a.tenant_id = p_tenant AND a.company_id = p_company AND a.code = t.code;
    END IF;
  END LOOP;

  -- Periode dari first_period_start s.d. akhir tahun buku berjalan (tahun buku yang memuat
  -- tanggal terbaru di antara first_period_start dan hari ini).
  fy_end := accounting_fiscal_year_end(
    greatest(fps, (now() AT TIME ZONE co.timezone)::date), co.fiscal_year_start_month);
  PERFORM accounting_ensure_periods(p_tenant, p_company, fps, fy_end, p_actor);
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Backfill company yang sudah ada (06 §6, DEF-R1A-36: bulan created_at)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  sys_actor constant uuid := '00000000-0000-7000-8000-000000000000';
  c record;
  n_company integer;
  n_ready integer;
BEGIN
  FOR c IN SELECT tenant_id, id, created_at, timezone FROM companies LOOP
    PERFORM accounting_provision_company(
      c.tenant_id, c.id, sys_actor, (c.created_at AT TIME ZONE c.timezone)::date
    );
  END LOOP;

  SELECT count(*) INTO n_company FROM companies;
  SELECT count(DISTINCT (m.tenant_id, m.company_id)) INTO n_ready
    FROM account_mappings m WHERE m.purpose = 'ROUNDING_DIFFERENCE' AND m.valid_to IS NULL;
  IF n_company <> n_ready THEN
    RAISE EXCEPTION '0012: backfill tidak lengkap (% company, % terpetakan)', n_company, n_ready;
  END IF;
END;
$$;

COMMIT;
