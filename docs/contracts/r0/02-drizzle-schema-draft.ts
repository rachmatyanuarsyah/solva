/**
 * DRAFT KONTRAK — R0-01 · Principal Architect
 * ============================================================================
 * Bukan kode produksi. File ini TIDAK di-import oleh build mana pun.
 * Tujuan: mengunci bentuk schema R0 (tipe, constraint, FK komposit, index)
 * sebelum R0-06 menuliskannya sebagai migration `0001`.
 *
 * Pemilik implementasi: Backend / Data Engineer (packages/db).
 * Bila draft ini dan migration berbeda, yang menang adalah ERD
 * (01-erd-fisik-r0.md) + ADR R0-02, dan perbedaannya harus dijelaskan di PR.
 *
 * Konvensi yang dipakai (9.1):
 *  - PK uuid v7 dibuat aplikasi (`uuidv7()`), bukan default DB.
 *  - uang NUMERIC(19,4) · unit cost NUMERIC(24,8) · qty NUMERIC(20,6) · rate NUMERIC(12,8)
 *  - numeric() di Drizzle dipetakan ke string; jangan pernah parse ke number.
 *  - status TEXT + CHECK, bukan pgEnum.
 *  - timestamptz untuk waktu, date untuk tanggal bisnis.
 * ============================================================================
 */

import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  char,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/* ---------------------------------------------------------------------------
 * Helper kolom
 * ------------------------------------------------------------------------- */

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

/** Uang: NUMERIC(19,4). */
const money = (name: string) => numeric(name, { precision: 19, scale: 4 });
/** Unit / average cost: NUMERIC(24,8). */
const unitCost = (name: string) => numeric(name, { precision: 24, scale: 8 });
/** Quantity: NUMERIC(20,6). */
const quantity = (name: string) => numeric(name, { precision: 20, scale: 6 });
/** Rate: NUMERIC(12,8). */
const rate = (name: string) => numeric(name, { precision: 12, scale: 8 });

/* ===========================================================================
 * 1. PLATFORM
 * ========================================================================= */

export const plans = pgTable(
  'plans',
  {
    id: uuid('id').primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull().default('ACTIVE'),
    limits: jsonb('limits').notNull().default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('plans_code_uq').on(t.code),
    check('plans_status_ck', sql`${t.status} IN ('ACTIVE','RETIRED')`),
  ],
);

export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').primaryKey(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'restrict' }),
    status: text('status').notNull().default('PROVISIONING'),
    deploymentMode: text('deployment_mode').notNull().default('SAAS_SHARED'),
    provisionedAt: timestamp('provisioned_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('tenants_slug_uq').on(t.slug),
    check(
      'tenants_status_ck',
      sql`${t.status} IN ('PROVISIONING','ACTIVE','SUSPENDED','OFFBOARDING','CLOSED')`,
    ),
    check(
      'tenants_deployment_mode_ck',
      sql`${t.deploymentMode} IN ('SAAS_SHARED','SAAS_DEDICATED','SELF_HOSTED')`,
    ),
    check('tenants_slug_format_ck', sql`${t.slug} ~ '^[a-z0-9]([a-z0-9-]{1,38}[a-z0-9])$'`),
  ],
);

export const tenantEntitlements = pgTable(
  'tenant_entitlements',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    key: text('key').notNull(),
    value: jsonb('value').notNull(),
    source: text('source').notNull().default('PLAN'),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull().defaultNow(),
    effectiveTo: timestamp('effective_to', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('tenant_entitlements_uq').on(t.tenantId, t.key, t.effectiveFrom),
    check('tenant_entitlements_source_ck', sql`${t.source} IN ('PLAN','OVERRIDE')`),
  ],
);

/**
 * Role platform SENGAJA di tabel terpisah dari `roles` (FR-020).
 * Tidak ada jalur FK yang memungkinkan role platform dipakai di konteks tenant.
 */
