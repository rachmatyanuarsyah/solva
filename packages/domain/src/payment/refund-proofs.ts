/**
 * Bukti transfer refund — kontrak R1a `12` §2.3, §3 (S9). Alur unggah mengikuti bukti pembayaran
 * oleh staf (`10` §4.1, §7.3): pemeriksaan murah → body → hash/replay → `put` di luar transaksi →
 * transaksi; object baru dihapus bila transaksi gagal atau ternyata replay.
 */
import type { PoolClient } from 'pg';
import { AppError, isUuid, requestHash, uuidv7 } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import {
  FieldErrors,
  checkUuid,
  mapDatabaseError,
  requireCompanyScope,
  requirePermission,
} from '../catalog/mutation.js';
import type { DomainCall } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import { claimIdempotencyKey, recordIdempotentResult } from '../idempotency/records.js';
import {
  PROOF_MAX_BYTES,
  PROOF_VIEW_TTL_SECONDS,
  detectProofContentType,
  refundProofObjectKey,
  sha256Hex,
} from '../storage/object-store.js';
import type { ObjectStore } from '../storage/object-store.js';
import { deleteQuietly, parseIdempotencyKey } from './proofs.js';
import { requireRefundOperator } from './refunds.js';

export interface RefundProofCall extends DomainCall {
  readonly store: ObjectStore;
}

export interface RefundProofUploadInput {
  readonly refundId: unknown;
  readonly idempotencyKey: unknown;
  /** Batas laju per pengguna (ADR-0048), setelah permission dan sebelum refund dicari. */
  readonly beforeLookup?: (userId: string) => void;
  readonly readBody: () => Promise<Buffer>;
}

export interface RefundProofUploadResult {
  readonly proofId: string;
}

export async function uploadRefundProof(
  call: RefundProofCall,
  input: RefundProofUploadInput,
): Promise<RefundProofUploadResult> {
  const scope = requireCompanyScope(call.ctx);
  requirePermission(call.ctx, 'refund.markPaid');
  const cid = scope.correlationId;
  const notFound = () => new AppError('NOT_FOUND', 'Refund tidak ditemukan', cid);
  if (typeof input.refundId !== 'string' || !isUuid(input.refundId)) throw notFound();
  const idempotencyKey = parseIdempotencyKey(input.idempotencyKey, cid);
  const refundId = input.refundId.toLowerCase();
  input.beforeLookup?.(scope.userId);
  const operation = `refund.proof.upload:${refundId}`;

  const assertApproved = async (tx: PoolClient, lock: boolean): Promise<void> => {
    const { rows } = await tx.query<{ status: string }>(
      `SELECT status FROM refunds WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
      [refundId],
    );
    if (rows[0] === undefined) throw notFound();
    if (rows[0].status !== 'APPROVED') {
      throw new AppError('INVALID_STATE_TRANSITION', 'Refund belum disetujui', cid, {
        reason: 'REFUND_STATE',
      });
    }
  };
  const pre = await withResolvedContext(call.pool, call.ctx, async (tx) => {
    const { rows } = await tx.query<{
      request_hash: string;
      response_body: RefundProofUploadResult;
    }>(
      `SELECT request_hash, response_body FROM idempotency_records
        WHERE tenant_id = $1 AND operation = $2 AND idempotency_key = $3
          AND status = 'COMPLETED' AND expires_at > now()`,
      [scope.tenantId, operation, idempotencyKey],
    );
    if (rows[0] === undefined) await assertApproved(tx, false);
    return rows[0] ?? null;
  });

  const bytes = await input.readBody();
  const sha256 = sha256Hex(bytes);
  const hash = requestHash({
    companyId: scope.companyId,
    userId: scope.userId,
    refundId,
    sha256,
  });
  if (pre !== null) {
    if (pre.request_hash === hash) return pre.response_body;
    throw new AppError(
      'IDEMPOTENCY_CONFLICT',
      'Kunci idempotency dipakai ulang dengan file berbeda',
      cid,
      { operation: 'refund.proof.upload' },
    );
  }
  if (bytes.length === 0 || bytes.length > PROOF_MAX_BYTES) {
    throw new AppError('VALIDATION_FAILED', 'Ukuran file 1 byte – 5 MiB', cid, {
      reason: 'FILE_SIZE',
    });
  }
  const contentType = detectProofContentType(bytes);
  if (contentType === null) {
    throw new AppError('VALIDATION_FAILED', 'File harus JPG, PNG, atau PDF', cid, {
      reason: 'FILE_TYPE',
    });
  }
  const proofId = uuidv7();
  const key = refundProofObjectKey({
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    refundId,
    proofId,
  });
  await call.store.put(key, bytes, contentType);

  let stored = false;
  try {
    const result = await withResolvedContext(call.pool, call.ctx, async (tx) => {
      await tx.query(`SET LOCAL lock_timeout = '3s'`);
      const claim = {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        operation,
        idempotencyKey,
        requestHash: hash,
      };
      const outcome = await claimIdempotencyKey(tx, claim, cid);
      if (outcome.kind === 'REPLAY') return outcome.record.responseBody as RefundProofUploadResult;
      // Hanya refund yang dikunci; tidak ada lock lain sesudahnya (`12` §1).
      await assertApproved(tx, true);
      await tx.query(
        `INSERT INTO refund_proofs (id, tenant_id, company_id, refund_id, object_key, sha256,
            content_type, size_bytes, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          proofId,
          scope.tenantId,
          scope.companyId,
          refundId,
          key,
          sha256,
          contentType,
          bytes.length,
          scope.userId,
        ],
      );
      const out: RefundProofUploadResult = { proofId };
      await recordIdempotentResult(tx, claim, 200, out);
      return out;
    });
    // Setelah commit: proofId lain berarti replay permintaan bersamaan.
    stored = result.proofId === proofId;
    return result;
  } catch (error) {
    if ((error as { constraint?: string }).constraint === 'refund_proofs_limit') {
      throw new AppError('VALIDATION_FAILED', 'Batas jumlah bukti tercapai', cid, {
        reason: 'PROOF_LIMIT',
      });
    }
    return mapDatabaseError(error, cid);
  } finally {
    if (!stored) await deleteQuietly(call.store, key, cid);
  }
}

