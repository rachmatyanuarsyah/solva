-- 0026_supplier_bills.sql — R1a slice S8b: tagihan kurir, titipan ongkir, pembayaran supplier.
--
-- Kontrak: docs/contracts/r1a/13-kontrak-purchasing.md §2.2, §2.3, §6, §7. FR-079, FR-080, FR-101,
-- DEC-R1A-65–68, DEC-R1A-73–76, DEF-R1A-110, DEF-R1A-113.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. supplier_bills, supplier_bill_lines, dan penjaganya (13 §2.2, §6.1).
--   3. supplier_payments dan amount_paid = Σ pembayaran POSTED (13 §6.2).
--   4. shipment_charges dan fulfillment_billing_waivers (13 §2.3).
--   5. shipping_pass_through_entries: entri pembalik dan saldo per order ≥ 0 (13 §2.3).
--   6. Index pencarian resi.
--   7. RLS FORCE + grant app_rw. Tanpa BYPASSRLS atau SECURITY DEFINER baru.
--
-- Forward-only, idempotent. Tanpa backfill.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0026: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. Tagihan supplier (13 §2.2)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS supplier_bills (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  bill_type text NOT NULL,
  supplier_id uuid NOT NULL,
  supplier_type text NOT NULL,
  bill_number text NOT NULL,
  bill_date date NOT NULL,
  due_date date NOT NULL,
  total numeric(19, 4) NOT NULL,
  amount_paid numeric(19, 4) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'DRAFT',
  journal_entry_id uuid,
  void_journal_id uuid,
  posted_by uuid REFERENCES users (id),
  posted_at timestamptz,
  voided_by uuid REFERENCES users (id),
  voided_at timestamptz,
  void_reason text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_bills_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT supplier_bills_supplier_fk
    FOREIGN KEY (tenant_id, company_id, supplier_id, supplier_type)
    REFERENCES suppliers (tenant_id, company_id, id, supplier_type),
  CONSTRAINT supplier_bills_journal_fk FOREIGN KEY (tenant_id, company_id, journal_entry_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  CONSTRAINT supplier_bills_void_journal_fk FOREIGN KEY (tenant_id, company_id, void_journal_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  -- Tipe barang dan ON_HOLD_PRICE_VARIANCE menyusul di R1b.
  CONSTRAINT supplier_bills_type_ck CHECK (
    bill_type IN ('COURIER', 'OPENING') AND (bill_type <> 'COURIER' OR supplier_type = 'COURIER')
  ),
  CONSTRAINT supplier_bills_number_ck CHECK (
    bill_number = btrim(bill_number) AND char_length(bill_number) BETWEEN 1 AND 60
  ),
  CONSTRAINT supplier_bills_due_ck CHECK (due_date >= bill_date),
  CONSTRAINT supplier_bills_status_ck CHECK (
    status IN ('DRAFT', 'POSTED', 'PARTIALLY_PAID', 'PAID', 'VOID')
  ),
  -- Status mengikuti jumlah terbayar (13 §2.2, [K]).
  CONSTRAINT supplier_bills_paid_ck CHECK (
    total > 0 AND amount_paid >= 0 AND amount_paid <= total
    AND CASE status
          WHEN 'PARTIALLY_PAID' THEN amount_paid > 0 AND amount_paid < total
          WHEN 'PAID' THEN amount_paid = total
          ELSE amount_paid = 0
        END
  ),
  CONSTRAINT supplier_bills_posted_ck CHECK (
    (posted_by IS NULL) = (posted_at IS NULL)
    AND (status <> 'DRAFT' OR posted_at IS NULL)
    AND (status IN ('DRAFT', 'VOID') OR posted_at IS NOT NULL)
    AND (journal_entry_id IS NULL OR posted_at IS NOT NULL)
    AND (bill_type <> 'COURIER' OR (journal_entry_id IS NULL) = (posted_at IS NULL))
  ),
  CONSTRAINT supplier_bills_void_ck CHECK (
    (status = 'VOID') = (voided_by IS NOT NULL) AND (status = 'VOID') = (voided_at IS NOT NULL)
    AND (status = 'VOID') = (void_reason IS NOT NULL)
    AND (void_reason IS NULL OR char_length(btrim(void_reason)) BETWEEN 3 AND 500)
    AND (void_journal_id IS NOT NULL) = (status = 'VOID' AND journal_entry_id IS NOT NULL)
    AND (void_journal_id IS NULL OR void_journal_id <> journal_entry_id)
  )
);
-- Nomor bill unik kecuali VOID (DEF-R1A-110, [K]).
CREATE UNIQUE INDEX IF NOT EXISTS supplier_bills_number_uq
  ON supplier_bills (tenant_id, company_id, supplier_id, lower(bill_number)) WHERE status <> 'VOID';
CREATE INDEX IF NOT EXISTS supplier_bills_list_idx
  ON supplier_bills (tenant_id, company_id, id DESC);
-- Laporan utang terbuka (13 §8).
CREATE INDEX IF NOT EXISTS supplier_bills_open_idx
  ON supplier_bills (tenant_id, company_id, due_date, id) WHERE status IN ('POSTED', 'PARTIALLY_PAID');

CREATE TABLE IF NOT EXISTS supplier_bill_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  supplier_bill_id uuid NOT NULL,
  line_no integer NOT NULL,
  shipment_id uuid NOT NULL,
  order_id uuid NOT NULL,
  charge_kind text NOT NULL,
  amount numeric(19, 4) NOT NULL,
  pass_through_amount numeric(19, 4),
  seller_amount numeric(19, 4),
  CONSTRAINT supplier_bill_lines_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  -- Target FK shipment_charges: shipment, order, dan jenis yang sama.
  CONSTRAINT supplier_bill_lines_charge_uq
    UNIQUE (tenant_id, company_id, id, shipment_id, order_id, charge_kind),
  CONSTRAINT supplier_bill_lines_no_uq UNIQUE (tenant_id, company_id, supplier_bill_id, line_no),
  CONSTRAINT supplier_bill_lines_shipment_uq
    UNIQUE (tenant_id, company_id, supplier_bill_id, shipment_id, charge_kind),
  CONSTRAINT supplier_bill_lines_bill_fk FOREIGN KEY (tenant_id, company_id, supplier_bill_id)
    REFERENCES supplier_bills (tenant_id, company_id, id),
  CONSTRAINT supplier_bill_lines_shipment_fk
    FOREIGN KEY (tenant_id, company_id, shipment_id, order_id)
    REFERENCES shipments (tenant_id, company_id, id, order_id),
  CONSTRAINT supplier_bill_lines_no_ck CHECK (line_no BETWEEN 1 AND 200),
  CONSTRAINT supplier_bill_lines_kind_ck CHECK (charge_kind IN ('MAIN', 'CORRECTION', 'RETURN')),
  CONSTRAINT supplier_bill_lines_amount_ck CHECK (amount > 0),
  CONSTRAINT supplier_bill_lines_split_ck CHECK (
    (pass_through_amount IS NULL) = (seller_amount IS NULL)
    AND (pass_through_amount IS NULL OR (
      pass_through_amount >= 0 AND seller_amount >= 0
      AND pass_through_amount + seller_amount = amount
      -- Biaya retur tidak pernah memakai titipan (13 §7.1).
      AND (charge_kind <> 'RETURN' OR pass_through_amount = 0)
    ))
  )
);
-- Shipment yang juga ada di draf lain (13 §6 saveDraft).
CREATE INDEX IF NOT EXISTS supplier_bill_lines_shipment_idx
  ON supplier_bill_lines (tenant_id, company_id, shipment_id);

-- Penjaga bill: transisi dan kolom per transisi (13 §6, [K]).
CREATE OR REPLACE FUNCTION supplier_bills_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['updated_at'];
  paid_states text[] := ARRAY['POSTED', 'PARTIALLY_PAID', 'PAID'];
  n integer;
  s numeric;
  unsplit boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'supplier_bills: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'supplier_bills_guard';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'supplier_bills: tagihan baru wajib DRAFT'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'supplier_bills_guard';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'DRAFT' AND NEW.status = 'DRAFT' THEN
    mutable := mutable || ARRAY['supplier_id', 'supplier_type', 'bill_number', 'bill_date',
                                'due_date', 'total'];
  ELSIF OLD.status = 'DRAFT' AND NEW.status = 'POSTED' THEN
    mutable := mutable || ARRAY['status', 'journal_entry_id', 'posted_by', 'posted_at'];
    IF NEW.bill_type = 'COURIER' THEN
      SELECT count(*), coalesce(sum(amount), 0), coalesce(bool_or(pass_through_amount IS NULL), false)
        INTO n, s, unsplit FROM supplier_bill_lines
       WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND supplier_bill_id = NEW.id;
      IF n = 0 OR s <> NEW.total OR unsplit THEN
        RAISE EXCEPTION 'supplier_bills: baris tidak lengkap atau tidak sama dengan total'
          USING ERRCODE = 'check_violation', CONSTRAINT = 'supplier_bills_guard';
      END IF;
    END IF;
  ELSIF OLD.status IN ('DRAFT', 'POSTED') AND NEW.status = 'VOID' THEN
    mutable := mutable || ARRAY['status', 'void_journal_id', 'voided_by', 'voided_at', 'void_reason'];
  ELSIF OLD.status = ANY (paid_states) AND NEW.status = ANY (paid_states) THEN
    mutable := mutable || ARRAY['status', 'amount_paid'];
  ELSE
    RAISE EXCEPTION 'supplier_bills: transisi % → % ditolak', OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'supplier_bills_guard';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'supplier_bills: kolom di luar transisi tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'supplier_bills_guard';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS supplier_bills_guard ON supplier_bills;
CREATE TRIGGER supplier_bills_guard
  BEFORE INSERT OR UPDATE OR DELETE ON supplier_bills
  FOR EACH ROW EXECUTE FUNCTION supplier_bills_guard();

-- Baris hanya ditulis saat DRAFT; pembagian diisi sekali.
CREATE OR REPLACE FUNCTION supplier_bill_lines_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r supplier_bill_lines;
  split text[] := ARRAY['pass_through_amount', 'seller_amount'];
  st text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    r := OLD;
  ELSE
    r := NEW;
  END IF;
  SELECT status INTO st FROM supplier_bills
   WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND id = r.supplier_bill_id
   FOR UPDATE;
  IF st IS DISTINCT FROM 'DRAFT'
     OR (TG_OP = 'INSERT' AND NEW.pass_through_amount IS NOT NULL) THEN
    RAISE EXCEPTION 'supplier_bill_lines: isi tagihan hanya berubah saat DRAFT'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'supplier_bill_lines_guard';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.pass_through_amount IS NOT NULL
       OR (to_jsonb(NEW) - split) IS DISTINCT FROM (to_jsonb(OLD) - split) THEN
      RAISE EXCEPTION 'supplier_bill_lines: hanya pembagian yang dapat diisi, sekali'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'supplier_bill_lines_guard';
    END IF;
  END IF;
  RETURN r;
END;
$$;
DROP TRIGGER IF EXISTS supplier_bill_lines_guard ON supplier_bill_lines;
CREATE TRIGGER supplier_bill_lines_guard
  BEFORE INSERT OR UPDATE OR DELETE ON supplier_bill_lines
  FOR EACH ROW EXECUTE FUNCTION supplier_bill_lines_guard();

-- ---------------------------------------------------------------------------
-- 3. Pembayaran supplier (13 §6.2)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS supplier_payments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  supplier_bill_id uuid NOT NULL,
  cash_bank_account_id uuid NOT NULL,
  -- Versi rekening supplier saat dicatat; NULL bila belum diisi.
  supplier_bank_account_id uuid,
  paid_on date NOT NULL,
  amount numeric(19, 4) NOT NULL,
  reference text NOT NULL,
  status text NOT NULL DEFAULT 'POSTED',
  journal_entry_id uuid NOT NULL,
  reversal_journal_id uuid,
  reversed_by uuid REFERENCES users (id),
  reversed_at timestamptz,
  reversal_reason text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_payments_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT supplier_payments_journal_uq UNIQUE (tenant_id, company_id, journal_entry_id),
  CONSTRAINT supplier_payments_bill_fk FOREIGN KEY (tenant_id, company_id, supplier_bill_id)
    REFERENCES supplier_bills (tenant_id, company_id, id),
  CONSTRAINT supplier_payments_cash_bank_fk
    FOREIGN KEY (tenant_id, company_id, cash_bank_account_id)
    REFERENCES cash_bank_accounts (tenant_id, company_id, id),
  CONSTRAINT supplier_payments_supplier_bank_fk
    FOREIGN KEY (tenant_id, company_id, supplier_bank_account_id)
    REFERENCES supplier_bank_accounts (tenant_id, company_id, id),
  CONSTRAINT supplier_payments_journal_fk FOREIGN KEY (tenant_id, company_id, journal_entry_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  CONSTRAINT supplier_payments_reversal_fk
    FOREIGN KEY (tenant_id, company_id, reversal_journal_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  CONSTRAINT supplier_payments_status_ck CHECK (status IN ('POSTED', 'REVERSED')),
  CONSTRAINT supplier_payments_amount_ck CHECK (amount > 0),
  CONSTRAINT supplier_payments_reference_ck CHECK (
    reference = btrim(reference) AND char_length(reference) BETWEEN 1 AND 100
  ),
  CONSTRAINT supplier_payments_reversed_ck CHECK (
    (status = 'REVERSED') = (reversal_journal_id IS NOT NULL)
    AND (reversal_journal_id IS NULL OR reversal_journal_id <> journal_entry_id)
    AND (status = 'REVERSED') = (reversed_by IS NOT NULL)
    AND (status = 'REVERSED') = (reversed_at IS NOT NULL)
    AND (status = 'REVERSED') = (reversal_reason IS NOT NULL)
    AND (reversal_reason IS NULL OR char_length(btrim(reversal_reason)) BETWEEN 3 AND 500)
  )
);
CREATE INDEX IF NOT EXISTS supplier_payments_bill_idx
  ON supplier_payments (tenant_id, company_id, supplier_bill_id);

CREATE OR REPLACE FUNCTION supplier_payments_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['updated_at', 'status', 'reversal_journal_id', 'reversed_by',
                          'reversed_at', 'reversal_reason'];
BEGIN
  IF TG_OP = 'INSERT' AND NEW.status = 'POSTED' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'POSTED' AND NEW.status = 'REVERSED'
     AND (to_jsonb(NEW) - mutable) IS NOT DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'supplier_payments: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'supplier_payments_guard';
END;
$$;
DROP TRIGGER IF EXISTS supplier_payments_guard ON supplier_payments;
CREATE TRIGGER supplier_payments_guard
  BEFORE INSERT OR UPDATE OR DELETE ON supplier_payments
  FOR EACH ROW EXECUTE FUNCTION supplier_payments_guard();

-- amount_paid = Σ pembayaran POSTED (13 §2.2, [K]).
CREATE OR REPLACE FUNCTION supplier_bill_paid_consistent() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bill uuid;
BEGIN
  IF TG_TABLE_NAME = 'supplier_bills' THEN
    bill := NEW.id;
  ELSE
    bill := NEW.supplier_bill_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM supplier_bills b
     WHERE b.tenant_id = NEW.tenant_id AND b.company_id = NEW.company_id AND b.id = bill
       AND b.amount_paid <> (
         SELECT coalesce(sum(p.amount), 0) FROM supplier_payments p
          WHERE p.tenant_id = b.tenant_id AND p.company_id = b.company_id
            AND p.supplier_bill_id = b.id AND p.status = 'POSTED')
  ) THEN
    RAISE EXCEPTION 'supplier_bills %: amount_paid tidak sama dengan pembayaran', bill
      USING ERRCODE = 'check_violation', CONSTRAINT = 'supplier_bill_paid_consistent';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS supplier_bills_paid_consistent ON supplier_bills;
CREATE CONSTRAINT TRIGGER supplier_bills_paid_consistent
  AFTER INSERT OR UPDATE OF amount_paid ON supplier_bills
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION supplier_bill_paid_consistent();
DROP TRIGGER IF EXISTS supplier_payments_paid_consistent ON supplier_payments;
CREATE CONSTRAINT TRIGGER supplier_payments_paid_consistent
  AFTER INSERT OR UPDATE OF status ON supplier_payments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION supplier_bill_paid_consistent();

-- ---------------------------------------------------------------------------
-- 4. Tagihan per shipment dan tanda "tidak akan ditagih" (13 §2.3, milik Fulfillment)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shipment_charges (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  shipment_id uuid NOT NULL,
  order_id uuid NOT NULL,
  bill_line_id uuid NOT NULL,
  bill_number text NOT NULL,
  charge_kind text NOT NULL,
  pass_through_amount numeric(19, 4) NOT NULL,
  voided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shipment_charges_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT shipment_charges_line_uq UNIQUE (tenant_id, company_id, bill_line_id),
  CONSTRAINT shipment_charges_line_fk
    FOREIGN KEY (tenant_id, company_id, bill_line_id, shipment_id, order_id, charge_kind)
    REFERENCES supplier_bill_lines (tenant_id, company_id, id, shipment_id, order_id, charge_kind),
  CONSTRAINT shipment_charges_shipment_fk FOREIGN KEY (tenant_id, company_id, shipment_id, order_id)
    REFERENCES shipments (tenant_id, company_id, id, order_id),
  CONSTRAINT shipment_charges_kind_ck CHECK (charge_kind IN ('MAIN', 'CORRECTION', 'RETURN')),
  CONSTRAINT shipment_charges_amount_ck CHECK (pass_through_amount >= 0),
  CONSTRAINT shipment_charges_number_ck CHECK (char_length(bill_number) BETWEEN 1 AND 60)
);
-- Satu tagihan utama aktif per shipment (13 §2.3, [K]).
CREATE UNIQUE INDEX IF NOT EXISTS shipment_charges_main_uq
  ON shipment_charges (tenant_id, company_id, shipment_id)
  WHERE charge_kind = 'MAIN' AND voided_at IS NULL;
-- Semua jenis baris aktif satu shipment (status tertagih, shipment.cancel).
CREATE INDEX IF NOT EXISTS shipment_charges_shipment_idx
  ON shipment_charges (tenant_id, company_id, shipment_id) WHERE voided_at IS NULL;

CREATE OR REPLACE FUNCTION shipment_charges_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.voided_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.voided_at IS NULL AND NEW.voided_at IS NOT NULL
     AND (to_jsonb(NEW) - 'voided_at') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'voided_at') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'shipment_charges: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'shipment_charges_guard';
