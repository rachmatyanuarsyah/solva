-- ============================================================================
-- Uji negatif assertion role schema lint (R0-07) — S1..S4.
--
-- Berbeda dari `lint_violations.sql` (yang merusak TABEL), file ini merusak
-- ROLE dan HAK. Karena itu ia dijalankan pada database sekali-pakai yang baru
-- menerima migration 0001 — role bersifat cluster-wide, jadi fixture ini
-- mengubah state global dan tidak boleh dijalankan pada database bersama.
-- Setiap blok di bawah memicu satu aturan; dijalankan bersama, lint harus
-- melaporkan keempatnya sekaligus.
--
-- Harapan: `schema-lint` keluar dengan exit 1 dan menyebut aturan yang tepat.
-- ============================================================================
\set ON_ERROR_STOP on

-- ---------------------------------------------------------------------------
-- S1 — role lain tidak boleh SET ROLE menjadi solva_resolver.
-- `GRANT role TO role` tidak mengubah atribut apa pun di pg_roles; satu-satunya
-- jejaknya adalah baris pg_auth_members dengan roleid = solva_resolver.
-- ---------------------------------------------------------------------------
GRANT solva_resolver TO app_rw;

-- ---------------------------------------------------------------------------
-- S2 — resolver wajib NOLOGIN + BYPASSRLS; app_rw wajib TIDAK BYPASSRLS.
-- Dua pelanggaran sekaligus, keduanya harus dilaporkan.
-- ---------------------------------------------------------------------------
ALTER ROLE solva_resolver LOGIN;
ALTER ROLE app_rw BYPASSRLS;

-- ---------------------------------------------------------------------------
-- S3 — tenants/users baca-saja untuk app_rw (N1/N2).
-- ---------------------------------------------------------------------------
GRANT INSERT ON TABLE public.tenants TO app_rw;
GRANT UPDATE ON TABLE public.users TO app_rw;

-- ---------------------------------------------------------------------------
-- S4 — tabel platform tidak boleh punya grant tulis untuk app_rw.
-- `plans` adalah tabel platform yang sah tidak punya tenant_id, tetapi
-- menulis ke sana berarti koneksi aplikasi bisa mengubah katalog paket.
-- ---------------------------------------------------------------------------
GRANT UPDATE ON TABLE public.plans TO app_rw;
