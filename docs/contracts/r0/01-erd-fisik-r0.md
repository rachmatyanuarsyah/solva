# ERD Fisik R0

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Turunan dari: Bagian 7.6 (isolasi), 9.1–9.5 (konvensi, katalog tabel, unique key), 9.8 (schema lint), 3.1.1 (tenancy), 3.1.2 (identity), 3.1.7.1 (mesin pajak nol).
> Status: **FINAL** (2026-12-13, N01). Materialisasi menjadi migration `0001` adalah milik R0-06 (Data Engineer). Amandemen INV-15 dikunci di ADR-0040 §3; DDL di `09-sql-mentah-migration-0001.md` §7.1. Register status: `10-status-kontrak.md`.

## 1. Ruang lingkup

R0 hanya memuat tabel yang dibutuhkan untuk membuktikan enam kriteria **[K]** di 17.3: isolasi tenant, isolasi company, konteks server, provisioning idempotent, recovery code, dan schema lint. Tabel commerce (order, inventory, jurnal) **tidak** dibuat di R0; yang dibuat adalah fondasi yang membuat tabel itu tidak bisa salah bentuk nanti.

30 tabel, dikelompokkan per scope:

| # | Scope | Tabel |
|---|---|---|
| 1 | Platform | `plans`, `tenants`, `tenant_entitlements`, `platform_roles`, `platform_role_assignments`, `module_definitions`, `config_parameter_definitions`, `permissions` |
| 2 | Platform (registry, membawa tenant/company) | `storefront_domains` |
| 3 | Identity (global) | `users`, `user_credentials`, `mfa_recovery_codes`, `sessions` |
| 4 | Identity (tenant) | `tenant_memberships`, `company_memberships`, `roles`, `role_permissions`, `role_assignments` |
| 5 | Organisasi (tenant/company) | `companies`, `branches`, `channels`, `storefronts`, `module_settings`, `config_parameters`, `document_sequences` |
| 6 | Infrastruktur | `outbox_events`, `inbox_processed_events`, `idempotency_records`, `audit_logs`, `job_runs` |

**Di luar R0 (sengaja):** `accounts`, `account_mappings`, `accounting_periods`, `journal_*`, `warehouses`, `inventory_*`, `orders`, `payments`. R0-15 (provisioning) akan membuat barisnya, tetapi tabelnya masuk migration R1a. Konsekuensi yang harus diterima: provisioning R0 hanya membuktikan idempotensi pada artefak yang tabelnya sudah ada (tenant, company, membership, role, storefront, domain, sequence, module_settings, config_parameters). Artefak COA/periode/mapping/warehouse `IN_TRANSIT` baru bisa dibuktikan penuh setelah migration R1a — lihat **DEF-01**.

## 2. Aturan bentuk yang mengikat (dari 9.1 dan 9.8)

1. PK `uuid` **UUIDv7** (dibuat aplikasi, bukan `gen_random_uuid()`), kecuali ledger yang butuh urutan (`bigint identity`) — tidak ada di R0.
2. Kolom wajib tabel bisnis: `id`, `tenant_id`, `created_at`, `updated_at`. Tabel transaksi/ledger juga `company_id` dan `created_by`.
3. Uang `NUMERIC(19,4)`; unit/average cost `NUMERIC(24,8)`; quantity `NUMERIC(20,6)`; rate `NUMERIC(12,8)`. **Tidak ada `float`/`double`/`real`.**
4. Waktu `timestamptz`. Tanggal bisnis `date`.
5. Status `TEXT` + `CHECK`, bukan enum PostgreSQL (perubahan nilai lewat migration, tanpa `ALTER TYPE` yang mengunci tabel).
6. Soft delete hanya master data. R0 tidak punya master data commerce, jadi **tidak ada `deleted_at` di R0** kecuali `users` (lihat §4.3).
7. Setiap tabel company-scoped wajib `UNIQUE (tenant_id, company_id, id)` — ini yang membuat FK komposit mungkin.
8. Setiap FK ke tabel company-scoped memakai `(tenant_id, company_id, …)`, **apa pun scope tabel asalnya** (termasuk `storefront_domains`).

## 3. ERD

```mermaid
erDiagram
  PLANS ||--o{ TENANTS : "dipakai"
  TENANTS ||--o{ TENANT_ENTITLEMENTS : "memiliki"
  TENANTS ||--o{ COMPANIES : "memiliki"
  TENANTS ||--o{ TENANT_MEMBERSHIPS : "memiliki"
  TENANTS ||--o{ ROLES : "memiliki"
  TENANTS ||--o{ MODULE_SETTINGS : "memiliki"
  TENANTS ||--o{ CONFIG_PARAMETERS : "memiliki"
  TENANTS ||--o{ OUTBOX_EVENTS : "memiliki"
  TENANTS ||--o{ IDEMPOTENCY_RECORDS : "memiliki"
  TENANTS ||--o{ AUDIT_LOGS : "memiliki"

  COMPANIES ||--o{ COMPANY_MEMBERSHIPS : "memiliki"
  COMPANIES ||--o{ BRANCHES : "memiliki"
  COMPANIES ||--o{ CHANNELS : "memiliki"
  COMPANIES ||--o{ STOREFRONTS : "memiliki"
  COMPANIES ||--o{ DOCUMENT_SEQUENCES : "memiliki"
  COMPANIES ||--o{ MODULE_SETTINGS : "menimpa"
  COMPANIES ||--o{ CONFIG_PARAMETERS : "menimpa"

  STOREFRONTS ||--o{ STOREFRONT_DOMAINS : "dilayani di"

  USERS ||--o{ USER_CREDENTIALS : "punya"
  USERS ||--o{ MFA_RECOVERY_CODES : "punya"
  USERS ||--o{ SESSIONS : "membuka"
  USERS ||--o{ TENANT_MEMBERSHIPS : "anggota"
  USERS ||--o{ COMPANY_MEMBERSHIPS : "anggota"
  USERS ||--o{ ROLE_ASSIGNMENTS : "memegang"
  USERS ||--o{ PLATFORM_ROLE_ASSIGNMENTS : "memegang"

  ROLES ||--o{ ROLE_PERMISSIONS : "berisi"
  ROLES ||--o{ ROLE_ASSIGNMENTS : "diberikan"

  PLATFORM_ROLES ||--o{ PLATFORM_ROLE_ASSIGNMENTS : "diberikan"

  MODULE_DEFINITIONS ||--o{ MODULE_SETTINGS : "dipakai"
  CONFIG_PARAMETER_DEFINITIONS ||--o{ CONFIG_PARAMETERS : "dipakai"

  OUTBOX_EVENTS ||--o{ INBOX_PROCESSED_EVENTS : "dikonsumsi"
```