END;
$$;
DROP TRIGGER IF EXISTS shipment_charges_guard ON shipment_charges;
CREATE TRIGGER shipment_charges_guard
  BEFORE INSERT OR UPDATE OR DELETE ON shipment_charges
  FOR EACH ROW EXECUTE FUNCTION shipment_charges_guard();

-- Baris hanya untuk bill yang diposting, isinya sama dengan baris bill, dan aktif tepat selama
-- bill-nya tidak VOID (13 §2.3). Tertunda: domain menulis tagihan sebelum status bill.
CREATE OR REPLACE FUNCTION shipment_charges_match_bill() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bad boolean;
BEGIN
  IF TG_TABLE_NAME = 'supplier_bills' THEN
    SELECT EXISTS (
      SELECT 1 FROM supplier_bill_lines l
        LEFT JOIN shipment_charges c ON c.tenant_id = l.tenant_id AND c.company_id = l.company_id
                                    AND c.bill_line_id = l.id
       WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id
         AND l.supplier_bill_id = NEW.id
         AND (c.id IS NULL OR (c.voided_at IS NOT NULL) <> (NEW.status = 'VOID'))
    ) INTO bad;
  ELSE
    SELECT NOT EXISTS (
      SELECT 1 FROM supplier_bill_lines l
        JOIN supplier_bills b ON b.tenant_id = l.tenant_id AND b.company_id = l.company_id
                             AND b.id = l.supplier_bill_id
       WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id
         AND l.id = NEW.bill_line_id AND b.status <> 'DRAFT' AND b.bill_number = NEW.bill_number
         AND l.pass_through_amount = NEW.pass_through_amount
    ) INTO bad;
  END IF;
  IF bad THEN
    RAISE EXCEPTION 'shipment_charges tidak sesuai tagihannya'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'shipment_charges_match_bill';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS shipment_charges_match_bill ON shipment_charges;
