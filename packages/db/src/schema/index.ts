/**
 * Schema Drizzle Solva — R0 (30 tabel).
 *
 * Sumber kebenaran: `docs/contracts/r0/01-erd-fisik-r0.md` (ERD) dan
 * `docs/contracts/r0/02-drizzle-schema-draft.ts` (draft). Bila keduanya
 * berbeda, ERD yang menang.
 *
 * Yang TIDAK dimodelkan Drizzle dan ditulis sebagai SQL mentah di
 * `migrations/0001_tenancy_core.sql`:
 *  - index `role_assignments_active_uq` (partial + NULLS NOT DISTINCT)
 *  - trigger append-only, scope guard, fiscal-year lock
 *  - RLS policy + fungsi resolver `resolve_storefront_by_host`
 */
export * from './_columns';
export * from './platform';
export * from './identity';
export * from './organization';
export * from './access';
export * from './configuration';
export * from './infrastructure';