Catatan: `INBOX_PROCESSED_EVENTS` tidak ber-FK ke `OUTBOX_EVENTS` (consumer boleh menerima event dari instance lain / replay); relasinya logis lewat `event_id`, bukan integritas referensial. Ini disengaja — FK akan memaksa urutan insert yang tidak dijamin pada delivery at-least-once.

## 4. Definisi tabel

Notasi: `PK` primary key, `FK→` foreign key, `UQ` unique, `CK` check. Semua tabel punya `created_at timestamptz NOT NULL DEFAULT now()` dan `updated_at timestamptz NOT NULL DEFAULT now()` kecuali disebut lain (append-only).

### 4.1 Platform

```text
plans(
  id uuid PK,
  code text NOT NULL UQ,                 -- 'STARTER','GROWTH','SCALE'
  name text NOT NULL,
  status text NOT NULL CK (status IN ('ACTIVE','RETIRED')) DEFAULT 'ACTIVE',
  limits jsonb NOT NULL DEFAULT '{}',    -- max_companies, max_users, ... (3.1.1.6)
  created_at, updated_at
)
-- Platform-scoped: TANPA tenant_id. Schema lint harus punya allowlist eksplisit
-- untuk tabel platform (lihat 9.8 dan 07-checklist-dor.md butir L-2).

tenants(
  id uuid PK,
  slug text NOT NULL UQ CK (slug ~ '^[a-z0-9]([a-z0-9-]{1,38}[a-z0-9])$'),
  name text NOT NULL,
  plan_id uuid NOT NULL FK→ plans(id),
  status text NOT NULL CK (status IN ('PROVISIONING','ACTIVE','SUSPENDED','OFFBOARDING','CLOSED')) DEFAULT 'PROVISIONING',
  deployment_mode text NOT NULL CK (deployment_mode IN ('SAAS_SHARED','SAAS_DEDICATED','SELF_HOSTED')) DEFAULT 'SAAS_SHARED',
  provisioned_at timestamptz NULL,
  created_at, updated_at
)

tenant_entitlements(
  id uuid PK,
  tenant_id uuid NOT NULL FK→ tenants(id) ON DELETE RESTRICT,
  key text NOT NULL,                     -- 'max_companies','max_users','max_warehouses',...
  value jsonb NOT NULL,
  source text NOT NULL CK (source IN ('PLAN','OVERRIDE')) DEFAULT 'PLAN',
  effective_from timestamptz NOT NULL DEFAULT now(),
  effective_to timestamptz NULL,
  created_at, updated_at,
  UQ (tenant_id, key, effective_from)
)

platform_roles(
  id uuid PK,
  key text NOT NULL UQ CK (key IN ('PLATFORM_SUPER_ADMIN','PLATFORM_SUPPORT','PLATFORM_BILLING')),
  name text NOT NULL,
  created_at, updated_at
)
-- Tabel terpisah dari `roles` supaya FR-020 ditegakkan schema, bukan konvensi:
-- tidak ada jalur FK yang membuat role platform bisa dipakai di konteks tenant.

platform_role_assignments(
  id uuid PK,
  user_id uuid NOT NULL FK→ users(id) ON DELETE RESTRICT,
  platform_role_id uuid NOT NULL FK→ platform_roles(id) ON DELETE RESTRICT,
  granted_by uuid NULL FK→ users(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz NULL,
  created_at, updated_at,
  UQ (user_id, platform_role_id) WHERE revoked_at IS NULL
)

module_definitions(
  id uuid PK,
  module_key text NOT NULL UQ,           -- 'accounting.basic','tax.vat',...
  scope text NOT NULL CK (scope IN ('PLATFORM','TENANT','COMPANY')),
  default_state text NOT NULL CK (default_state IN ('ACTIVE','DISABLED')),
  available_from text NOT NULL,          -- 'R0','R1a','R1b','R3',...
  is_disableable boolean NOT NULL DEFAULT true,
  created_at, updated_at
)
-- Registry kode (3.1.1.7) sebagai data. `module_settings.module_key` ber-FK ke sini,
-- sehingga modul yang tidak terdaftar tidak bisa diaktifkan — FR-006 ditegakkan DB.

config_parameter_definitions(
  id uuid PK,
  parameter_key text NOT NULL UQ,        -- 'checkout.guest.max_unpaid_orders',...
  scope text NOT NULL CK (scope IN ('PLATFORM','TENANT','COMPANY','STOREFRONT')),
  value_type text NOT NULL CK (value_type IN ('BOOLEAN','INTEGER','DECIMAL','STRING','ENUM','JSON')),
  default_value jsonb NOT NULL,
  validation jsonb NOT NULL DEFAULT '{}',-- {min,max,enum,pattern,required}
  available_from text NOT NULL,
  created_at, updated_at
)
-- Sumber: Bagian 3.3. Seed terpisah dari migration (9.8).

permissions(
  id uuid PK,
  key text NOT NULL UQ,                  -- 'payment.recordReceipt','role.manage',...
  category text NOT NULL,                -- 'platform','tenant','catalog','order',...
  description text NOT NULL,
  available_from text NOT NULL,          -- 'R0','R1a','R1b','R2','R3','R5'
  is_platform_only boolean NOT NULL DEFAULT false,  -- true = tidak pernah sah di konteks tenant
  created_at, updated_at
)
-- Registry permission sebagai DATA, bukan dokumen (M2). `role_permissions.permission_key`
-- ber-FK ke sini, sehingga key yang salah ketik ditolak database — pola yang sama dengan
-- `module_definitions` dan `config_parameter_definitions`.
-- `is_platform_only = true` menutup jalur "permission platform dipakai di role tenant"
-- secara struktural (trigger `role_permissions_platform_guard`), bukan lewat lint.
```