CREATE CONSTRAINT TRIGGER shipment_charges_match_bill
  AFTER INSERT ON shipment_charges
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION shipment_charges_match_bill();
-- `posted_at`: VOID dari DRAFT tidak punya tagihan per shipment.
DROP TRIGGER IF EXISTS supplier_bills_match_charges ON supplier_bills;
CREATE CONSTRAINT TRIGGER supplier_bills_match_charges
  AFTER UPDATE OF status ON supplier_bills
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.posted_at IS NOT NULL AND NEW.status IN ('POSTED', 'VOID'))
  EXECUTE FUNCTION shipment_charges_match_bill();

CREATE TABLE IF NOT EXISTS fulfillment_billing_waivers (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  fulfillment_id uuid NOT NULL,
  order_id uuid NOT NULL,
  reason text NOT NULL,
  waived_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fulfillment_billing_waivers_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT fulfillment_billing_waivers_fulfillment_uq
    UNIQUE (tenant_id, company_id, fulfillment_id),
  CONSTRAINT fulfillment_billing_waivers_fulfillment_fk
    FOREIGN KEY (tenant_id, company_id, fulfillment_id, order_id)
    REFERENCES fulfillments (tenant_id, company_id, id, order_id),
  CONSTRAINT fulfillment_billing_waivers_reason_ck CHECK (
    char_length(btrim(reason)) BETWEEN 3 AND 500
  )
);
CREATE INDEX IF NOT EXISTS fulfillment_billing_waivers_order_idx
  ON fulfillment_billing_waivers (tenant_id, company_id, order_id);
