# SQL Mentah untuk Migration `0001`

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Turunan dari: review Backend Architect 2026-12-11 (B1, M2, M3), 9.8 (schema lint), 7.6 (RLS).
> Status: **FINAL** (2026-12-13, N01). Materialisasi: R0-06 (Data Engineer) — sudah selesai, PR #31. Lima batas `SECURITY DEFINER` dikunci di ADR-0034; `NULLS NOT DISTINCT` di ADR-0029. Register status: `10-status-kontrak.md`. Amandemen pasca-N15: `12-amandemen-pasca-n15.md`.

## 1. Mengapa berkas ini ada

Drizzle tidak memodelkan tiga hal yang kontrak R0 butuhkan, dan menuliskannya di `02-drizzle-schema-draft.ts` akan menghasilkan schema yang **tampak benar tetapi tidak menegakkan apa pun**:

| # | Yang tidak bisa ditulis di Drizzle | Alasan teknis |
|---|---|---|
| B1 | `role_assignments_active_uq` | Index-nya **partial** (`.where(revoked_at IS NULL)`) **dan** butuh `NULLS NOT DISTINCT`. `nullsNotDistinct()` hanya tersedia pada `unique()`, bukan `uniqueIndex()` — persis error `TS2339` yang ditemukan saat verifikasi pertama. |
| M2 | Trigger `role_permissions_platform_guard` | Drizzle tidak memodelkan trigger. |
| — | Trigger append-only, scope guard, fiscal-year lock | Idem (sudah tercatat di `01-erd-fisik-r0.md` §6). |

Berkas ini adalah **daftar SQL yang wajib ada di migration `0001`**, bukan migration itu sendiri. R0-06 menuliskannya; R0-07 memverifikasinya lewat schema lint.

## 2. B1 — `role_assignments_active_uq`

```sql
-- Satu pemberian role aktif per (tenant, company, user, role, scope_type, branch, warehouse).
-- NULLS NOT DISTINCT wajib: untuk scope TENANT, company_id/branch_id/warehouse_id semuanya NULL,
-- dan PostgreSQL menganggap NULL distinct — tanpa ini, dua assignment TENANT identik bisa masuk.
CREATE UNIQUE INDEX role_assignments_active_uq
  ON role_assignments (tenant_id, company_id, user_id, role_id, scope_type, branch_id, warehouse_id)
  NULLS NOT DISTINCT
  WHERE revoked_at IS NULL;
```

**Alternatif yang ditolak:** expression index `COALESCE(scope_id, '00000000-...')`. Ia bekerja, tetapi menukar satu kata kunci yang jelas (`NULLS NOT DISTINCT`) dengan sentinel UUID yang harus dijelaskan di setiap review. PostgreSQL 15 mendukung `NULLS NOT DISTINCT` pada index; tidak ada alasan memakai sentinel.

**Bukti bahwa ini bukan teori:** lihat `08-verifikasi.md` §9 — dua `INSERT` assignment `TENANT` identik ditolak setelah index ini dipasang, dan **diterima** sebelum.

## 3. M2 — trigger `role_permissions_platform_guard`

```sql
-- FR-020 ditegakkan data, bukan konvensi: permission bertanda is_platform_only
-- tidak bisa masuk ke role tenant, apa pun jalur insert-nya.
CREATE OR REPLACE FUNCTION role_permissions_platform_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM permissions p
     WHERE p.key = NEW.permission_key
       AND p.is_platform_only = true
  ) THEN
    RAISE EXCEPTION
      'permission % bersifat platform-only dan tidak sah di role tenant', NEW.permission_key
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER role_permissions_platform_guard
  BEFORE INSERT OR UPDATE OF permission_key ON role_permissions
  FOR EACH ROW EXECUTE FUNCTION role_permissions_platform_guard();
```

**Mengapa trigger, bukan CHECK:** `CHECK` tidak boleh berisi subquery. Aturan ini butuh membaca `permissions`, jadi trigger adalah satu-satunya tempat yang benar.

**Mengapa bukan lint saja:** lint berjalan di CI, bukan di database. Satu `INSERT` manual lewat `psql` (mis. saat insiden produksi) akan melewatinya. Trigger tidak bisa dilewati.

## 4. Trigger lain yang sudah tercatat (R0-06)

Dari `01-erd-fisik-r0.md` §6, semuanya SQL mentah dengan alasan yang sama:

