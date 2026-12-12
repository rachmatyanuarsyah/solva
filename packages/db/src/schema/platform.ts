/**
 * Platform — tabel tanpa `tenant_id` (kecuali `tenants` sendiri).
 *
 * Schema lint (R0-07) punya allowlist eksplisit untuk tabel platform;
 * lihat `packages/db/scripts/schema-lint.mjs` aturan L-2.
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, updatedAt } from './_columns.js';

export const plans = pgTable(
  'plans',
  {
    id: uuid('id').primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull().default('ACTIVE'),
    limits: jsonb('limits')
      .notNull()
      .default(sql`'{}'::jsonb`),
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
    // FK ke users ditambahkan di migration 0001 (urutan deklarasi modul).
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
    validation: jsonb('validation')
      .notNull()
      .default(sql`'{}'::jsonb`),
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
 * ditolak database.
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