DROP TRIGGER IF EXISTS fulfillment_billing_waivers_append_only ON fulfillment_billing_waivers;
CREATE TRIGGER fulfillment_billing_waivers_append_only
  BEFORE UPDATE OR DELETE ON fulfillment_billing_waivers
  FOR EACH ROW EXECUTE FUNCTION fulfillment_append_only();

-- ---------------------------------------------------------------------------
-- 5. shipping_pass_through_entries (13 §2.3)
-- ---------------------------------------------------------------------------
ALTER TABLE shipping_pass_through_entries ADD COLUMN IF NOT EXISTS reversal_of_id uuid;
DO $$
BEGIN
  ALTER TABLE shipping_pass_through_entries
    DROP CONSTRAINT IF EXISTS shipping_pass_through_entries_reversal_fk,
    DROP CONSTRAINT IF EXISTS shipping_pass_through_entries_reversal_target_uq,
    DROP CONSTRAINT IF EXISTS shipping_pass_through_entries_reversal_uq,
    DROP CONSTRAINT IF EXISTS shipping_pass_through_entries_reversal_ck,
    DROP CONSTRAINT IF EXISTS shipping_pass_through_entries_type_ck,
    DROP CONSTRAINT IF EXISTS shipping_pass_through_entries_shape_ck;
  ALTER TABLE shipping_pass_through_entries
    ADD CONSTRAINT shipping_pass_through_entries_type_ck CHECK (entry_type IN (
      'COLLECTED', 'COURIER_BILLED', 'REFUNDED', 'SURPLUS_CLOSED',
      'COURIER_BILL_VOIDED', 'SURPLUS_REOPENED'
    )),
    -- COLLECTED dan REFUNDED dijaga 0023 dan 0024.
    ADD CONSTRAINT shipping_pass_through_entries_shape_ck CHECK (
      CASE
        WHEN entry_type IN ('COURIER_BILLED', 'COURIER_BILL_VOIDED')
          THEN source_type = 'SUPPLIER_BILL_LINE' AND shipment_id IS NOT NULL
        WHEN entry_type IN ('SURPLUS_CLOSED', 'SURPLUS_REOPENED')
          THEN source_type = 'PASS_THROUGH_CLOSURE' AND shipment_id IS NULL
        ELSE true
      END
    ),
    ADD CONSTRAINT shipping_pass_through_entries_reversal_ck CHECK (
      (reversal_of_id IS NOT NULL) = (entry_type IN ('COURIER_BILL_VOIDED', 'SURPLUS_REOPENED'))
      AND reversal_of_id IS DISTINCT FROM id
    ),
    ADD CONSTRAINT shipping_pass_through_entries_reversal_uq
      UNIQUE (tenant_id, company_id, reversal_of_id),
    -- Sumber ikut kunci: bersama source_uq dan reversal_ck, entri asal pasti pasangannya.
    ADD CONSTRAINT shipping_pass_through_entries_reversal_target_uq
      UNIQUE (tenant_id, company_id, id, order_id, amount, source_type, source_id);
  ALTER TABLE shipping_pass_through_entries
    ADD CONSTRAINT shipping_pass_through_entries_reversal_fk
      FOREIGN KEY (tenant_id, company_id, reversal_of_id, order_id, amount, source_type, source_id)
      REFERENCES shipping_pass_through_entries
        (tenant_id, company_id, id, order_id, amount, source_type, source_id);
