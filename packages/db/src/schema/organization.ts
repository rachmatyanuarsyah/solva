/**
 * Organisasi — tenant/company scoped.
 *
 * `companies` dideklarasikan lebih dulu karena semua FK komposit menunjuk ke
 * `(tenant_id, id)`-nya. `UNIQUE (tenant_id, id)` adalah kunci yang membuat
 * FK komposit mungkin (ERD §2 butir 7–8).
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  char,
  check,
  date,
  foreignKey,
  index,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, updatedAt } from './_columns.js';
import { tenants } from './platform.js';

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
    check('companies_fiscal_month_ck', sql`${t.fiscalYearStartMonth} BETWEEN 1 AND 12`),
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
    /** PUBLIC | MANUAL_ORDER (migration 0020, kontrak R1a 10 §7.3). */
    kind: text('kind').notNull().default('PUBLIC'),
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
 * `domain` unik GLOBAL sejak VERIFIED: dua tenant tidak boleh memegang host yang sama (RK-06).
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
    verificationToken: text('verification_token'),
    verificationStartedAt: timestamp('verification_started_at', { withTimezone: true }),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    lastFailureCountedOn: date('last_failure_counted_on'),
    lastTlsAttemptAt: timestamp('last_tls_attempt_at', { withTimezone: true }),
    failureReason: text('failure_reason'),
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
    // 0037: unik hanya untuk klaim yang sudah terbukti (kontrak R1a 19 §1).
    uniqueIndex('storefront_domains_claimed_uq')
      .on(t.domain)
      .where(sql`${t.status} IN ('VERIFIED','ACTIVE')`),
    uniqueIndex('storefront_domains_storefront_domain_uq').on(t.storefrontId, t.domain),
    uniqueIndex('storefront_domains_custom_uq')
      .on(t.storefrontId)
      .where(sql`${t.domainType} = 'CUSTOM'`),
    uniqueIndex('storefront_domains_primary_uq')
      .on(t.storefrontId)
      .where(sql`${t.isPrimary} = true`),
    index('storefront_domains_status_idx').on(t.status),
    check('storefront_domains_type_ck', sql`${t.domainType} IN ('PLATFORM_SUBDOMAIN','CUSTOM')`),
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
    check('storefront_domains_failures_ck', sql`${t.consecutiveVerificationFailures} >= 0`),
  ],
);