### 4.2 Registry domain storefront

```text
storefront_domains(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  domain text NOT NULL UQ CK (domain = lower(domain)),   -- unik GLOBAL
  domain_type text NOT NULL CK (domain_type IN ('PLATFORM_SUBDOMAIN','CUSTOM')),
  status text NOT NULL CK (status IN ('PENDING_VERIFICATION','VERIFIED','ACTIVE','FAILED','DISABLED')) DEFAULT 'PENDING_VERIFICATION',
  is_primary boolean NOT NULL DEFAULT false,
  verified_at timestamptz NULL,
  activated_at timestamptz NULL,
  last_verified_at timestamptz NULL,
  consecutive_verification_failures smallint NOT NULL DEFAULT 0 CK (consecutive_verification_failures >= 0),
  created_at, updated_at,
  FK (tenant_id, company_id, storefront_id) → storefronts(tenant_id, company_id, id) ON DELETE CASCADE,
  UQ (storefront_id) WHERE is_primary,
  CK (status <> 'ACTIVE' OR activated_at IS NOT NULL),
  CK (status <> 'VERIFIED' OR verified_at IS NOT NULL)
)
```

Tiga hal yang mengikat di sini:

- `domain` unik **global**, bukan per tenant. Dua tenant tidak boleh mengklaim host yang sama; ini yang mencegah RK-06 (salah routing).
- FK komposit ke `storefronts` meskipun tabel ini platform-scoped. Kolom `tenant_id`/`company_id` di sini **denormalisasi yang dipaksa FK**, bukan sumber kebenaran: resolver tetap membaca tenant/company dari `storefronts` (3.1.3.1).
- `is_primary` unik per storefront lewat partial unique index.

### 4.3 Identity

```text
users(
  id uuid PK,
  email_normalized text NOT NULL UQ,     -- lower(trim(email))
  display_name text NOT NULL,
  status text NOT NULL CK (status IN ('INVITED','ACTIVE','DISABLED')) DEFAULT 'INVITED',
  mfa_enrolled_at timestamptz NULL,
  last_login_at timestamptz NULL,
  disabled_at timestamptz NULL,
  created_at, updated_at
)
-- Global (platform-scoped). Satu orang = satu `users` lintas tenant.

user_credentials(
  user_id uuid PK FK→ users(id) ON DELETE CASCADE,
  password_hash text NOT NULL,           -- Argon2id, parameter di ADR R0
  password_updated_at timestamptz NOT NULL,
  failed_attempt_count smallint NOT NULL DEFAULT 0 CK (failed_attempt_count >= 0),
  locked_until timestamptz NULL,
  created_at, updated_at
)

mfa_recovery_codes(
  id uuid PK,
  user_id uuid NOT NULL FK→ users(id) ON DELETE CASCADE,
  code_hash text NOT NULL,               -- Argon2id; plaintext tidak pernah disimpan
  batch_id uuid NOT NULL,                -- 10 kode per enrolment berbagi batch
  used_at timestamptz NULL,
  created_at,
  UQ (user_id, code_hash)
)
-- Append-only kecuali `used_at`. Tidak ada `updated_at` (9.1: larangan soft delete
-- pada artefak keamanan; satu-satunya mutasi adalah penandaan pemakaian).

sessions(
  id uuid PK,
  user_id uuid NOT NULL FK→ users(id) ON DELETE CASCADE,
  audience text NOT NULL CK (audience IN ('STAFF','CUSTOMER','PLATFORM')),
  tenant_id uuid NULL,
  company_id uuid NULL,
  storefront_id uuid NULL,
  token_hash text NOT NULL UQ,           -- SHA-256 dari token opaque; token asli hanya di cookie
  csrf_secret_hash text NOT NULL,
  mfa_satisfied boolean NOT NULL DEFAULT false,
  issued_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz NULL,
  revoked_reason text NULL,
  ip_hash text NULL,
  user_agent_hash text NULL,
  created_at, updated_at,
  FK (tenant_id, company_id) → companies(tenant_id, id),
  FK (tenant_id, company_id, storefront_id) → storefronts(tenant_id, company_id, id),
  CK (audience <> 'PLATFORM' OR (tenant_id IS NULL AND company_id IS NULL AND storefront_id IS NULL)),
  CK (audience <> 'CUSTOMER' OR (tenant_id IS NOT NULL AND company_id IS NOT NULL AND storefront_id IS NOT NULL)),
  CK (audience <> 'STAFF' OR tenant_id IS NOT NULL)
)
```

`audience` adalah kolom, bukan tiga tabel. Alasannya: rotasi, pencabutan, dan audit session punya satu jalur kode; pemisahan cookie/audiens ditegakkan di lapisan transport (nama cookie + `aud` claim) dan oleh tiga `CHECK` di atas. Keputusan ini **dikunci di ADR-028**.