END;
$$;

-- Saldo per order dibaca job dan laporan tanpa menyentuh tabel.
CREATE INDEX IF NOT EXISTS shipping_pass_through_entries_balance_idx
  ON shipping_pass_through_entries (tenant_id, company_id, order_id) INCLUDE (entry_type, amount);
DROP INDEX IF EXISTS shipping_pass_through_entries_order_idx;

-- Saldo titipan per order ≥ 0 (13 §2.3, [K]).
CREATE OR REPLACE FUNCTION shipping_pass_through_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  balance numeric;
BEGIN
  -- Dua transaksi untuk order yang sama bergiliran sampai commit; tanpa ini keduanya tidak
  -- melihat entri satu sama lain. Domain sudah mengunci order, jadi di sana tidak pernah menunggu.
  PERFORM pg_advisory_xact_lock(hashtextextended('pass_through:' || NEW.order_id, 0));
  SELECT sum(CASE WHEN entry_type IN ('COLLECTED', 'COURIER_BILL_VOIDED', 'SURPLUS_REOPENED')
                  THEN amount ELSE -amount END)
    INTO balance FROM shipping_pass_through_entries
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND order_id = NEW.order_id;
  IF balance < 0 THEN
    RAISE EXCEPTION 'titipan ongkir order % menjadi negatif', NEW.order_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'shipping_pass_through_balance';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS shipping_pass_through_balance ON shipping_pass_through_entries;
