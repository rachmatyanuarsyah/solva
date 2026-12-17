/**
 * Kerangka bersama handler katalog & pricing — R1a-03.
 *
 * Kontrak: docs/contracts/r1a/02-kontrak-trpc-katalog-pricing.md.
 *
 * Sama dengan `provisioning/procedure.ts`, handler di sini BUKAN router tRPC
 * (router belum ada di `apps/server`). Ia menerima `RequestContext` yang sudah
 * dibangun `resolveContext` (7 langkah, kontrak R0 `03` §2.1) dan:
 *   1. memastikan konteks company lengkap (companyProcedure);
 *   2. memeriksa permission + scope (langkah 7, `scopeCovers`);
 *   3. menjalankan kerja di `withResolvedContext` (RLS lewat SET LOCAL);
 *   4. untuk mutation: klaim idempotency → kerja → event outbox → simpan hasil,
 *      semuanya dalam SATU transaksi (ADR-0030, kontrak event R0 `04`).
 *
 * Tenant/company TIDAK pernah diambil dari input (3.1.2.2).
 */
import type { Pool, PoolClient } from 'pg';
import { AppError, forbidden, requestHash, uuidv7 } from '@solva/shared';
import { withResolvedContext } from '../context/resolve.js';
import type { RequestContext } from '../context/resolve.js';
import { claimIdempotencyKey, recordIdempotentResult } from '../idempotency/records.js';
import { appendEvent } from '../outbox/outbox.js';
import { scopeCovers } from '../rbac/scope.js';
import type { PermissionScope } from '../rbac/scope.js';

export interface DomainCall {
  readonly pool: Pool;
  readonly ctx: RequestContext;
}

/** Konteks companyProcedure yang sudah dipastikan lengkap. */
export interface CompanyScope {
  readonly tenantId: string;
  readonly companyId: string;
  readonly userId: string;
  readonly correlationId: string;
}

export interface PendingEvent {
  readonly eventName: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly payload: unknown;
}

export interface MutationOutcome<T> {
  readonly result: T;
  readonly events?: readonly PendingEvent[];
}

/** Konteks companyProcedure: tenant, company, dan aktor wajib ada. */
export function requireCompanyScope(ctx: RequestContext): CompanyScope {
  if (ctx.userId === null) {
    throw new AppError('UNAUTHORIZED', 'Tidak ada aktor terautentikasi', ctx.correlationId);
  }
  if (ctx.tenantId === null || ctx.companyId === null) {
    throw forbidden(ctx.correlationId, 'Tidak memiliki akses ke company ini');
  }
  return {
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    userId: ctx.userId,
    correlationId: ctx.correlationId,
  };
}

/**
 * Langkah 7. `ctx.permissions` berisi `key@SCOPE` (lihat `resolveContext`).
 * Pemegang scope lebih luas (TENANT) mencakup COMPANY.
 */
export function requirePermission(
  ctx: RequestContext,
  key: string,
  scope: PermissionScope = 'COMPANY',
): void {
  for (const grant of ctx.permissions) {
    const at = grant.lastIndexOf('@');
    if (at < 0) continue;
    if (grant.slice(0, at) !== key) continue;
    if (scopeCovers(grant.slice(at + 1) as PermissionScope, scope)) return;
  }
  throw forbidden(ctx.correlationId, 'Tidak berhak melakukan tindakan ini');
}

/**
 * Terjemahkan pelanggaran constraint PostgreSQL ke kode kontrak (§5).
 * Pesan TIDAK menyebut keberadaan data company lain.
 */
