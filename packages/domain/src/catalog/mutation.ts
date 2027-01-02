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
import { appendEvents } from '../outbox/outbox.js';
import { scopeCovers } from '../rbac/scope.js';
import type { PermissionScope } from '../rbac/scope.js';

export interface DomainCall {
  readonly pool: Pool;
  readonly ctx: RequestContext;
}

/**
 * Versi baru `updated_at`: jam dinding saat pernyataan (bukan awal transaksi), dan selalu naik
 * minimal 1 ms, karena `expectedUpdatedAt` dibandingkan pada presisi milidetik.
 */
export const NEXT_VERSION = `greatest(clock_timestamp(), updated_at + interval '1 millisecond')`;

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
 * Terjemahkan error PostgreSQL ke kode kontrak (§5). Pesan dan `details` TIDAK
 * memuat nama constraint/kolom (skema internal) maupun nilai input mentah.
 */
export function mapDatabaseError(error: unknown, correlationId: string, onDelete = false): never {
  if (error instanceof AppError) throw error;
  const pgError = error as { code?: string };
  switch (pgError.code) {
    case '23505':
    case '23P01':
      throw new AppError('CONFLICT', 'Data bentrok dengan data yang sudah ada', correlationId);
    case '23514':
    case '22P02': // format uuid/angka tidak sah
    case '22007': // format tanggal tidak sah
    case '22008': // tanggal di luar jangkauan
    case '22003': // angka di luar jangkauan NUMERIC
      throw new AppError('VALIDATION_FAILED', 'Data tidak memenuhi aturan', correlationId);
    case '23503':
      if (onDelete) throw new AppError('CONFLICT', 'Data masih dipakai', correlationId);
      throw new AppError('NOT_FOUND', 'Data rujukan tidak ditemukan', correlationId);
    case '40P01': // deadlock
    case '40001': // serialization failure
    case '55P03': // lock timeout
      throw new AppError('CONFLICT', 'Bentrok dengan perubahan lain; ulangi', correlationId);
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
  validate?: (errors: FieldErrors) => void,
  /** `snapshot`: angka dari beberapa query pasti berasal dari satu keadaan database. */
  isolation: 'default' | 'snapshot' = 'default',
): Promise<T> {
  // Urutan kontrak R0 `03` §2.1: konteks & permission (langkah 1–7) SEBELUM
  // validasi input (langkah 9) — pemanggil tanpa hak tidak boleh belajar
  // aturan field dari pesan VALIDATION_FAILED.
  const scope = requireCompanyScope(call.ctx);
  requirePermission(call.ctx, permission);
  runValidation(validate, scope.correlationId);
  try {
    return await withResolvedContext(call.pool, call.ctx, (tx) => fn(tx, scope), isolation);
  } catch (error) {
    return mapDatabaseError(error, scope.correlationId);
  }
}

export interface MutationSpec {
  /** Nama operasi idempotency, mis. `catalog.product.create`. */
  readonly operation: string;
  /**
   * Permission scope COMPANY yang diperiksa sebelum transaksi. `null` hanya bila
   * `authorize` memeriksa permission sendiri (mis. himpunan gudang P-05).
   */
  readonly permission: string | null;
  readonly idempotencyKey: string;
  /** Payload yang di-hash (tanpa idempotencyKey). */
  readonly payload: unknown;
  /** Validasi input; dijalankan SETELAH konteks dan permission. */
  readonly validate?: (errors: FieldErrors) => void;
  /**
   * Otorisasi atas resource di dalam transaksi (RLS aktif), dijalankan setelah
   * permission dan SEBELUM validasi input lain (kontrak R1a `04` §6 butir 2):
   * resource tidak ada → NOT_FOUND, di luar himpunan → FORBIDDEN.
   */
  readonly authorize?: (tx: PoolClient, scope: CompanyScope) => Promise<void>;
  /** Pemetaan error database khusus modul (default `mapDatabaseError`). */
  readonly mapError?: (error: unknown, correlationId: string) => never;
  /**
   * `'inventory'`: aturan transaksi posting inventory (kontrak R1a 04 §5.5) — `lock_timeout`
   * 5s, `statement_timeout` 30s, dan seluruh transaksi diulang (maks. 3×, backoff) pada
   * deadlock/lock timeout, lalu `CONCURRENCY_RETRY_EXHAUSTED`.
   */
  readonly concurrency?: 'inventory';
}

const RETRYABLE = new Set(['40P01', '55P03']);
const MAX_RETRIES = 3;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function runValidation(
  validate: ((errors: FieldErrors) => void) | undefined,
  correlationId: string,
): void {
  if (validate === undefined) return;
  const errors = new FieldErrors();
  validate(errors);
  errors.throwIfAny(correlationId);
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
  if (spec.permission !== null) requirePermission(call.ctx, spec.permission);
  if (spec.authorize === undefined) runValidation(spec.validate, scope.correlationId);
  const claim = {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    operation: spec.operation,
    idempotencyKey: spec.idempotencyKey,
    // Company ikut di-hash: kunci yang sama dari konteks company lain adalah
    // permintaan berbeda, bukan replay.
    requestHash: requestHash({ companyId: scope.companyId, payload: spec.payload }),
  };
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await withResolvedContext(call.pool, call.ctx, async (tx) => {
        if (spec.concurrency === 'inventory') {
          await tx.query(`SET LOCAL lock_timeout = '5s'`);
          await tx.query(`SET LOCAL statement_timeout = '30s'`);
        }
        if (spec.authorize !== undefined) {
          await spec.authorize(tx, scope);
          runValidation(spec.validate, scope.correlationId);
        }
        const outcome = await claimIdempotencyKey(tx, claim, scope.correlationId);
        if (outcome.kind === 'REPLAY') {
          return outcome.record.responseBody as T;
        }
        const { result, events = [] } = await fn(tx, scope);
        const occurredAt = new Date();
        await appendEvents(
          tx,
          events.map((event) => ({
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
          })),
        );
        await recordIdempotentResult(tx, claim, 200, result);
        return result;
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (spec.concurrency === 'inventory' && code !== undefined && RETRYABLE.has(code)) {
        if (attempt >= MAX_RETRIES) {
          throw new AppError(
            'CONCURRENCY_RETRY_EXHAUSTED',
            'Bentrok dengan transaksi lain; coba lagi',
            scope.correlationId,
          );
        }
        await sleep(25 * 2 ** attempt + Math.floor(Math.random() * 25));
        continue;
      }
      return (spec.mapError ?? mapDatabaseError)(error, scope.correlationId);
    }
  }
}

/** Kumpulkan error per field; lempar VALIDATION_FAILED bila ada. */
export class FieldErrors {
  private readonly errors: Record<string, string[]> = {};

  add(field: string, message: string): void {
    (this.errors[field] ??= []).push(message);
  }

  hasAny(): boolean {
    return Object.keys(this.errors).length > 0;
  }

  throwIfAny(correlationId: string, reason?: string): void {
    if (Object.keys(this.errors).length > 0) {
      throw new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', correlationId, {
        fieldErrors: this.errors,
        ...(reason === undefined ? {} : { reason }),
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
    .slice(0, 120)
    .replace(/-+$/, '');
}

export function isSlug(value: string): boolean {
  return SLUG_RE.test(value);
}

export function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** ISO 8601 dengan zona waktu eksplisit (`Z` atau `±hh:mm`). */
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Waktu dari klien WAJIB membawa zona waktu: tanpa itu `Date.parse` membaca
 * jam lokal server, dan harga berlaku pada jam yang berbeda per mesin.
 */
export function checkInstant(errors: FieldErrors, field: string, value: unknown): void {
  if (typeof value !== 'string' || !INSTANT_RE.test(value) || Number.isNaN(Date.parse(value))) {
    errors.add(field, 'Tanggal-waktu ISO 8601 dengan zona waktu (Z atau ±hh:mm)');
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function checkUuid(
  errors: FieldErrors,
  field: string,
  value: unknown,
  optional = false,
): void {
  if (optional && (value === undefined || value === null)) return;
  if (typeof value !== 'string' || !UUID_RE.test(value)) errors.add(field, 'UUID tidak sah');
}

/** Hanya kunci yang dikenal peta kolom (S5): kunci asing diabaikan, tidak pernah ke SQL. */
export function knownKeys<K extends string>(
  fields: Partial<Record<K, unknown>>,
  columns: Readonly<Record<K, string>>,
): K[] {
  return (Object.keys(fields) as K[]).filter(
    (k) => Object.hasOwn(columns, k) && fields[k] !== undefined,
  );
}
