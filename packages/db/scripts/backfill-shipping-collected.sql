-- Backfill titipan ongkir COLLECTED (kontrak r1a 11 §8.7, deployment 13.4). Pernyataan yang sama
-- dengan butir 8 migration 0023, tanpa DDL, sehingga tidak mengunci tabel saat layanan hidup.
-- Aman diulang. Butuh role migrator (superuser/BYPASSRLS): tanpa itu RLS menyembunyikan baris.
--   psql -v ON_ERROR_STOP=1 -f packages/db/scripts/backfill-shipping-collected.sql

\set ON_ERROR_STOP on

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'backfill: role % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

INSERT INTO shipping_pass_through_entries
  (id, tenant_id, company_id, order_id, entry_type, amount, source_type, source_id, created_at)
SELECT gen_random_uuid(), r.tenant_id, r.company_id, p.order_id, 'COLLECTED', sum(l.credit),
       'PAYMENT_RECEIPT', r.id, r.recorded_at
  FROM payment_receipts r
  JOIN payments p ON p.tenant_id = r.tenant_id AND p.company_id = r.company_id AND p.id = r.payment_id
  JOIN journal_entries e ON e.tenant_id = r.tenant_id AND e.company_id = r.company_id
   AND e.id = r.journal_entry_id AND e.source_type = 'PAYMENT_RECEIPT' AND e.posting_purpose = 'P-01'
  JOIN journal_lines l ON l.tenant_id = e.tenant_id AND l.company_id = e.company_id
   AND l.journal_entry_id = e.id AND l.posting_purpose_line = 'SHIPPING_PASS_THROUGH' AND l.credit > 0
 GROUP BY r.tenant_id, r.company_id, p.order_id, r.id, r.recorded_at
ON CONFLICT ON CONSTRAINT shipping_pass_through_entries_source_uq DO NOTHING;

-- Wajib nol baris: company yang titipannya berbeda dari kredit SHIPPING_PASS_THROUGH jurnal P-01.
SELECT coalesce(g.company_id, c.company_id) AS company_id, g.total AS gl, c.total AS titipan
  FROM (SELECT l.company_id, sum(l.credit) AS total
          FROM journal_lines l JOIN journal_entries e
            ON e.tenant_id = l.tenant_id AND e.company_id = l.company_id AND e.id = l.journal_entry_id
         WHERE e.posting_purpose = 'P-01' AND e.source_type = 'PAYMENT_RECEIPT'
           AND l.posting_purpose_line = 'SHIPPING_PASS_THROUGH'
         GROUP BY l.company_id) g
  FULL JOIN (SELECT company_id, sum(amount) AS total FROM shipping_pass_through_entries
              WHERE entry_type = 'COLLECTED' GROUP BY company_id) c USING (company_id)
 WHERE g.total IS DISTINCT FROM c.total;
