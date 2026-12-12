/**
 * Konfigurasi & penomoran — tenant/company scoped.
 *
 * `module_settings` dan `config_parameters` memakai `NULLS NOT DISTINCT` pada
 * unique-nya: satu baris per (tenant, company, module) termasuk saat company NULL.
 * `nullsNotDistinct()` hanya ada di `unique()`, bukan `uniqueIndex()`.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  smallint,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, updatedAt } from './_columns.js';
import { users } from './identity.js';
import { configParameterDefinitions, moduleDefinitions } from './platform.js';
import { companies, storefronts } from './organization.js';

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
    config: jsonb('config')
      .notNull()
      .default(sql`'{}'::jsonb`),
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
    unique('module_settings_uq').on(t.tenantId, t.companyId, t.moduleKey).nullsNotDistinct(),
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