```text
tenant_memberships(
  id uuid PK,
  tenant_id uuid NOT NULL FK→ tenants(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL FK→ users(id) ON DELETE RESTRICT,
  status text NOT NULL CK (status IN ('INVITED','ACTIVE','SUSPENDED','REMOVED')) DEFAULT 'INVITED',
  created_at, updated_at,
  UQ (tenant_id, user_id)
)

company_memberships(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  user_id uuid NOT NULL FK→ users(id) ON DELETE RESTRICT,
  status text NOT NULL CK (status IN ('INVITED','ACTIVE','SUSPENDED','REMOVED')) DEFAULT 'INVITED',
  created_at, updated_at,
  FK (tenant_id, company_id) → companies(tenant_id, id) ON DELETE CASCADE,
  UQ (tenant_id, company_id, user_id)
)
-- Tidak ada FK langsung company_memberships → tenant_memberships. Keanggotaan company
-- TIDAK otomatis menjadi keanggotaan tenant; service wajib memeriksa keduanya
-- (3.1.2.2). Menyatukannya lewat FK akan membuat pencabutan tenant tidak konsisten.

roles(
  id uuid PK,
  tenant_id uuid NOT NULL FK→ tenants(id) ON DELETE CASCADE,
  key text NOT NULL,                     -- 'OWNER','TENANT_ADMIN','FINANCE',...
  name text NOT NULL,
  is_template boolean NOT NULL DEFAULT false,
  is_system boolean NOT NULL DEFAULT false,   -- template tidak boleh dihapus
  created_at, updated_at,
  UQ (tenant_id, key)
)
-- Tenant-scoped. Role platform ada di `platform_roles` (FR-020).

role_permissions(
  id uuid PK,
  tenant_id uuid NOT NULL,
  role_id uuid NOT NULL FK→ roles(id) ON DELETE CASCADE,
  permission_key text NOT NULL,          -- katalog di 05-matriks-permission.md
  scope text NOT NULL CK (scope IN ('TENANT','COMPANY','BRANCH','WAREHOUSE','OWN_RECORD')),
  created_at, updated_at,
  FK (tenant_id, role_id) → roles(tenant_id, id),
  FK permission_key → permissions(key) ON DELETE RESTRICT,
  UQ (role_id, permission_key, scope)
)

role_assignments(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NULL,
  user_id uuid NOT NULL FK→ users(id) ON DELETE RESTRICT,
  role_id uuid NOT NULL,
  scope_type text NOT NULL CK (scope_type IN ('TENANT','COMPANY','BRANCH','WAREHOUSE')),
  branch_id uuid NULL,                   -- terisi HANYA bila scope_type='BRANCH'
  warehouse_id uuid NULL,                -- terisi HANYA bila scope_type='WAREHOUSE' (FK menyusul di R1a)
  granted_by uuid NULL FK→ users(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz NULL,
  created_at, updated_at,
  FK (tenant_id, role_id) → roles(tenant_id, id),
  FK (tenant_id, company_id) → companies(tenant_id, id),
  FK (tenant_id, company_id, branch_id) → branches(tenant_id, company_id, id),
  CK (scope_type <> 'TENANT' OR company_id IS NULL),
  CK (scope_type IN ('TENANT','COMPANY') OR company_id IS NOT NULL),
  CK ((scope_type = 'BRANCH') = (branch_id IS NOT NULL)),
  CK ((scope_type = 'WAREHOUSE') = (warehouse_id IS NOT NULL))
)
-- M3: `scope_id` tunggal DIGANTI `branch_id` + `warehouse_id`. Satu kolom tidak bisa
-- ber-FK ke dua tabel, dan FK bersyarat tidak ada di PostgreSQL. Dua kolom + dua CHECK
-- membuat scope BRANCH benar-benar terikat ke `branches` (bukan menggantung), sementara
-- scope WAREHOUSE menunggu tabel `warehouses` di R1a — dan itu dinyatakan, bukan disembunyikan.
--
-- B1: UQ aktif TIDAK bisa ditulis di Drizzle — index-nya partial DAN butuh NULLS NOT DISTINCT.
-- Wajib SQL mentah di migration 0001 (lihat 09-sql-mentah-migration-0001.md):
--   CREATE UNIQUE INDEX role_assignments_active_uq
--     ON role_assignments (tenant_id, company_id, user_id, role_id, scope_type, branch_id, warehouse_id)
--     NULLS NOT DISTINCT WHERE revoked_at IS NULL;
```

### 4.4 Organisasi

