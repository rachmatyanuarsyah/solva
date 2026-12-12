# SQL Mentah — Migration 0001

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Turunan dari: `01-erd-fisik-r0.md`, `02-drizzle-schema-draft.ts`, 12.1 (RLS), 12.2 (audit), 12.3 (break-glass).
> Status: **FINAL** (2026-12-13, N01). Materialisasi: R0-06 (Data Engineer). Amandemen §7 dikunci di ADR-0040 §3–§4.

## 1. Apa yang wajib ada di migration `0001`

Migration `0001` bukan "buat tabel". Ia adalah fondasi yang, bila salah, tidak bisa diperbaiki tanpa migrasi data berisiko. Karena itu isinya dikunci di sini, bukan diserahkan ke implementasi.

| # | Kewajiban | Alasan |
|---|---|---|
| 1 | Ekstensi `pgcrypto`, `citext`, `pg_trgm`, `unaccent` | `gen_random_uuid()`, email case-insensitive, pencarian (ADR-023) |
| 2 | 30 tabel sesuai `01-erd-fisik-r0.md` §1 | Bentuk data |
| 3 | FK komposit `(tenant_id, company_id)` untuk semua tabel company-scoped | Isolasi tenant (ADR-008) |
| 4 | `UNIQUE (tenant_id, company_id, id)` pada tabel company-scoped | Prasyarat FK komposit (L-7) |
| 5 | RLS `ENABLE` + `FORCE` pada semua tabel tenant/company-scoped | Isolasi ditegakkan DB, bukan aplikasi (ADR-029) |
| 6 | Policy memakai `nullif(current_setting('app.tenant_id', true), '')::uuid` | `SET LOCAL` per transaksi (ADR-029) |
| 7 | Tiga trigger wajib: append-only, `updated_at`, platform-guard | Lihat §4 |
| 8 | Role `app_rw` **tanpa** hak tulis pada `plans`, `tenants` | Temuan N17-A: seed test tidak boleh menulis tabel platform |
| 9 | Index untuk query R0 (lihat §5) | Kinerja |
| 10 | Amandemen §7: FK tenant terpisah + `CHECK` E-07 | INV-15, E-07 (ADR-0040) |

## 2. Urutan eksekusi

Urutan ini mengikat: tabel yang direferensikan harus ada sebelum FK dibuat.

```
1. CREATE EXTENSION
2. Tabel platform (plans, tenants, platform_roles, platform_role_assignments,
   permissions, domain_registry, ...)
3. Tabel identity global (users, user_credentials, sessions, ...)
4. Tabel identity tenant (memberships, roles, role_permissions, role_assignments, ...)
5. Tabel organisasi (companies, branches, warehouses, ...)
6. Tabel infrastruktur (outbox_events, inbox_processed_events, idempotency_records,
   audit_logs, module_settings, config_parameters)
7. UNIQUE (tenant_id, company_id, id) — semua tabel company-scoped
8. FK komposit
9. FK tenant terpisah (§7.1)
10. CHECK E-07 (§7.2)
11. RLS ENABLE + FORCE + policy
12. Trigger
13. Index
14. GRANT ke app_rw
```

## 3. RLS — pola wajib

```sql
ALTER TABLE <t> ENABLE ROW LEVEL SECURITY;
ALTER TABLE <t> FORCE ROW LEVEL SECURITY;

CREATE POLICY <t>_tenant_isolation ON <t>
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY <t>_company_isolation ON <t>
  USING (
    company_id IS NULL
    OR company_id = nullif(current_setting('app.company_id', true), '')::uuid
  );
```

**Mengapa `nullif(..., '')`:** `current_setting(..., true)` mengembalikan `''` (string kosong), bukan `NULL`, ketika setting belum di-set. `''::uuid` melempar error; `nullif('', '')::uuid` menghasilkan `NULL`, dan `tenant_id = NULL` bernilai `NULL` (bukan `true`) — sehingga **gagal tertutup**. Tanpa `nullif`, query tanpa konteks akan error, bukan menolak; dengan `nullif`, ia menolak dengan benar.

**Mengapa `FORCE`:** tanpa `FORCE`, pemilik tabel melewati RLS. `app_rw` bukan pemilik, tetapi `FORCE` menghilangkan ketergantungan pada asumsi itu.

## 4. Tiga trigger wajib

### 4.1 Append-only

```sql
CREATE OR REPLACE FUNCTION reject_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only table: % tidak boleh %', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_logs_append_only
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TRIGGER outbox_events_append_only
  BEFORE UPDATE OR DELETE ON outbox_events
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
```