| Trigger | Tabel | Aturan |
|---|---|---|
| `audit_logs_append_only` | `audit_logs` | Tolak `UPDATE`/`DELETE` pada **semua** kolom |
| `mfa_recovery_codes_append_only` | `mfa_recovery_codes` | Tolak `UPDATE`/`DELETE` kecuali `used_at` |
| `outbox_events_append_only` | `outbox_events` | Tolak perubahan pada 11 kolom domain (enumerasi di `01-erd-fisik-r0.md` §7) |
| `module_settings_scope_guard` | `module_settings` | `company_id IS NULL` hanya sah untuk modul `PLATFORM`/`TENANT` |
| `config_parameters_scope_guard` | `config_parameters` | Nullability harus cocok dengan `config_parameter_definitions.scope` |
| `companies_fiscal_year_lock` | `companies` | Tolak perubahan `fiscal_year_start_month` bila `fiscal_year_start_month` sudah dikunci |
| `storefront_domains_primary_guard` | `storefront_domains` | Pesan error yang jelas untuk pelanggaran partial unique index |

## 4a. Amandemen pasca-N15 — wajib di migration `0002` (forward-only)

`0001` sudah di-merge dan **tidak boleh diubah**. Tiga hal berikut ditemukan saat gate N17 gagal dan harus masuk `0002`. Ini bukan pilihan gaya: tanpa ketiganya, kontrak `01-erd-fisik-r0.md` §2/§5/§9 tidak ditegakkan database. Rincian dan alasan: `12-amandemen-pasca-n15.md` A-2, A-3, A-5.

```sql
-- (1) E-07 — outbox_events: jam server tidak boleh mundur relatif ke waktu kejadian.
ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_recorded_after_occurred
  CHECK (recorded_at >= occurred_at);

-- (2) L-4 — FK terpisah tenant_id → tenants(id) untuk setiap tabel company_id NULLABLE.
--     Menutup celah MATCH SIMPLE: company_id IS NULL membuat FK komposit tidak diperiksa.
ALTER TABLE module_settings
  ADD CONSTRAINT module_settings_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;
ALTER TABLE config_parameters
  ADD CONSTRAINT config_parameters_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;
ALTER TABLE sessions
  ADD CONSTRAINT sessions_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;
ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;
ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;
ALTER TABLE idempotency_records
  ADD CONSTRAINT idempotency_records_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;

-- (3) L-7 — UNIQUE (tenant_id, company_id, id) pada setiap tabel company-scoped.
--     Tanpa ini, FK komposit ke (tenant_id, company_id, id) tidak mungkin dibuat.
ALTER TABLE companies            ADD CONSTRAINT companies_tenant_company_id_uq            UNIQUE (tenant_id, id);
ALTER TABLE branches             ADD CONSTRAINT branches_tenant_company_id_uq             UNIQUE (tenant_id, company_id, id);
ALTER TABLE channels             ADD CONSTRAINT channels_tenant_company_id_uq             UNIQUE (tenant_id, company_id, id);
ALTER TABLE storefronts          ADD CONSTRAINT storefronts_tenant_company_id_uq          UNIQUE (tenant_id, company_id, id);
ALTER TABLE storefront_domains   ADD CONSTRAINT storefront_domains_tenant_company_id_uq   UNIQUE (tenant_id, company_id, id);
ALTER TABLE module_settings      ADD CONSTRAINT module_settings_tenant_company_id_uq      UNIQUE (tenant_id, company_id, id);
ALTER TABLE config_parameters    ADD CONSTRAINT config_parameters_tenant_company_id_uq    UNIQUE (tenant_id, company_id, id);
ALTER TABLE document_sequences   ADD CONSTRAINT document_sequences_tenant_company_id_uq   UNIQUE (tenant_id, company_id, id);
ALTER TABLE outbox_events        ADD CONSTRAINT outbox_events_tenant_company_id_uq        UNIQUE (tenant_id, company_id, id);
ALTER TABLE idempotency_records  ADD CONSTRAINT idempotency_records_tenant_company_id_uq  UNIQUE (tenant_id, company_id, id);
ALTER TABLE audit_logs           ADD CONSTRAINT audit_logs_tenant_company_id_uq           UNIQUE (tenant_id, company_id, id);
ALTER TABLE job_runs             ADD CONSTRAINT job_runs_tenant_company_id_uq             UNIQUE (tenant_id, company_id, id);
```