```text
companies(
  id uuid PK,
  tenant_id uuid NOT NULL FK→ tenants(id) ON DELETE RESTRICT,
  legal_name text NOT NULL,
  display_name text NOT NULL,
  registration_no text NULL,
  tax_id text NULL,
  base_currency char(3) NOT NULL DEFAULT 'IDR' CK (base_currency = 'IDR'),   -- OD-03
  timezone text NOT NULL DEFAULT 'Asia/Jakarta',
  fiscal_year_start_month smallint NOT NULL DEFAULT 1 CK (fiscal_year_start_month BETWEEN 1 AND 12),
  fiscal_year_locked_at timestamptz NULL,   -- dikunci setelah ada posting (3.1.15.7)
  cut_over_date date NULL,
  status text NOT NULL CK (status IN ('PROVISIONING','ACTIVE','SUSPENDED','CLOSED')) DEFAULT 'PROVISIONING',
  created_at, updated_at,
  UQ (tenant_id, id),                       -- ← kunci semua FK komposit
  UQ (tenant_id, legal_name)
)

branches(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  status text NOT NULL CK (status IN ('ACTIVE','INACTIVE')) DEFAULT 'ACTIVE',
  created_at, updated_at,
  FK (tenant_id, company_id) → companies(tenant_id, id) ON DELETE CASCADE,
  UQ (tenant_id, company_id, id),
  UQ (tenant_id, company_id, code)
)

channels(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  code text NOT NULL CK (code IN ('WEBSITE','MARKETPLACE','MANUAL')),
  name text NOT NULL,
  status text NOT NULL CK (status IN ('ACTIVE','INACTIVE')) DEFAULT 'ACTIVE',
  created_at, updated_at,
  FK (tenant_id, company_id) → companies(tenant_id, id) ON DELETE CASCADE,
  UQ (tenant_id, company_id, id),
  UQ (tenant_id, company_id, code)
)

storefronts(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  name text NOT NULL,
  status text NOT NULL CK (status IN ('ACTIVE','DISABLED')) DEFAULT 'ACTIVE',
  created_at, updated_at,
  FK (tenant_id, company_id) → companies(tenant_id, id) ON DELETE CASCADE,
  FK (tenant_id, company_id, channel_id) → channels(tenant_id, company_id, id),
  UQ (tenant_id, company_id, id)
)
-- Satu storefront = satu company + satu channel WEBSITE (3.1.3.1). Batasan
-- "channel harus WEBSITE" ditegakkan service, bukan CHECK, karena butuh join.

module_settings(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NULL,
  module_key text NOT NULL FK→ module_definitions(module_key),
  state text NOT NULL CK (state IN ('ACTIVE','DISABLED')) DEFAULT 'DISABLED',
  config jsonb NOT NULL DEFAULT '{}',
  updated_by uuid NULL FK→ users(id),
  created_at, updated_at,
  FK (tenant_id, company_id) → companies(tenant_id, id),
  UQ (tenant_id, company_id, module_key) NULLS NOT DISTINCT,
  CK (company_id IS NOT NULL OR module_key IN (SELECT module_key FROM module_definitions WHERE scope IN ('PLATFORM','TENANT')))
)
-- CATATAN: CHECK dengan subquery tidak valid di PostgreSQL. Diganti trigger
-- `module_settings_scope_guard` (lihat §6). Ditulis di sini sebagai niat kontrak.

config_parameters(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NULL,
  storefront_id uuid NULL,
  parameter_key text NOT NULL FK→ config_parameter_definitions(parameter_key),
  value jsonb NOT NULL,
  updated_by uuid NULL FK→ users(id),
  version bigint NOT NULL DEFAULT 1,
  created_at, updated_at,
  FK (tenant_id, company_id) → companies(tenant_id, id),
  FK (tenant_id, company_id, storefront_id) → storefronts(tenant_id, company_id, id),
  UQ (tenant_id, company_id, storefront_id, parameter_key) NULLS NOT DISTINCT
)

document_sequences(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  doc_type text NOT NULL,                -- 'ORDER','JOURNAL','INVOICE','TRANSFER',...
  period_key text NOT NULL,              -- 'YYYY-MM' atau 'ALL'
  prefix text NOT NULL DEFAULT '',
  next_value bigint NOT NULL DEFAULT 1 CK (next_value >= 1),
  padding smallint NOT NULL DEFAULT 6 CK (padding BETWEEN 1 AND 12),
  version bigint NOT NULL DEFAULT 0,
  created_at, updated_at,
  FK (tenant_id, company_id) → companies(tenant_id, id) ON DELETE CASCADE,
  UQ (tenant_id, company_id, doc_type, period_key)
)
```

**Bentuk nomor dokumen:** `prefix || lpad(next_value::text, padding, '0')`, dialokasikan dengan `UPDATE document_sequences SET next_value = next_value + 1, version = version + 1 WHERE … RETURNING next_value - 1` di dalam transaksi pembuat dokumen. Nomor yang terpakai boleh berlubang bila transaksi rollback — **tidak ada jaminan tanpa lubang**, dan itu disengaja: mengejar tanpa-lubang memaksa lock lintas transaksi dan membuat satu kegagalan memblokir seluruh penomoran. Nomor faktur pajak resmi berasal dari DJP, bukan dari tabel ini. Dikunci di ADR-035.

### 4.5 Infrastruktur

```text
outbox_events(
  id uuid PK,                            -- = event_id pada envelope 7.7.1
  tenant_id uuid NOT NULL,
  company_id uuid NULL,
  event_type text NOT NULL,
  event_version smallint NOT NULL DEFAULT 1 CK (event_version >= 1),
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  payload jsonb NOT NULL,
  headers jsonb NOT NULL DEFAULT '{}',   -- correlation_id, causation_id, source_type, source_id
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz NULL,
  attempt_count smallint NOT NULL DEFAULT 0 CK (attempt_count >= 0),
  next_attempt_at timestamptz NULL,
  status text NOT NULL CK (status IN ('PENDING','PUBLISHED','FAILED','DEAD_LETTER')) DEFAULT 'PENDING',
  last_error text NULL,
  FK (tenant_id, company_id) → companies(tenant_id, id),
  CK (recorded_at >= occurred_at)        -- E-07, ADR-0040 §4
)
-- Append-only untuk kolom domain; hanya kolom pengiriman yang boleh berubah.
-- Index: (status, next_attempt_at) WHERE status IN ('PENDING','FAILED');
--        (tenant_id, company_id, occurred_at); (aggregate_type, aggregate_id).

inbox_processed_events(
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
)
-- Dedupe at-least-once. PK komposit = idempotensi consumer tanpa tabel tambahan.

idempotency_records(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NULL,
  operation text NOT NULL,               -- nama procedure, mis. 'payment.recordReceipt'
  idempotency_key uuid NOT NULL,
  request_hash text NOT NULL,            -- SHA-256 dari payload kanonis
  status text NOT NULL CK (status IN ('IN_PROGRESS','COMPLETED','FAILED')) DEFAULT 'IN_PROGRESS',
  response_status smallint NULL,
  response_body jsonb NULL,
  resource_type text NULL,
  resource_id uuid NULL,
  locked_until timestamptz NULL,
  expires_at timestamptz NOT NULL,
  created_at, updated_at,
  FK (tenant_id, company_id) → companies(tenant_id, id),
  UQ (tenant_id, operation, idempotency_key)
)
-- Index: (expires_at) untuk job pembersihan.

audit_logs(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NULL,
  actor_type text NOT NULL CK (actor_type IN ('USER','SYSTEM','PLATFORM_OPERATOR','CUSTOMER')),
  actor_id uuid NULL,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id uuid NULL,
  before_snapshot jsonb NULL,
  after_snapshot jsonb NULL,
  flags text[] NOT NULL DEFAULT '{}',    -- SELF_APPROVED, SUPPORT_GRANT, BREAK_GLASS,...
  ip_hash text NULL,
  user_agent_hash text NULL,
  correlation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FK (tenant_id, company_id) → companies(tenant_id, id)
)
-- Append-only (trigger). Tanpa updated_at.

job_runs(
  id uuid PK,
  tenant_id uuid NULL,
  company_id uuid NULL,
  job_name text NOT NULL,
  job_key text NOT NULL,                 -- kunci idempotensi job terjadwal
  status text NOT NULL CK (status IN ('RUNNING','SUCCEEDED','FAILED','SKIPPED')) DEFAULT 'RUNNING',
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz NULL,
  attempt smallint NOT NULL DEFAULT 1,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at, updated_at,
  FK (tenant_id, company_id) → companies(tenant_id, id),
  FK tenant_id → tenants(id),
  UQ (tenant_id, job_name, job_key) NULLS NOT DISTINCT
)
```