export const platformRoles = pgTable(
  'platform_roles',
  {
    id: uuid('id').primaryKey(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('platform_roles_key_uq').on(t.key),
    check(
      'platform_roles_key_ck',
      sql`${t.key} IN ('PLATFORM_SUPER_ADMIN','PLATFORM_SUPPORT','PLATFORM_BILLING')`,
    ),
  ],
);

export const platformRoleAssignments = pgTable(
  'platform_role_assignments',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull(),
    platformRoleId: uuid('platform_role_id')
      .notNull()
      .references(() => platformRoles.id, { onDelete: 'restrict' }),
    grantedBy: uuid('granted_by'),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // FK ke users ditambahkan setelah `users` dideklarasikan (lihat bagian 3).
    uniqueIndex('platform_role_assignments_active_uq')
      .on(t.userId, t.platformRoleId)
      .where(sql`${t.revokedAt} IS NULL`),
  ],
);

/** Registry kode modul (3.1.1.7). `module_settings.module_key` ber-FK ke sini. */
export const moduleDefinitions = pgTable(
  'module_definitions',
  {
    id: uuid('id').primaryKey(),
    moduleKey: text('module_key').notNull(),
    scope: text('scope').notNull(),
    defaultState: text('default_state').notNull(),
    availableFrom: text('available_from').notNull(),
    isDisableable: boolean('is_disableable').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('module_definitions_key_uq').on(t.moduleKey),
    check('module_definitions_scope_ck', sql`${t.scope} IN ('PLATFORM','TENANT','COMPANY')`),
    check('module_definitions_default_state_ck', sql`${t.defaultState} IN ('ACTIVE','DISABLED')`),
  ],
);

/** Registry parameter (Bagian 3.3). Parameter tak terdaftar tidak bisa dikonfigurasi. */
export const configParameterDefinitions = pgTable(
  'config_parameter_definitions',
  {
    id: uuid('id').primaryKey(),
    parameterKey: text('parameter_key').notNull(),
    scope: text('scope').notNull(),
    valueType: text('value_type').notNull(),
    defaultValue: jsonb('default_value').notNull(),
    validation: jsonb('validation').notNull().default(sql`'{}'::jsonb`),
    availableFrom: text('available_from').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('config_parameter_definitions_key_uq').on(t.parameterKey),
    check(
      'config_parameter_definitions_scope_ck',
      sql`${t.scope} IN ('PLATFORM','TENANT','COMPANY','STOREFRONT')`,
    ),
    check(
      'config_parameter_definitions_value_type_ck',
      sql`${t.valueType} IN ('BOOLEAN','INTEGER','DECIMAL','STRING','ENUM','JSON')`,
    ),
  ],
);

/**
 * Registry permission (M2). Katalog permission adalah DATA, bukan dokumen.
 * `role_permissions.permission_key` ber-FK ke sini, sehingga key yang salah ketik
 * ditolak database — pola yang sama dengan `module_definitions` dan
 * `config_parameter_definitions`.
 *
 * `is_platform_only = true` menutup jalur "permission platform dipakai di role tenant"
 * secara struktural (trigger `role_permissions_platform_guard`), bukan lewat lint.
 */
export const permissions = pgTable(
  'permissions',
  {
    id: uuid('id').primaryKey(),
    key: text('key').notNull(),
    category: text('category').notNull(),
    description: text('description').notNull(),
    availableFrom: text('available_from').notNull(),
    isPlatformOnly: boolean('is_platform_only').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [unique('permissions_key_uq').on(t.key)],
);

/* ===========================================================================
 * 2. IDENTITY — global
 * ========================================================================= */

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey(),
    emailNormalized: text('email_normalized').notNull(),
    displayName: text('display_name').notNull(),
    status: text('status').notNull().default('INVITED'),
    mfaEnrolledAt: timestamp('mfa_enrolled_at', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('users_email_uq').on(t.emailNormalized),
    check('users_status_ck', sql`${t.status} IN ('INVITED','ACTIVE','DISABLED')`),
    check('users_email_lower_ck', sql`${t.emailNormalized} = lower(${t.emailNormalized})`),
  ],
);