**Catatan `companies`:** tabel ini company-scoped terhadap dirinya sendiri, jadi unique-nya `(tenant_id, id)` — `id` sudah menjadi identitas company. Menambahkan `company_id` ke tabel `companies` akan membuat kolom yang menunjuk dirinya sendiri.

**Catatan `created_by` (L-10):** kolom ini **tidak** ditambahkan lewat `0002` untuk tabel yang sudah berisi baris. `ALTER TABLE ... ADD COLUMN created_by uuid NOT NULL` gagal pada tabel berisi data tanpa default. Urutan yang benar: (a) `ADD COLUMN created_by uuid NULL`, (b) backfill dari `audit_logs`/`headers.source_id` bila ada, (c) `SET NOT NULL` hanya setelah backfill terbukti lengkap. Bila backfill tidak bisa lengkap, kolom tetap `NULL`-able dan **itu harus dilaporkan sebagai DEF**, bukan ditutupi dengan default palsu. Keputusan bentuk akhir ada di N05/N06 (Data Engineer), bukan di sini.

## 5. B3 — fungsi resolver pra-autentikasi

```sql
-- Resolver domain berjalan SEBELUM konteks tenant ada, jadi RLS fail-closed
-- akan membuatnya tidak menemukan apa pun. SECURITY DEFINER membuka TEPAT satu query.
CREATE OR REPLACE FUNCTION resolve_storefront_by_host(p_host text)
RETURNS TABLE (tenant_id uuid, company_id uuid, storefront_id uuid, status text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT d.tenant_id, d.company_id, d.storefront_id, d.status
    FROM storefront_domains d
    JOIN storefronts s ON s.tenant_id = d.tenant_id
                      AND s.company_id = d.company_id
                      AND s.id = d.storefront_id
    JOIN companies c   ON c.tenant_id = d.tenant_id AND c.id = d.company_id
    JOIN tenants t     ON t.id = d.tenant_id
   WHERE d.domain = lower(p_host)
     AND d.status = 'ACTIVE'
     AND s.status = 'ACTIVE'
     AND c.status = 'ACTIVE'
     AND t.status = 'ACTIVE';
$$;

REVOKE ALL ON FUNCTION resolve_storefront_by_host(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_storefront_by_host(text) TO app_rw;
```

Lima batas yang membuat ini aman (dikunci di ADR-0034):

1. Hanya mengembalikan empat kolom — tidak pernah `SELECT *`.
2. Hanya baris `ACTIVE` di keempat tabel.
3. `SET search_path = pg_catalog, public` — wajib untuk `SECURITY DEFINER`, mencegah pembajakan `search_path`.
4. `EXECUTE` hanya untuk role aplikasi; `PUBLIC` dicabut.
5. Tidak menerima parameter selain `host` — tidak bisa dipakai membaca tenant lain.

RLS pada `storefront_domains` **tetap aktif** untuk semua jalur lain. Pengecualiannya adalah fungsi ini, bukan tabelnya.

## 6. Yang harus diuji (R0-17)

| ID | Uji | Harapan |
|---|---|---|
| S-01 | Dua `INSERT` assignment `TENANT` identik | Gagal `role_assignments_active_uq` (B1) |
| S-02 | Dua assignment `TENANT` identik, satu `revoked_at` terisi | Berhasil (index partial) |
| S-03 | `INSERT` `role_permissions` dengan `platform.tenant.provision` | Gagal trigger (M2) |
| S-04 | `INSERT` `role_permissions` dengan key tidak terdaftar | Gagal FK ke `permissions` (M2) |
| S-05 | `INSERT` `role_assignments` scope `BRANCH` dengan `branch_id` cabang company lain | Gagal FK komposit (M3) |
| S-06 | `resolve_storefront_by_host` untuk host tenant lain | 0 baris |
| S-07 | `resolve_storefront_by_host` untuk host `ACTIVE` | 1 baris, empat kolom |
| S-08 | `UPDATE audit_logs` | Gagal trigger |
| S-09 | `UPDATE companies SET fiscal_year_start_month` setelah dikunci | Gagal trigger |
| S-10 | `INSERT` `outbox_events` dengan `recorded_at < occurred_at` | Gagal `CHECK` (E-07, `0002`) |
| S-11 | `INSERT` `outbox_events` dengan `tenant_id` tenant lain + `company_id IS NULL` | Gagal FK `outbox_events_tenant_fk` (L-4, `0002`) — bukan diterima `MATCH SIMPLE` |