## 5. Register FK komposit

Ini daftar yang **wajib** lulus schema lint (9.8). Setiap baris adalah satu assertion yang bisa diuji.

| Tabel anak | Kolom FK | Tabel induk | Target |
|---|---|---|---|
| `tenant_entitlements` | `tenant_id` | `tenants` | `(id)` — tenant-scoped, bukan company-scoped |
| `companies` | `tenant_id` | `tenants` | `(id)` |
| `tenant_memberships` | `tenant_id` | `tenants` | `(id)` |
| `roles` | `tenant_id` | `tenants` | `(id)` |
| `role_permissions` | `(tenant_id, role_id)` | `roles` | `(tenant_id, id)` |
| `role_assignments` | `(tenant_id, role_id)` | `roles` | `(tenant_id, id)` |
| `role_assignments` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `company_memberships` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `branches` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `channels` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `storefronts` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `storefronts` | `(tenant_id, company_id, channel_id)` | `channels` | `(tenant_id, company_id, id)` |
| `storefront_domains` | `(tenant_id, company_id, storefront_id)` | `storefronts` | `(tenant_id, company_id, id)` |
| `module_settings` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `config_parameters` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `config_parameters` | `(tenant_id, company_id, storefront_id)` | `storefronts` | `(tenant_id, company_id, id)` |
| `document_sequences` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `sessions` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `sessions` | `(tenant_id, company_id, storefront_id)` | `storefronts` | `(tenant_id, company_id, id)` |
| `outbox_events` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `idempotency_records` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `audit_logs` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `role_assignments` | `(tenant_id, company_id, branch_id)` | `branches` | `(tenant_id, company_id, id)` |
| `role_permissions` | `permission_key` | `permissions` | `(key)` |
| `job_runs` | `(tenant_id, company_id)` | `companies` | `(tenant_id, id)` |
| `job_runs` | `tenant_id` | `tenants` | `(id)` |
| `inbox_processed_events` | `tenant_id` | `tenants` | `(id)` |

**Celah yang ditutup (ADR-0040 §3), bukan diabaikan:** FK komposit dengan `company_id` nullable memakai semantik `MATCH SIMPLE` — bila `company_id IS NULL`, PostgreSQL **tidak memeriksa FK sama sekali**. Artinya baris `module_settings`/`config_parameters`/`sessions`/`outbox_events`/`audit_logs` dengan `tenant_id` terisi dan `company_id` NULL lolos tanpa validasi tenant. Mitigasi berlapis:

1. `tenant_id` tetap `NOT NULL` dan RLS tetap memfilter per tenant — isolasi tenant tidak bergantung pada FK ini.
2. **FK terpisah `tenant_id → tenants(id)` wajib** pada kelima tabel itu (ADR-0040 §3; DDL di `09-sql-mentah-migration-0001.md` §7.1). Ini yang benar-benar menutup celah, bukan sekadar mitigasi.
3. Schema lint aturan **L-4** memverifikasi FK terpisah itu ada — dan gagal bila tidak.

## 6. Trigger wajib R0

| Trigger | Tabel | Aturan |
|---|---|---|
| `*_append_only` | `audit_logs` (semua kolom), `mfa_recovery_codes` (semua kolom kecuali `used_at`), `outbox_events` (kolom domain) | Tolak `UPDATE`/`DELETE` pada kolom yang dilindungi |
| `role_permissions_platform_guard` | `role_permissions` | Tolak `permission_key` yang `permissions.is_platform_only = true` — FR-020 ditegakkan data, bukan konvensi |
| `module_settings_scope_guard` | `module_settings` | `company_id IS NULL` hanya sah bila `module_definitions.scope IN ('PLATFORM','TENANT')` |
| `config_parameters_scope_guard` | `config_parameters` | Nullability `company_id`/`storefront_id` harus cocok dengan `config_parameter_definitions.scope` |
| `companies_fiscal_year_lock` | `companies` | Tolak perubahan `fiscal_year_start_month` bila `fiscal_year_locked_at IS NOT NULL` |
| `storefront_domains_primary_guard` | `storefront_domains` | Hanya satu `is_primary` per storefront (dijaga partial unique index; trigger hanya untuk pesan error yang jelas) |

## 7. RLS

RLS aktif pada **semua tabel yang punya `tenant_id`** (defense-in-depth, 7.6). Tabel platform murni (`plans`, `tenants`, `platform_roles`, `module_definitions`, `config_parameter_definitions`, `permissions`, `users`) tidak memakai RLS tenant; aksesnya dijaga role database + procedure.

**Kolom append-only `outbox_events` yang dilindungi trigger** (enumerasi eksplisit, m4): `id`, `tenant_id`, `company_id`, `event_type`, `event_version`, `aggregate_type`, `aggregate_id`, `payload`, `headers`, `occurred_at`, `recorded_at`. Kolom pengiriman yang **boleh** berubah: `published_at`, `attempt_count`, `next_attempt_at`, `status`, `last_error`. Tanpa enumerasi ini, "kolom domain" adalah frasa yang tidak bisa diuji.

Variabel sesi yang di-set per transaksi:

```sql
SET LOCAL app.tenant_id  = '<uuid>';
SET LOCAL app.company_id = '<uuid>';   -- NULL bila konteks tenant-level
SET LOCAL app.actor_id   = '<uuid>';
SET LOCAL app.audience   = 'STAFF';    -- STAFF | CUSTOMER | PLATFORM
```

