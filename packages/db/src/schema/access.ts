/**
 * Identity tenant/company — membership, role, permission, session.
 *
 * Keanggotaan company TIDAK otomatis menjadi keanggotaan tenant (3.1.2.2):
 * service wajib memeriksa keduanya, karena itu tidak ada FK
 * `company_memberships` → `tenant_memberships`.
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, updatedAt } from './_columns.js';
import { users } from './identity.js';
import { permissions, tenants } from './platform.js';
import { branches, companies, storefronts } from './organization.js';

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
    // B1: UQ aktif TIDAK ditulis di sini. Index-nya partial DAN butuh
    // NULLS NOT DISTINCT, dan `nullsNotDistinct()` tidak tersedia pada
    // `uniqueIndex()`. Wajib SQL mentah di migration 0001:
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
    // NULL untuk sesi CUSTOMER (migration 0035, sessions_principal_ck).
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    customerAccountId: uuid('customer_account_id'),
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
    check('sessions_staff_scope_ck', sql`${t.audience} <> 'STAFF' OR ${t.tenantId} IS NOT NULL`),
  ],
);
