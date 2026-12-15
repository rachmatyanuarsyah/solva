-- ---------------------------------------------------------------------------
-- 0004 — Retensi tabel event (DEF-12, ADR-0042 §4)
-- ---------------------------------------------------------------------------
-- Kebijakan yang ditegakkan di sini:
--   * `outbox_events` berstatus PUBLISHED disimpan 30 hari, lalu boleh dipurge.
--   * `outbox_events` berstatus DEAD_LETTER TIDAK PERNAH dipurge otomatis —
--     ia bukti kegagalan yang belum diselesaikan (ADR-0042 §4).
--   * `inbox_processed_events` disimpan 30 hari, lalu boleh dipurge.
--     Tabel itu tidak punya trigger append-only, jadi tidak perlu perubahan
--     skema; yang dibutuhkan hanya DELETE yang benar di `pruneOutbox()`.
--
-- Kenapa migrasi baru, bukan mengubah 0001:
--   `outbox_events_append_only` (0001 §2c) menolak SEMUA DELETE. Itu benar
--   untuk melindungi kolom domain, tetapi membuat retensi mustahil dijalankan.
--   ADR-0042 §4 menetapkan retensi sebagai kebijakan resmi, jadi trigger itu
--   harus diberi SATU pengecualian sempit — bukan dilumpuhkan.
--
-- Batas yang dijaga (jangan dilonggarkan tanpa ADR baru):
--   1. Hanya DELETE yang dibuka. UPDATE tetap ditolak seluruhnya, dan kolom
--      domain tetap append-only persis seperti 0001.
--   2. Hanya baris berstatus PUBLISHED. PENDING/FAILED yang lebih tua dari
--      30 hari adalah tanda consumer mati — itu harus memicu alarm, bukan
--      dihapus (ADR-0042 §4, konsekuensi terakhir).
--   3. Hanya baris yang `published_at`-nya sudah lewat 30 hari. Baris
--      PUBLISHED tanpa `published_at` tidak pernah dihapus (fail-closed).
--   4. Ambang 30 hari adalah lantai di database, bukan saran. Pemanggil yang
--      meminta retensi lebih pendek akan ditolak trigger, bukan dilayani.
--
-- Migrasi ini idempoten: `CREATE OR REPLACE FUNCTION` + `DROP TRIGGER IF
-- EXISTS`/`CREATE TRIGGER`, jadi aman dijalankan ulang.

-- ---------------------------------------------------------------------------
-- 1. Trigger append-only dengan pengecualian retensi
-- ---------------------------------------------------------------------------
-- Teks fungsi 0001 dipertahankan apa adanya untuk cabang UPDATE; yang
-- ditambahkan hanya cabang DELETE yang sempit.
CREATE OR REPLACE FUNCTION outbox_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- DEF-12 / ADR-0042 §4: satu-satunya DELETE yang sah.
    IF OLD.status = 'PUBLISHED'
       AND OLD.published_at IS NOT NULL
       AND OLD.published_at < (now() - interval '30 days') THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION
      'outbox_events bersifat append-only: DELETE hanya sah untuk PUBLISHED yang published_at-nya lebih tua dari 30 hari (DEF-12/ADR-0042); status=% published_at=%',
      OLD.status, OLD.published_at
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.event_type IS DISTINCT FROM OLD.event_type
     OR NEW.event_version IS DISTINCT FROM OLD.event_version
     OR NEW.aggregate_type IS DISTINCT FROM OLD.aggregate_type
     OR NEW.aggregate_id IS DISTINCT FROM OLD.aggregate_id
     OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.headers IS DISTINCT FROM OLD.headers
     OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
     OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at THEN
    RAISE EXCEPTION 'outbox_events: kolom domain bersifat append-only'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS outbox_events_append_only ON "outbox_events";
CREATE TRIGGER outbox_events_append_only
  BEFORE UPDATE OR DELETE ON "outbox_events"
  FOR EACH ROW EXECUTE FUNCTION outbox_events_append_only();

-- ---------------------------------------------------------------------------
-- 2. Indeks untuk purge
-- ---------------------------------------------------------------------------
-- Tanpa indeks ini, purge memindai seluruh tabel setiap kali berjalan — dan
-- tabel yang justru ingin dikecilkan adalah tabel yang paling besar.
CREATE INDEX IF NOT EXISTS "outbox_events_retention_idx"
  ON "outbox_events" USING btree ("published_at")
  WHERE "outbox_events"."status" = 'PUBLISHED';

CREATE INDEX IF NOT EXISTS "inbox_processed_events_retention_idx"
  ON "inbox_processed_events" USING btree ("processed_at");

-- ---------------------------------------------------------------------------
-- 3. Verifikasi — gagal-tertutup bila trigger tidak terpasang
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  fn_body text;
BEGIN
  SELECT prosrc INTO fn_body
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'outbox_events_append_only';

  IF fn_body IS NULL THEN
    RAISE EXCEPTION '0004: fungsi outbox_events_append_only tidak ada setelah migrasi';
  END IF;

  -- Penjaga: pengecualian retensi harus benar-benar ada di badan fungsi.
  IF position('PUBLISHED' IN fn_body) = 0
     OR position('30 days' IN fn_body) = 0 THEN
    RAISE EXCEPTION '0004: pengecualian retensi DEF-12 tidak ada di badan fungsi';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgname = 'outbox_events_append_only'
       AND tgrelid = 'public.outbox_events'::regclass
       AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION '0004: trigger outbox_events_append_only tidak terpasang';
  END IF;
END;
$$;
