/**
 * Pencabutan token akses order guest — kontrak R1a `10` §4.2, `09` §3.3 (S5a).
 *
 * `access_token_hash` dikosongkan; cookie dan tautan lama → 404 yang sama. Audit wajib.
 */
import { AppError } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import { checkUuid, runMutation } from '../catalog/mutation.js';
import type { DomainCall } from '../catalog/mutation.js';

export function revokeOrderAccessToken(
  call: DomainCall,
  input: { orderId: string; reason: string; idempotencyKey: string },
): Promise<{ orderId: string; revoked: boolean }> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'order.revokeAccessToken',
      permission: 'order.manage',
      idempotencyKey,
      payload,
      validate: (errors) => {
        checkUuid(errors, 'orderId', input.orderId);
        const r = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (r.length < 3 || r.length > 500) errors.add('reason', '3–500 karakter');
      },
    },
    async (tx, scope) => {
      const orderId = input.orderId.toLowerCase();
      const { rows } = await tx.query<{ has_token: boolean }>(
        `SELECT access_token_hash IS NOT NULL AS has_token FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      if (rows[0] === undefined) {
        throw new AppError('NOT_FOUND', 'Pesanan tidak ditemukan', scope.correlationId);
      }
      if (rows[0].has_token) {
        await tx.query(
          `UPDATE orders SET access_token_hash = NULL, updated_at = now() WHERE id = $1`,
          [orderId],
        );
      }
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'order.access_token_revoked',
        resourceType: 'order',
        resourceId: orderId,
        before: { hasToken: rows[0].has_token },
        // Alasan teks bebas tidak disimpan di audit (bisa memuat PII); hanya panjangnya.
        after: { hasToken: false, reasonLength: input.reason.trim().length },
        correlationId: scope.correlationId,
      });
      return { result: { orderId, revoked: rows[0].has_token } };
    },
  );
}