CREATE CONSTRAINT TRIGGER shipping_pass_through_balance
  AFTER INSERT ON shipping_pass_through_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.entry_type IN ('COURIER_BILLED', 'REFUNDED', 'SURPLUS_CLOSED'))
  EXECUTE FUNCTION shipping_pass_through_balance();

-- ---------------------------------------------------------------------------
-- 6. Pencarian resi lintas kurir (13 §6 matchShipments)
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS shipments_tracking_key_idx
  ON shipments (tenant_id, company_id, tracking_key) WHERE tracking_key IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 7. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY['supplier_bills', 'supplier_bill_lines', 'supplier_payments',
                       'shipment_charges', 'fulfillment_billing_waivers'];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM app_rw', t);
      EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO app_rw', t);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    GRANT UPDATE (supplier_id, supplier_type, bill_number, bill_date, due_date, total, amount_paid,
                  status, journal_entry_id, void_journal_id, posted_by, posted_at, voided_by,
                  voided_at, void_reason, updated_at) ON supplier_bills TO app_rw;
    GRANT UPDATE (pass_through_amount, seller_amount), DELETE ON supplier_bill_lines TO app_rw;
    GRANT UPDATE (status, reversal_journal_id, reversed_by, reversed_at, reversal_reason,
                  updated_at) ON supplier_payments TO app_rw;
    GRANT UPDATE (voided_at) ON shipment_charges TO app_rw;
  END IF;
END;
$$;

COMMIT;
