/**
 * Procedure provisioning — R0-15 (3.1.1.5).
 *
 * KENAPA BUKAN `t.router({...})`:
 * `apps/server/src/index.ts` di main hanya berisi HTTP server + `/health`;
 * TIDAK ADA router tRPC, tidak ada `@trpc/server` di dependensi, dan tidak ada
 * enam jenis procedure dari `03-kontrak-trpc.md`. Membangun seluruh lapisan
 * tRPC di sini berarti merancang arsitektur transport yang bukan lingkup N11
 * dan bukan keputusan yang sudah ada di repo.
 *
 * Yang disediakan: handler murni dengan bentuk input/output kontrak, siap
 * dipasang sebagai `provisioning.tenant` oleh pemilik router (R0-09/R0-13).
 * Ia TIDAK mengarang otorisasi: pemanggil wajib sudah memeriksa bahwa aktor
 * adalah PLATFORM_SUPER_ADMIN — itu tugas middleware, bukan handler ini.
 */
import type { Pool } from 'pg';
import { AppError, validationFailed } from '@solva/shared';
import { provisionTenant, verifyProvisionedTenant } from './provision.js';
import type { ProvisionTenantInput, ProvisionTenantResult } from './provision.js';

export interface ProvisioningProcedureContext {
  readonly pool: Pool;
  readonly correlationId: string;
  /** Aktor yang sudah diotorisasi middleware. `null` = tidak ada aktor. */
  readonly actorUserId: string | null;
}

export interface ProvisioningProcedureInput {
  readonly idempotencyKey: string;
  readonly slug: string;
  readonly tenantName: string;
  readonly planCode: string;
  readonly company: ProvisionTenantInput['company'];
  readonly owner: ProvisionTenantInput['owner'];
  readonly storefront: ProvisionTenantInput['storefront'];
}

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])?$/;
const SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/;

/**
 * Validasi bentuk input sebelum menyentuh database. Semua kegagalan bentuk
 * adalah `VALIDATION_FAILED` dengan `fieldErrors` — bukan `BAD_REQUEST`.
 */
export function validateProvisioningInput(
  input: ProvisioningProcedureInput,
  correlationId: string,
): void {
  const fieldErrors: Record<string, string[]> = {};

  if (input.idempotencyKey.trim() === '') {
    fieldErrors['idempotencyKey'] = ['Wajib diisi'];
  }
  if (!SLUG_PATTERN.test(input.slug)) {
    fieldErrors['slug'] = ['Hanya huruf kecil, angka, dan tanda hubung (2–40 karakter)'];
  }
  if (input.tenantName.trim() === '') {
    fieldErrors['tenantName'] = ['Wajib diisi'];
  }
  if (input.planCode.trim() === '') {
    fieldErrors['planCode'] = ['Wajib diisi'];
  }
  if (input.company.legalName.trim() === '') {
    fieldErrors['company.legalName'] = ['Wajib diisi'];
  }
  if (input.company.displayName.trim() === '') {
    fieldErrors['company.displayName'] = ['Wajib diisi'];
  }
  if (!SUBDOMAIN_PATTERN.test(input.storefront.subdomain)) {
    fieldErrors['storefront.subdomain'] = ['Hanya huruf kecil, angka, dan tanda hubung'];
  }
  if (input.owner.userId.trim() === '') {
    fieldErrors['owner.userId'] = ['Wajib diisi'];
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw validationFailed(correlationId, fieldErrors);
  }
}

/**
 * Handler `provisioning.tenant`.
 *
 * Mengembalikan hasil provisioning + daftar artefak yang hilang (kosong =
 * utuh). `missingArtifacts` bukan hiasan: ia yang membuat "tidak ada tenant
 * setengah jadi" bisa dibuktikan, bukan hanya diklaim.
 */
export async function provisioningTenantProcedure(
  context: ProvisioningProcedureContext,
  input: ProvisioningProcedureInput,
): Promise<ProvisionTenantResult & { readonly missingArtifacts: readonly string[] }> {
  if (context.actorUserId === null) {
    throw new AppError('UNAUTHORIZED', 'Tidak ada aktor terautentikasi', context.correlationId);
  }

  validateProvisioningInput(input, context.correlationId);

  const result = await provisionTenant(context.pool, {
    ...input,
    correlationId: context.correlationId,
  });

  const client = await context.pool.connect();
  try {
    const missingArtifacts = await verifyProvisionedTenant(client, result.tenantId);
    return { ...result, missingArtifacts };
  } finally {
    client.release();
  }
}