Berlaku untuk `audit_logs`, `outbox_events`, `inbox_processed_events`, `stock_ledger_entries`, `journal_entries` (setelah posted).

### 4.2 `updated_at`

```sql
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
```

Dipasang pada setiap tabel yang memiliki `updated_at`.

### 4.3 Platform-guard

```sql
CREATE OR REPLACE FUNCTION guard_platform_permission() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM permissions p
    WHERE p.key = NEW.permission_key AND p.is_platform_only
  ) THEN
    RAISE EXCEPTION 'permission platform tidak boleh masuk role tenant: %',
      NEW.permission_key USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER role_permissions_platform_guard
  BEFORE INSERT OR UPDATE ON role_permissions
  FOR EACH ROW EXECUTE FUNCTION guard_platform_permission();
```

## 5. Index minimum R0

| Tabel | Index | Alasan |
|---|---|---|
| `sessions` | `(user_id, audience, revoked_at)` | Validasi sesi |
| `memberships` | `(tenant_id, company_id, user_id)` UNIQUE | Cek keanggotaan (langkah 6) |
| `role_assignments` | `(membership_id, role_id)` | Resolusi permission |
| `outbox_events` | `(status, available_at)` WHERE `status = 'PENDING'` | Poller |
| `idempotency_records` | `(tenant_id, key)` UNIQUE | Idempotensi |
| `audit_logs` | `(tenant_id, created_at DESC)` | Baca audit |
| `permissions` | `(key)` UNIQUE | FK `role_permissions` |

## 6. GRANT — batas `app_rw`

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_rw;

-- Pengecualian: tabel platform yang tidak boleh ditulis aplikasi runtime.
REVOKE INSERT, UPDATE, DELETE ON plans FROM app_rw;
REVOKE INSERT, UPDATE, DELETE ON tenants FROM app_rw;
REVOKE INSERT, UPDATE, DELETE ON permissions FROM app_rw;
```

**Ini temuan N17-A.** `packages/db/tests/tenant-context.test.mjs` menulis `plans` dan `tenants` sebagai `app_rw`, padahal `tests/0001_grants.sql` melarangnya. Kontradiksi itu membuat test mustahil lulus. Perbaikannya milik Senior Developer (retry_count=1): seed test harus memakai role migrasi/owner, bukan `app_rw`. **Kontrak tidak diubah untuk menyesuaikan test.**

## 7. Amandemen ADR-0040 — penutup celah INV-15 dan E-07

Dua blok DDL di bawah **wajib** ada di migration `0001`. Keduanya aditif: tidak mengubah kolom, tidak menghapus constraint. Tanpa keduanya, INV-15 dan E-07 hanya invariant di atas kertas.

### 7.1 FK tenant terpisah untuk tabel ber-`company_id` nullable (INV-15)

`MATCH SIMPLE` membuat FK komposit `(tenant_id, company_id)` tidak memeriksa apa pun saat `company_id IS NULL`. FK terpisah ke `tenants(id)` menutup celah itu.

```sql
-- Berlaku untuk setiap tabel yang membawa tenant_id + company_id nullable.
ALTER TABLE module_settings
  ADD CONSTRAINT module_settings_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id);

ALTER TABLE config_parameters
  ADD CONSTRAINT config_parameters_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id);

ALTER TABLE sessions
  ADD CONSTRAINT sessions_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id);

ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id);

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id);
```

FK komposit yang sudah ada **tetap dipertahankan** — ia yang menjaga pasangan `(tenant_id, company_id)` konsisten saat `company_id` terisi. Keduanya berlapis, bukan saling menggantikan.

### 7.2 `CHECK` urutan waktu event (E-07)

```sql
ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_recorded_after_occurred
  CHECK (recorded_at >= occurred_at);
```

`inbox_processed_events` mengikuti pola yang sama bila memiliki kedua kolom.

### 7.3 Uji wajib (R0-17)

| ID | Uji | Harapan |
|---|---|---|
| S-10 | `INSERT module_settings` dengan `tenant_id` acak + `company_id` NULL | Gagal `module_settings_tenant_fk` (INV-15) |
| S-11 | `INSERT outbox_events` dengan `recorded_at < occurred_at` | Gagal `outbox_events_recorded_after_occurred` (E-07) |
| S-12 | `INSERT outbox_events` dengan `recorded_at = occurred_at` | Berhasil (batas inklusif) |