export const userCredentials = pgTable(
  'user_credentials',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    passwordHash: text('password_hash').notNull(),
    passwordUpdatedAt: timestamp('password_updated_at', { withTimezone: true }).notNull(),
    failedAttemptCount: smallint('failed_attempt_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check('user_credentials_failed_ck', sql`${t.failedAttemptCount} >= 0`)],
);

/**
 * 10 recovery code per enrolment, di-hash. Append-only kecuali `used_at`.
 * Tidak ada `updated_at` — satu-satunya mutasi adalah penandaan pemakaian.
 */
export const mfaRecoveryCodes = pgTable(
  'mfa_recovery_codes',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    batchId: uuid('batch_id').notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('mfa_recovery_codes_uq').on(t.userId, t.codeHash),
    index('mfa_recovery_codes_batch_idx').on(t.userId, t.batchId),
  ],
);

/* ===========================================================================
 * 3. ORGANISASI — companies dulu, karena semua FK komposit menunjuk ke sini
 * ========================================================================= */

export const companies = pgTable(
  'companies',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    legalName: text('legal_name').notNull(),
    displayName: text('display_name').notNull(),
    registrationNo: text('registration_no'),
    taxId: text('tax_id'),
    baseCurrency: char('base_currency', { length: 3 }).notNull().default('IDR'),
    timezone: text('timezone').notNull().default('Asia/Jakarta'),
    fiscalYearStartMonth: smallint('fiscal_year_start_month').notNull().default(1),
    fiscalYearLockedAt: timestamp('fiscal_year_locked_at', { withTimezone: true }),
    cutOverDate: date('cut_over_date'),
    status: text('status').notNull().default('PROVISIONING'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // KUNCI semua FK komposit: (tenant_id, id) harus unik.
    unique('companies_tenant_id_uq').on(t.tenantId, t.id),
    unique('companies_legal_name_uq').on(t.tenantId, t.legalName),
    check(
      'companies_status_ck',
      sql`${t.status} IN ('PROVISIONING','ACTIVE','SUSPENDED','CLOSED')`,
    ),
    check(
      'companies_fiscal_month_ck',
      sql`${t.fiscalYearStartMonth} BETWEEN 1 AND 12`,
    ),
    check('companies_currency_ck', sql`${t.baseCurrency} = 'IDR'`),
  ],
);

export const branches = pgTable(
  'branches',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'branches_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }).onDelete('cascade'),
    unique('branches_tenant_company_id_uq').on(t.tenantId, t.companyId, t.id),
    unique('branches_code_uq').on(t.tenantId, t.companyId, t.code),
    check('branches_status_ck', sql`${t.status} IN ('ACTIVE','INACTIVE')`),
  ],
);

export const channels = pgTable(
  'channels',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'channels_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }).onDelete('cascade'),
    unique('channels_tenant_company_id_uq').on(t.tenantId, t.companyId, t.id),
    unique('channels_code_uq').on(t.tenantId, t.companyId, t.code),
    check('channels_code_ck', sql`${t.code} IN ('WEBSITE','MARKETPLACE','MANUAL')`),
    check('channels_status_ck', sql`${t.status} IN ('ACTIVE','INACTIVE')`),
  ],
);

export const storefronts = pgTable(
  'storefronts',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id').notNull(),
    channelId: uuid('channel_id').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'storefronts_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'storefronts_channel_fk',
      columns: [t.tenantId, t.companyId, t.channelId],
      foreignColumns: [channels.tenantId, channels.companyId, channels.id],
    }),
    unique('storefronts_tenant_company_id_uq').on(t.tenantId, t.companyId, t.id),
    check('storefronts_status_ck', sql`${t.status} IN ('ACTIVE','DISABLED')`),
  ],
);

/**
 * Registry domain — platform-scoped, tetapi FK-nya komposit ke `storefronts`.
 * `domain` unik GLOBAL: dua tenant tidak boleh mengklaim host yang sama (RK-06).
 */
