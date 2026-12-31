-- 0036_analytics_event_id_order.sql — nomor pesanan tidak dikirim ke platform (DEC-R1A-158).
--
-- Kontrak: docs/contracts/r1a/17-kontrak-analytics.md §4.2, §5.1. FR-137.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS): baris semua tenant harus ikut ditulis ulang.
--   2. analytics_deliveries.event_id untuk purchase: 'purchase:<id order>', bukan nomor pesanan,
--      termasuk baris lama supaya kiriman yang menunggu atau diulang tidak memuat nomor.
--
-- Forward-only, idempotent. Hentikan semua worker lama SEBELUM migration ini: selain ditolak saat
-- menulis, worker lama masih mengirim nomor pesanan dan melewatkan refund (docs/deployment.md 13.4).

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0036: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

ALTER TABLE analytics_deliveries DROP CONSTRAINT IF EXISTS analytics_deliveries_event_ck;

-- event_id immutable bagi aplikasi; hanya migration ini yang menulis ulang, di transaksi yang sama.
ALTER TABLE analytics_deliveries DISABLE TRIGGER analytics_deliveries_guard;
UPDATE analytics_deliveries
   SET event_id = 'purchase:' || order_id::text
 WHERE event_name = 'purchase' AND event_id <> 'purchase:' || order_id::text;
ALTER TABLE analytics_deliveries ENABLE TRIGGER analytics_deliveries_guard;

ALTER TABLE analytics_deliveries
  ADD CONSTRAINT analytics_deliveries_event_ck CHECK (
    CASE event_name
      WHEN 'purchase' THEN refund_id IS NULL AND event_id = 'purchase:' || order_id::text
      WHEN 'refund' THEN refund_id IS NOT NULL AND destination = 'GA4'
        AND event_id = 'refund:' || refund_id::text
      ELSE false
    END
  );

COMMIT;