export function mapDatabaseError(error: unknown, correlationId: string, onDelete = false): never {
  if (error instanceof AppError) throw error;
  const pgError = error as { code?: string; constraint?: string };
  switch (pgError.code) {
    case '23505':
    case '23P01':
      throw new AppError('CONFLICT', 'Data bentrok dengan data yang sudah ada', correlationId, {
        reason: pgError.constraint ?? pgError.code,
      });
    case '23514':
      throw new AppError('VALIDATION_FAILED', 'Data tidak memenuhi aturan', correlationId, {
        reason: pgError.constraint ?? pgError.code,
      });
    case '23503':
      if (onDelete) {
        throw new AppError('CONFLICT', 'Data masih dipakai', correlationId, {
          reason: pgError.constraint ?? pgError.code,
        });
      }
      throw new AppError('NOT_FOUND', 'Data rujukan tidak ditemukan', correlationId);
    case '42501':
      throw forbidden(correlationId, 'Tidak berhak melakukan tindakan ini');
    default:
      throw error;
  }
}

/** Query baca dalam konteks company (RLS aktif). */
export async function runQuery<T>(
  call: DomainCall,
  permission: string,
  fn: (tx: PoolClient, scope: CompanyScope) => Promise<T>,
): Promise<T> {
  const scope = requireCompanyScope(call.ctx);
  requirePermission(call.ctx, permission);
  try {
    return await withResolvedContext(call.pool, call.ctx, (tx) => fn(tx, scope));
  } catch (error) {
    return mapDatabaseError(error, scope.correlationId);
  }
}

export interface MutationSpec {
  /** Nama operasi idempotency, mis. `catalog.product.create`. */
  readonly operation: string;
  readonly permission: string;
  readonly idempotencyKey: string;
  /** Payload yang di-hash (tanpa idempotencyKey). */
  readonly payload: unknown;
}

/**
 * Mutation idempotent: kunci sama + payload sama → hasil pertama; payload beda →
 * IDEMPOTENCY_CONFLICT. Event outbox ditulis di transaksi yang sama sehingga
 * rollback tidak meninggalkan event (AT-CAT-11).
 */
export async function runMutation<T>(
  call: DomainCall,
  spec: MutationSpec,
  fn: (tx: PoolClient, scope: CompanyScope) => Promise<MutationOutcome<T>>,
): Promise<T> {
  const scope = requireCompanyScope(call.ctx);
  requirePermission(call.ctx, spec.permission);
  const claim = {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    operation: spec.operation,
    idempotencyKey: spec.idempotencyKey,
    // Company ikut di-hash: kunci yang sama dari konteks company lain adalah
    // permintaan berbeda, bukan replay.
    requestHash: requestHash({ companyId: scope.companyId, payload: spec.payload }),
  };
  try {
    return await withResolvedContext(call.pool, call.ctx, async (tx) => {
      const outcome = await claimIdempotencyKey(tx, claim, scope.correlationId);
      if (outcome.kind === 'REPLAY') {
        return outcome.record.responseBody as T;
      }
      const { result, events = [] } = await fn(tx, scope);
      const occurredAt = new Date();
      for (const event of events) {
        await appendEvent(tx, {
          eventId: uuidv7(),
          eventName: event.eventName,
          occurredAt,
          tenantId: scope.tenantId,
          companyId: scope.companyId,
          aggregateType: event.aggregateType,
          aggregateId: event.aggregateId,
          correlationId: scope.correlationId,
          idempotencyKey: spec.idempotencyKey,
          actor: { type: 'USER', id: scope.userId },
          payload: event.payload,
        });
      }
      await recordIdempotentResult(tx, claim, 200, result);
      return result;
    });
  } catch (error) {
    return mapDatabaseError(error, scope.correlationId);
  }
}

/** Kumpulkan error per field; lempar VALIDATION_FAILED bila ada. */
export class FieldErrors {
  private readonly errors: Record<string, string[]> = {};

  add(field: string, message: string): void {
    (this.errors[field] ??= []).push(message);
  }

  throwIfAny(correlationId: string): void {
    if (Object.keys(this.errors).length > 0) {
      throw new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', correlationId, {
        fieldErrors: this.errors,
      });
    }
  }
}

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Slug dari nama: huruf kecil, angka, tanda hubung (SEO 15.1). */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

export function isSlug(value: string): boolean {
  return SLUG_RE.test(value);
}

export function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