export const storefrontDomains = pgTable(
  'storefront_domains',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id').notNull(),
    storefrontId: uuid('storefront_id').notNull(),
    domain: text('domain').notNull(),
    domainType: text('domain_type').notNull(),
    status: text('status').notNull().default('PENDING_VERIFICATION'),
    isPrimary: boolean('is_primary').notNull().default(false),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
    consecutiveVerificationFailures: smallint('consecutive_verification_failures')
      .notNull()
      .default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'storefront_domains_storefront_fk',
      columns: [t.tenantId, t.companyId, t.storefrontId],
      foreignColumns: [storefronts.tenantId, storefronts.companyId, storefronts.id],
    }).onDelete('cascade'),
    unique('storefront_domains_domain_uq').on(t.domain),
    uniqueIndex('storefront_domains_primary_uq')
      .on(t.storefrontId)
      .where(sql`${t.isPrimary} = true`),
    index('storefront_domains_status_idx').on(t.status),
    check(
      'storefront_domains_type_ck',
      sql`${t.domainType} IN ('PLATFORM_SUBDOMAIN','CUSTOM')`,
    ),
    check(
      'storefront_domains_status_ck',
      sql`${t.status} IN ('PENDING_VERIFICATION','VERIFIED','ACTIVE','FAILED','DISABLED')`,
    ),
    check('storefront_domains_lower_ck', sql`${t.domain} = lower(${t.domain})`),
    check(
      'storefront_domains_active_ck',
      sql`${t.status} <> 'ACTIVE' OR ${t.activatedAt} IS NOT NULL`,
    ),
    check(
      'storefront_domains_verified_ck',
      sql`${t.status} <> 'VERIFIED' OR ${t.verifiedAt} IS NOT NULL`,
    ),
    check(
      'storefront_domains_failures_ck',
      sql`${t.consecutiveVerificationFailures} >= 0`,
    ),
  ],
);

/* ===========================================================================
 * 4. IDENTITY — tenant / company
 * ========================================================================= */

export const tenantMemberships = pgTable(
  'tenant_memberships',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    status: text('status').notNull().default('INVITED'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('tenant_memberships_uq').on(t.tenantId, t.userId),
    index('tenant_memberships_user_active_idx')
      .on(t.userId)
      .where(sql`${t.status} = 'ACTIVE'`),
    check(
      'tenant_memberships_status_ck',
      sql`${t.status} IN ('INVITED','ACTIVE','SUSPENDED','REMOVED')`,
    ),
  ],
);

/**
 * Keanggotaan company TIDAK otomatis menjadi keanggotaan tenant.
 * Service wajib memeriksa keduanya (3.1.2.2) — karena itu tidak ada FK
 * company_memberships → tenant_memberships.
 */
export const companyMemberships = pgTable(
  'company_memberships',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    status: text('status').notNull().default('INVITED'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'company_memberships_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }).onDelete('cascade'),
    unique('company_memberships_uq').on(t.tenantId, t.companyId, t.userId),
    index('company_memberships_user_idx')
      .on(t.userId, t.tenantId)
      .where(sql`${t.status} = 'ACTIVE'`),
    check(
      'company_memberships_status_ck',
      sql`${t.status} IN ('INVITED','ACTIVE','SUSPENDED','REMOVED')`,
    ),
  ],
);

export const roles = pgTable(
  'roles',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    name: text('name').notNull(),
    isTemplate: boolean('is_template').notNull().default(false),
    isSystem: boolean('is_system').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('roles_tenant_key_uq').on(t.tenantId, t.key),
    unique('roles_tenant_id_uq').on(t.tenantId, t.id),
  ],
);

export const rolePermissions = pgTable(
  'role_permissions',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    roleId: uuid('role_id').notNull(),
    permissionKey: text('permission_key')
      .notNull()
      .references(() => permissions.key, { onDelete: 'restrict' }),
    scope: text('scope').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'role_permissions_role_fk',
      columns: [t.tenantId, t.roleId],
      foreignColumns: [roles.tenantId, roles.id],
    }).onDelete('cascade'),
    unique('role_permissions_uq').on(t.roleId, t.permissionKey, t.scope),
    check(
      'role_permissions_scope_ck',
      sql`${t.scope} IN ('TENANT','COMPANY','BRANCH','WAREHOUSE','OWN_RECORD')`,
    ),
  ],
);