Pola policy (contoh `companies`). **Perhatikan `nullif(..., '')`** — ini bukan hiasan, lihat catatan di bawah:

```sql
ALTER TABLE companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE companies FORCE ROW LEVEL SECURITY;

CREATE POLICY companies_tenant_isolation ON companies
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
```

Pola untuk tabel company-scoped menambahkan filter company **hanya bila konteks company di-set**:

```sql
CREATE POLICY storefronts_scope ON storefronts
  USING (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND (
      coalesce(nullif(current_setting('app.company_id', true), ''), '') = ''
      OR company_id = nullif(current_setting('app.company_id', true), '')::uuid
    )
  )
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND (
      coalesce(nullif(current_setting('app.company_id', true), ''), '') = ''
      OR company_id = nullif(current_setting('app.company_id', true), '')::uuid
    )
  );
```

`WITH CHECK` WAJIB identik dengan `USING` (DEF-R1A-08, migration `0008`): dengan konteks company di-set, baris company lain dan baris ber-`company_id` NULL ditolak saat ditulis. Gate W-01 (`packages/db/tests/0008_r0_with_check_company.test.mjs`) menolak tabel baru yang menyimpang.

### 7.1 Temuan yang diverifikasi di PostgreSQL 15.20 (bukan asumsi)

Pola naif `current_setting('app.tenant_id', true)::uuid` **gagal** dalam dua keadaan, dan keduanya sudah diuji:

| Keadaan | Perilaku pola naif | Perilaku dengan `nullif` |
|---|---|---|
| `SET LOCAL` sudah berakhir (transaksi baru, pool connection dipakai ulang) | `ERROR: invalid input syntax for type uuid: ""` — **query error, bukan 0 baris** | `NULL::uuid` → predicate `NULL` → **0 baris** (fail-closed) |
| Variabel belum pernah di-set sama sekali | `NULL::uuid` → 0 baris (benar) | 0 baris (benar) |

Kegagalan pertama penting: setelah `SET LOCAL` berakhir, PostgreSQL mengembalikan **string kosong**, bukan NULL. Tanpa `nullif`, setiap query yang lupa membungkus transaksi akan melempar error 500 — bukan kebocoran, tetapi juga bukan perilaku yang diinginkan, dan lebih buruk: developer akan "memperbaikinya" dengan menghapus policy.

**Kesimpulan kontrak:** `nullif(current_setting('app.<var>', true), '')` adalah bentuk wajib. Pola tanpa `nullif` ditolak di review R0-08. Dikunci di ADR-029.

### 7.2 Hasil uji RLS (dijalankan, bukan dirancang)

Diuji pada PostgreSQL 15.20 dengan role non-superuser `app_rw` (superuser melewati RLS, jadi uji dengan superuser tidak membuktikan apa pun):

| Uji | Harapan | Hasil |
|---|---|---|
| Tenant A membaca `companies` | 1 baris (PT A) | ✅ 1 baris |
| Tenant B membaca `companies` | 1 baris (PT B) | ✅ 1 baris |
| Tenant A `INSERT` company milik tenant B | ditolak | ✅ `new row violates row-level security policy` |
| Tenant A + `company_id` PT B membaca `storefronts` | 0 baris | ✅ 0 baris |
| Tenant A + `company_id` PT A membaca `storefronts` | 1 baris | ✅ 1 baris |
| Tanpa `SET LOCAL` membaca `companies` | 0 baris, tanpa error | ✅ 0 baris (setelah `nullif`) |

Keputusan yang dikunci di ADR-029: **`app.company_id` NULL berarti "semua company dalam tenant"**, bukan "tidak ada company". Kontrak ini memilih **"semua company dalam tenant"** untuk konteks tenant-level (dashboard agregasi 3.1.1.3), dan mewajibkan procedure company-scoped selalu men-set `app.company_id`. Alternatif "NULL = tolak semua" lebih aman tetapi mematikan agregasi tenant; lihat DEF-03.

**Batas RLS yang harus jujur disebut:** RLS memfilter baris, bukan kolom, dan tidak tahu tentang membership. Isolasi company (kriteria **[K]** kedua) **tidak** bisa diserahkan ke RLS saja — user dengan `app.tenant_id` benar tetapi tanpa `company_memberships` akan lolos policy. Karena itu pemeriksaan membership wajib di `companyProcedure` (lihat `03-kontrak-trpc.md` §3), dan R0-17 harus menguji keduanya secara terpisah.

### 7.3 Pengecualian yang disengaja: resolver domain pra-autentikasi (B3)

`storefront_domains` punya `tenant_id`, jadi RLS aktif di atasnya. Tetapi resolver domain (host → tenant/company/storefront) berjalan **sebelum** konteks tenant ada — ia justru yang menentukan tenant. Dengan RLS fail-closed, resolver tidak akan menemukan baris apa pun: jalan buntu.

**Keputusan (dikunci di ADR-034):** resolver memakai fungsi `SECURITY DEFINER` khusus, `resolve_storefront_by_host(host text)`, yang:

1. hanya mengembalikan `(tenant_id, company_id, storefront_id, status)` — tidak pernah `SELECT *`;
2. hanya mengembalikan baris dengan `status = 'ACTIVE'` dan storefront/company/tenant yang juga `ACTIVE`;
3. menetapkan `SET search_path = pg_catalog, public` (wajib untuk `SECURITY DEFINER`);
4. `EXECUTE` hanya diberikan ke role aplikasi; `PUBLIC` dicabut;
5. tidak menerima parameter selain `host`, sehingga tidak bisa dipakai untuk membaca tenant lain.

Alternatif yang ditolak: mengecualikan tabel dari RLS (membuka seluruh registry domain ke setiap koneksi) dan role `BYPASSRLS` terpisah (menambah satu jalur koneksi yang bisa lupa di-audit). `SECURITY DEFINER` adalah satu-satunya opsi yang membuka **tepat satu query** dan menutup sisanya.

