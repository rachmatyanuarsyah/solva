-- 0022_sku_track_inventory_lock.sql — R1a S7a: kunci track_inventory selama SKU di order terbuka.
--
-- Kontrak: docs/contracts/r1a/01-erd-katalog-pricing.md INV-C1, 04-erd-inventory.md §3.
-- 3.1.4, FR-036, DEC-R1A-45, DEF-R1A-91.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. Indeks order_lines (tenant_id, company_id, sku_id) untuk pemeriksaan di butir 3.
--   3. Trigger skus: track_inventory tidak dapat diubah selama SKU ada di order PLACED,
--      CONFIRMED, IN_FULFILLMENT, atau PARTIALLY_FULFILLED. Order DRAFT dan EXPIRED tidak
--      menghalangi: draft ditulis ulang saat order.place, dan late payment memeriksa ulang flag.
--      Checkout dan order.place mengunci SKU FOR SHARE sampai commit, sehingga perubahan yang
--      menunggu melihat order yang baru ditempatkan.
--
-- Forward-only, idempotent. Tidak mengubah RLS, FK, atau grant.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0022: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS order_lines_sku_idx ON order_lines (tenant_id, company_id, sku_id);

CREATE OR REPLACE FUNCTION sku_track_inventory_open_order() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.track_inventory IS DISTINCT FROM OLD.track_inventory AND EXISTS (
    SELECT 1 FROM order_lines l
      JOIN orders o ON o.tenant_id = l.tenant_id AND o.company_id = l.company_id
                   AND o.id = l.order_id
     WHERE l.tenant_id = OLD.tenant_id AND l.company_id = OLD.company_id AND l.sku_id = OLD.id
       AND o.status IN ('PLACED', 'CONFIRMED', 'IN_FULFILLMENT', 'PARTIALLY_FULFILLED')
  ) THEN
    RAISE EXCEPTION 'skus: track_inventory tidak dapat diubah selama SKU ada di order terbuka'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'sku_track_inventory_open_order';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS skus_track_inventory_open_order ON skus;
CREATE TRIGGER skus_track_inventory_open_order
  BEFORE UPDATE OF track_inventory ON skus
  FOR EACH ROW EXECUTE FUNCTION sku_track_inventory_open_order();

COMMIT;