export const roleAssignments = pgTable(
  'role_assignments',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id'),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    roleId: uuid('role_id').notNull(),
    scopeType: text('scope_type').notNull(),
    branchId: uuid('branch_id'),
    warehouseId: uuid('warehouse_id'),
    grantedBy: uuid('granted_by').references(() => users.id),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'role_assignments_role_fk',
      columns: [t.tenantId, t.roleId],
      foreignColumns: [roles.tenantId, roles.id],
    }),
    foreignKey({
      name: 'role_assignments_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    // M3: scope BRANCH terikat ke `branches` lewat FK komposit — tidak bisa menggantung.
    foreignKey({
      name: 'role_assignments_branch_fk',
      columns: [t.tenantId, t.companyId, t.branchId],
      foreignColumns: [branches.tenantId, branches.companyId, branches.id],
    }),
    // B1: UQ aktif TIDAK ditulis di sini. Index-nya partial DAN butuh NULLS NOT DISTINCT,
    // dan `nullsNotDistinct()` tidak tersedia pada `uniqueIndex()`. Wajib SQL mentah di
    // migration 0001 (lihat 09-sql-mentah-migration-0001.md):
    //   CREATE UNIQUE INDEX role_assignments_active_uq ON role_assignments
    //     (tenant_id, company_id, user_id, role_id, scope_type, branch_id, warehouse_id)
    //     NULLS NOT DISTINCT WHERE revoked_at IS NULL;
    index('role_assignments_user_idx')
      .on(t.userId, t.tenantId)
      .where(sql`${t.revokedAt} IS NULL`),
    check(
      'role_assignments_scope_type_ck',
      sql`${t.scopeType} IN ('TENANT','COMPANY','BRANCH','WAREHOUSE')`,
    ),
    check(
      'role_assignments_tenant_scope_ck',
      sql`${t.scopeType} <> 'TENANT' OR ${t.companyId} IS NULL`,
    ),
    check(
      'role_assignments_company_required_ck',
      sql`${t.scopeType} IN ('TENANT','COMPANY') OR ${t.companyId} IS NOT NULL`,
    ),
    check(
      'role_assignments_branch_ck',
      sql`(${t.scopeType} = 'BRANCH') = (${t.branchId} IS NOT NULL)`,
    ),
    check(
      'role_assignments_warehouse_ck',
      sql`(${t.scopeType} = 'WAREHOUSE') = (${t.warehouseId} IS NOT NULL)`,
    ),
  ],
);

/**
 * Satu tabel session dengan kolom `audience`, bukan tiga tabel.
 * Pemisahan cookie/audiens ditegakkan di transport + tiga CHECK di bawah.
 * Keputusan ini dikunci di ADR R0-02 (DEF-02).
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    audience: text('audience').notNull(),
    tenantId: uuid('tenant_id'),
    companyId: uuid('company_id'),
    storefrontId: uuid('storefront_id'),
    tokenHash: text('token_hash').notNull(),
    csrfSecretHash: text('csrf_secret_hash').notNull(),
    mfaSatisfied: boolean('mfa_satisfied').notNull().default(false),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason'),
    ipHash: text('ip_hash'),
    userAgentHash: text('user_agent_hash'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'sessions_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    foreignKey({
      name: 'sessions_storefront_fk',
      columns: [t.tenantId, t.companyId, t.storefrontId],
      foreignColumns: [storefronts.tenantId, storefronts.companyId, storefronts.id],
    }),
    unique('sessions_token_uq').on(t.tokenHash),
    index('sessions_user_audience_idx')
      .on(t.userId, t.audience)
      .where(sql`${t.revokedAt} IS NULL`),
    index('sessions_expiry_idx')
      .on(t.expiresAt)
      .where(sql`${t.revokedAt} IS NULL`),
    check('sessions_audience_ck', sql`${t.audience} IN ('STAFF','CUSTOMER','PLATFORM')`),
    check(
      'sessions_platform_scope_ck',
      sql`${t.audience} <> 'PLATFORM' OR (${t.tenantId} IS NULL AND ${t.companyId} IS NULL AND ${t.storefrontId} IS NULL)`,
    ),
    check(
      'sessions_customer_scope_ck',
      sql`${t.audience} <> 'CUSTOMER' OR (${t.tenantId} IS NOT NULL AND ${t.companyId} IS NOT NULL AND ${t.storefrontId} IS NOT NULL)`,
    ),
    check(
      'sessions_staff_scope_ck',
      sql`${t.audience} <> 'STAFF' OR ${t.tenantId} IS NOT NULL`,
    ),
  ],
);

/* ===========================================================================
 * 5. KONFIGURASI & PENOMORAN
 * ========================================================================= */