/** `refund.proof.viewUrl` — signed GET ≤ 5 menit; URL diberikan setelah audit tercatat. */
export async function refundProofViewUrl(
  call: RefundProofCall,
  input: { proofId?: unknown },
): Promise<{ url: string; expiresAt: string; contentType: string }> {
  const scope = requireCompanyScope(call.ctx);
  const cid = scope.correlationId;
  requireRefundOperator(call.ctx, cid);
  const errors = new FieldErrors();
  checkUuid(errors, 'proofId', input.proofId);
  errors.throwIfAny(cid);
  const proofId = (input.proofId as string).toLowerCase();
  const proof = await withResolvedContext(call.pool, call.ctx, async (tx) => {
    const { rows } = await tx.query<{
      object_key: string;
      content_type: string;
      refund_id: string;
    }>(`SELECT object_key, content_type, refund_id FROM refund_proofs WHERE id = $1`, [proofId]);
    const p = rows[0];
    if (p === undefined) throw new AppError('NOT_FOUND', 'Bukti tidak ditemukan', cid);
    await writeAudit(tx, {
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      actorType: 'USER',
      actorId: scope.userId,
      action: 'refund.proof_viewed',
      resourceType: 'refund_proof',
      resourceId: proofId,
      after: { refundId: p.refund_id },
      correlationId: cid,
    });
    return p;
  });
  const url = await call.store.presignGet(proof.object_key, PROOF_VIEW_TTL_SECONDS, {
    contentType: proof.content_type,
    contentDisposition: proof.content_type === 'application/pdf' ? 'attachment' : 'inline',
  });
  return {
    url,
    expiresAt: new Date(Date.now() + PROOF_VIEW_TTL_SECONDS * 1000).toISOString(),
    contentType: proof.content_type,
  };
}