RLS pada `storefront_domains` **tetap aktif** untuk semua jalur lain (console admin, verifikasi domain harian) — pengecualiannya adalah fungsi itu, bukan tabelnya.

## 8. Index minimum R0

| Tabel | Index | Alasan |
|---|---|---|
| `sessions` | `(user_id, audience) WHERE revoked_at IS NULL` | Daftar sesi aktif, pencabutan |
| `sessions` | `(expires_at) WHERE revoked_at IS NULL` | Job pembersihan |
| `tenant_memberships` | `(user_id) WHERE status = 'ACTIVE'` | Resolusi tenant dari session |
| `company_memberships` | `(user_id, tenant_id) WHERE status = 'ACTIVE'` | Company switcher |
| `role_assignments` | `(user_id, tenant_id) WHERE revoked_at IS NULL` | Perakitan permission |
| `storefront_domains` | `(status)` | Verifikasi harian, resolver |
| `outbox_events` | `(status, next_attempt_at) WHERE status IN ('PENDING','FAILED')` | Relay |
| `idempotency_records` | `(expires_at)` | Pembersihan |
| `audit_logs` | `(tenant_id, created_at DESC)` | `audit.list` |
| `config_parameters` | `(tenant_id, parameter_key)` | Resolusi nilai efektif |

## 9. Invariant yang harus diuji (bukan hanya ditulis)

| ID | Invariant | Uji |
|---|---|---|
| INV-01 | Tidak ada tabel ber-`tenant_id` yang bisa dibaca lintas tenant | R0-17: query langsung sebagai role aplikasi dengan `app.tenant_id` berbeda |
| INV-02 | FK komposit menolak `storefront_domains` yang menunjuk storefront company lain | Insert langsung via SQL, harus gagal di level DB |
| INV-03 | `domain` unik global | Dua tenant mengklaim host sama → gagal |
| INV-04 | Role platform tidak bisa dipakai di `role_assignments` | Tidak ada jalur FK; uji bahwa insert dengan `platform_role_id` gagal |
| INV-05 | `module_settings` menolak `module_key` yang tidak ada di `module_definitions` | Insert langsung |
| INV-06 | `config_parameters` menolak key yang tidak terdaftar | Insert langsung |
| INV-07 | `idempotency_records` unik per `(tenant_id, operation, key)` | Dua insert paralel |
| INV-08 | `audit_logs` menolak `UPDATE`/`DELETE` | Trigger |
| INV-09 | `fiscal_year_start_month` terkunci setelah `fiscal_year_locked_at` diisi | Update langsung |
| INV-10 | `sessions` menolak `audience='PLATFORM'` dengan `tenant_id` terisi | CHECK |
| INV-11 | Dua assignment `TENANT` identik tidak bisa masuk | Insert dua kali `(tenant, NULL, user, role, 'TENANT', NULL, NULL)` → gagal (B1) |
| INV-12 | `role_assignments.branch_id` tidak bisa menunjuk cabang company lain | Insert langsung via SQL → gagal FK komposit (M3) |
| INV-13 | `role_permissions.permission_key` yang tidak terdaftar ditolak | Insert `'ghost.permission'` → gagal FK ke `permissions` (M2) |
| INV-14 | Permission `is_platform_only` tidak bisa masuk role tenant | Insert `platform.tenant.provision` ke `role_permissions` → gagal trigger (M2) |
| INV-15 | Tabel ber-`company_id` nullable menolak `tenant_id` yang tidak ada, walaupun `company_id` NULL | Insert `module_settings` / `config_parameters` / `sessions` / `outbox_events` / `audit_logs` dengan `tenant_id` acak + `company_id` NULL → **gagal FK `<t>_tenant_fk` (23503)**, bukan diterima. Ditegakkan per ADR-0040 §3; DDL di `09-sql-mentah-migration-0001.md` §7.1 |

## 10. Ambiguitas yang ditemukan (bukan ditebak)

| ID | Temuan | Dampak | Usulan |
|---|---|---|---|
| DEF-01 | 17.3 menuntut provisioning idempotent membentuk COA, periode, mapping, warehouse `IN_TRANSIT`, storefront — tetapi tabel COA/periode/mapping/warehouse baru ada di R1a | Kriteria selesai R0-15 tidak bisa dibuktikan penuh di R0 | Pecah kriteria: R0 membuktikan idempotensi pada artefak yang tabelnya ada; sisanya menjadi kriteria R1a. Perlu keputusan PM |
| DEF-02 | 3.1.2.1 menyebut "cookie dan audiens berbeda" tetapi tidak menetapkan apakah itu tiga tabel session atau satu tabel ber-`audience` | Menentukan bentuk `sessions` dan middleware auth | Kontrak memilih satu tabel + `audience`; **dikunci di ADR-028** |
| DEF-03 | 7.6 mewajibkan `SET LOCAL` tetapi tidak menetapkan arti `app.company_id` NULL | Menentukan apakah agregasi tenant mungkin | Kontrak memilih "NULL = semua company dalam tenant"; **dikunci di ADR-029** |
| DEF-04 | 9.4 menulis `module_settings.company_id NULL` tanpa aturan modul mana yang boleh tenant-level | Bisa menghasilkan modul company aktif di level tenant | Kontrak menambah `module_definitions.scope` + trigger; perlu konfirmasi bahwa daftar scope di 3.1.1.7 memang seluruhnya company |
| DEF-05 | Tidak ada definisi apakah nomor dokumen harus tanpa lubang | Menentukan strategi alokasi sequence | Kontrak memilih "boleh berlubang"; **dikunci di ADR-035** |
| DEF-06 | 9.1 mewajibkan `created_by` pada tabel transaksi, tetapi `outbox_events`/`audit_logs` memakai `actor_id`/`headers` | Konsistensi lint | Kontrak memakai `actor_id` untuk audit dan `headers.source_id` untuk outbox; lint harus punya allowlist |