export const moduleSettings = pgTable(
  'module_settings',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id'),
    moduleKey: text('module_key')
      .notNull()
      .references(() => moduleDefinitions.moduleKey, { onDelete: 'restrict' }),
    state: text('state').notNull().default('DISABLED'),
    config: jsonb('config').notNull().default(sql`'{}'::jsonb`),
    updatedBy: uuid('updated_by').references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'module_settings_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    // NULLS NOT DISTINCT: satu baris per (tenant, company, module) termasuk saat company NULL.
    // Catatan: `nullsNotDistinct()` hanya ada di `unique()`, bukan `uniqueIndex()`.
    unique('module_settings_uq')
      .on(t.tenantId, t.companyId, t.moduleKey)
      .nullsNotDistinct(),
    check('module_settings_state_ck', sql`${t.state} IN ('ACTIVE','DISABLED')`),
    // Aturan "company_id NULL hanya untuk modul PLATFORM/TENANT" ditegakkan
    // trigger `module_settings_scope_guard` — CHECK tidak boleh berisi subquery.
  ],
);

export const configParameters = pgTable(
  'config_parameters',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id'),
    storefrontId: uuid('storefront_id'),
    parameterKey: text('parameter_key')
      .notNull()
      .references(() => configParameterDefinitions.parameterKey, { onDelete: 'restrict' }),
    value: jsonb('value').notNull(),
    updatedBy: uuid('updated_by').references(() => users.id),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'config_parameters_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    foreignKey({
      name: 'config_parameters_storefront_fk',
      columns: [t.tenantId, t.companyId, t.storefrontId],
      foreignColumns: [storefronts.tenantId, storefronts.companyId, storefronts.id],
    }),
    unique('config_parameters_uq')
      .on(t.tenantId, t.companyId, t.storefrontId, t.parameterKey)
      .nullsNotDistinct(),
    index('config_parameters_lookup_idx').on(t.tenantId, t.parameterKey),
  ],
);

/**
 * Nomor dokumen: prefix || lpad(next_value, padding, '0').
 * Alokasi: UPDATE ... SET next_value = next_value + 1 RETURNING next_value - 1
 * di dalam transaksi pembuat dokumen. Nomor boleh berlubang bila rollback (DEF-05).
 */
export const documentSequences = pgTable(
  'document_sequences',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id').notNull(),
    docType: text('doc_type').notNull(),
    periodKey: text('period_key').notNull(),
    prefix: text('prefix').notNull().default(''),
    nextValue: bigint('next_value', { mode: 'number' }).notNull().default(1),
    padding: smallint('padding').notNull().default(6),
    version: bigint('version', { mode: 'number' }).notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'document_sequences_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }).onDelete('cascade'),
    unique('document_sequences_uq').on(t.tenantId, t.companyId, t.docType, t.periodKey),
    check('document_sequences_next_ck', sql`${t.nextValue} >= 1`),
    check('document_sequences_padding_ck', sql`${t.padding} BETWEEN 1 AND 12`),
  ],
);

