# SQL Mentah untuk Migration `0001`

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Turunan dari: review Backend Architect 2026-12-11 (B1, M2, M3), 9.8 (schema lint), 7.6 (RLS).
> Status: **FINAL** (2026-12-13, N01). Materialisasi: R0-06 (Data Engineer) — sudah selesai, PR #31. Lima batas `SECURITY DEFINER` dikunci di ADR-0034; `NULLS NOT DISTINCT` di ADR-0029. Register status: `10-status-kontrak.md`.
> **`created_by` tidak muncul di berkas ini, dan itu benar.** Kewajiban `created_by` hanya untuk tabel transaksi/ledger; R0 tidak memuat satu pun. Aturan lengkap + cara verifikasi: `01-erd-fisik-r0.md` §2.1.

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