/* ===========================================================================
 * 6. INFRASTRUKTUR
 * ========================================================================= */

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').primaryKey(), // = event_id pada envelope 7.7.1
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id'),
    eventType: text('event_type').notNull(),
    eventVersion: smallint('event_version').notNull().default(1),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: uuid('aggregate_id').notNull(),
    payload: jsonb('payload').notNull(),
    headers: jsonb('headers').notNull().default(sql`'{}'::jsonb`),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    attemptCount: smallint('attempt_count').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    status: text('status').notNull().default('PENDING'),
    lastError: text('last_error'),
  },
  (t) => [
    foreignKey({
      name: 'outbox_events_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    index('outbox_events_relay_idx')
      .on(t.status, t.nextAttemptAt)
      .where(sql`${t.status} IN ('PENDING','FAILED')`),
    index('outbox_events_tenant_idx').on(t.tenantId, t.companyId, t.occurredAt),
    index('outbox_events_aggregate_idx').on(t.aggregateType, t.aggregateId),
    check('outbox_events_version_ck', sql`${t.eventVersion} >= 1`),
    check('outbox_events_attempt_ck', sql`${t.attemptCount} >= 0`),
    check(
      'outbox_events_status_ck',
      sql`${t.status} IN ('PENDING','PUBLISHED','FAILED','DEAD_LETTER')`,
    ),
  ],
);

/** Dedupe at-least-once. PK komposit = idempotensi consumer tanpa tabel tambahan. */
export const inboxProcessedEvents = pgTable(
  'inbox_processed_events',
  {
    consumer: text('consumer').notNull(),
    eventId: uuid('event_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'inbox_processed_events_pk', columns: [t.consumer, t.eventId] }),
    foreignKey({
      name: 'inbox_processed_events_tenant_fk',
      columns: [t.tenantId],
      foreignColumns: [tenants.id],
    }),
  ],
);

export const idempotencyRecords = pgTable(
  'idempotency_records',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id'),
    operation: text('operation').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    status: text('status').notNull().default('IN_PROGRESS'),
    responseStatus: smallint('response_status'),
    responseBody: jsonb('response_body'),
    resourceType: text('resource_type'),
    resourceId: uuid('resource_id'),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'idempotency_records_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    unique('idempotency_records_uq').on(t.tenantId, t.operation, t.idempotencyKey),
    index('idempotency_records_expiry_idx').on(t.expiresAt),
    check(
      'idempotency_records_status_ck',
      sql`${t.status} IN ('IN_PROGRESS','COMPLETED','FAILED')`,
    ),
  ],
);

/** Append-only (trigger). Tanpa `updated_at`. */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id'),
    actorType: text('actor_type').notNull(),
    actorId: uuid('actor_id'),
    action: text('action').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: uuid('resource_id'),
    beforeSnapshot: jsonb('before_snapshot'),
    afterSnapshot: jsonb('after_snapshot'),
    flags: text('flags').array().notNull().default(sql`'{}'::text[]`),
    ipHash: text('ip_hash'),
    userAgentHash: text('user_agent_hash'),
    correlationId: uuid('correlation_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'audit_logs_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    index('audit_logs_tenant_time_idx').on(t.tenantId, t.createdAt),
    check(
      'audit_logs_actor_type_ck',
      sql`${t.actorType} IN ('USER','SYSTEM','PLATFORM_OPERATOR','CUSTOMER')`,
    ),
  ],
);

export const jobRuns = pgTable(
  'job_runs',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id'),
    companyId: uuid('company_id'),
    jobName: text('job_name').notNull(),
    jobKey: text('job_key').notNull(),
    status: text('status').notNull().default('RUNNING'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    attempt: smallint('attempt').notNull().default(1),
    detail: jsonb('detail').notNull().default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'job_runs_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    foreignKey({
      name: 'job_runs_tenant_fk',
      columns: [t.tenantId],
      foreignColumns: [tenants.id],
    }),
    unique('job_runs_uq').on(t.tenantId, t.jobName, t.jobKey).nullsNotDistinct(),
    check(
      'job_runs_status_ck',
      sql`${t.status} IN ('RUNNING','SUCCEEDED','FAILED','SKIPPED')`,
    ),
  ],
);

/* ===========================================================================
 * 7. CATATAN UNTUK IMPLEMENTASI (R0-06)
 * ============================================================================
 * 1. `platform_role_assignments.user_id` belum ber-FK di file ini karena urutan
 *    deklarasi; di migration, FK ke users(id) wajib ada.
 * 2. Semua `uuid` PK diisi aplikasi dengan UUIDv7. Jangan pakai gen_random_uuid().
 * 3. `numeric` dipetakan Drizzle ke string — jangan pernah `Number()`.
 * 4. Trigger append-only, scope guard, dan fiscal-year lock ditulis sebagai
 *    migration SQL terpisah (bukan di schema TS), karena Drizzle tidak
 *    memodelkan trigger.
 * 5. RLS policy juga migration SQL terpisah; lihat 01-erd-fisik-r0.md §7.
 * 6. Seed `plans`, `platform_roles`, `module_definitions`,
 *    `config_parameter_definitions`, `permissions` terpisah dari migration (9.8).
 * 7. `role_assignments_active_uq` (B1) dan trigger `role_permissions_platform_guard` (M2)
 *    adalah SQL mentah di migration 0001 — lihat 09-sql-mentah-migration-0001.md.
 * ========================================================================= */
