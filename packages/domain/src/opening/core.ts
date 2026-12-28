/**
 * Kerangka dokumen saldo awal — kontrak R1a `14` §3.1: baca, kunci, versi, status asal, dan audit.
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import type { AuditSnapshot } from '../audit/audit.js';
import type { AuditAction } from '../audit/audit.js';
import { NEXT_VERSION, checkInstant, checkUuid, runMutation } from '../catalog/mutation.js';
import type { CompanyScope, DomainCall, MutationSpec, PendingEvent } from '../catalog/mutation.js';
import { invalidState, mapDocumentError, notFound } from '../inventory/doc-common.js';

export const READ = 'accounting.read';
export const IMPORT = 'accounting.openingBalance.import';
export const APPROVE = 'accounting.openingBalance.approve';
export const POST = 'accounting.openingBalance.post';

export const OPENING_STATUSES = [
  'DRAFT',
  'VALIDATED',
  'APPROVED',
  'POSTED',
  'REVERSED',
  'CANCELLED',
] as const;
export type OpeningStatus = (typeof OPENING_STATUSES)[number];

export interface Row {
  readonly id: string;
  readonly cut_over_date: string;
  readonly status: OpeningStatus;
  readonly created_by: string;
  readonly created_at: Date;
  readonly validated_by: string | null;
  readonly validated_at: Date | null;
  readonly approved_by: string | null;
  readonly approved_at: Date | null;
  readonly self_approved: boolean;
  readonly posted_by: string | null;
  readonly posted_at: Date | null;
  readonly inventory_posting_id: string | null;
  readonly journal_entry_id: string | null;
  readonly cancel_reason: string | null;
  readonly reversed_by: string | null;
  readonly reversed_at: Date | null;
  readonly reversal_reason: string | null;
  readonly reversal_journal_id: string | null;
  /** Bagian (`CUT_OVER` atau jenis baris) → pengubah terakhirnya. */
  readonly last_editors: Readonly<Record<string, string>>;
  readonly updated_at: Date;
}

export const COLUMNS = `id, to_char(cut_over_date, 'YYYY-MM-DD') AS cut_over_date, status, created_by,
  created_at, validated_by, validated_at, approved_by, approved_at, self_approved, posted_by,
  posted_at, inventory_posting_id, journal_entry_id, cancel_reason, reversed_by,
  reversed_at, reversal_reason, reversal_journal_id, last_editors, updated_at`;

export async function readDocument(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
  lock = false,
): Promise<Row> {
  const { rows } = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM opening_balances
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
    [scope.tenantId, scope.companyId, id.toLowerCase()],
  );
  if (rows[0] === undefined) throw notFound(scope.correlationId, 'Saldo awal');
  return rows[0];
}

export interface OpeningBalanceWriteResult {
  readonly openingBalanceId: string;
  readonly status: OpeningStatus;
  readonly cutOverDate: string;
  readonly updatedAt: string;
}

export const written = (r: Row): OpeningBalanceWriteResult => ({
  openingBalanceId: r.id,
  status: r.status,
  cutOverDate: r.cut_over_date,
  updatedAt: r.updated_at.toISOString(),
});

export interface OpeningActionInput {
  readonly openingBalanceId: string;
  readonly expectedUpdatedAt: string;
  readonly idempotencyKey: string;
}

export function mapError(error: unknown, correlationId: string): never {
  const constraint = (error as { constraint?: string }).constraint;
  if (constraint === 'opening_balances_open_uq')
    throw new AppError('CONFLICT', 'Masih ada dokumen saldo awal yang terbuka', correlationId, {
      reason: 'OPENING_BALANCE_OPEN',
    });
  if (constraint === 'opening_balances_guard' || constraint === 'opening_balance_lines_guard')
    throw invalidState(correlationId, 'Perubahan tidak diizinkan pada status dokumen saat ini');
  return mapDocumentError(error, correlationId);
}

/** Kerangka aksi atas satu dokumen: kunci, versi, lalu status asal. */
export function onDocument<T>(
  call: DomainCall,
  input: OpeningActionInput,
  spec: Pick<MutationSpec, 'operation' | 'permission' | 'concurrency' | 'validate'> & {
    readonly from: readonly OpeningStatus[];
  },
  fn: (
    tx: PoolClient,
    scope: CompanyScope,
    doc: Row,
  ) => Promise<{ readonly result: T; readonly events?: readonly PendingEvent[] }>,
): Promise<T> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: spec.operation,
      permission: spec.permission,
      idempotencyKey,
      payload,
      mapError,
      ...(spec.concurrency === undefined ? {} : { concurrency: spec.concurrency }),
      validate: (errors) => {
        checkUuid(errors, 'openingBalanceId', input.openingBalanceId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        spec.validate?.(errors);
      },
    },
    async (tx, scope) => {
      const doc = await readDocument(tx, scope, input.openingBalanceId, true);
      if (doc.updated_at.toISOString() !== new Date(input.expectedUpdatedAt).toISOString()) {
        throw new AppError(
          'CONFLICT',
          'Data sudah diubah pengguna lain; muat ulang',
          scope.correlationId,
          { reason: 'STALE_OPENING_BALANCE' },
        );
      }
      if (!spec.from.includes(doc.status))
        throw invalidState(scope.correlationId, 'Status dokumen tidak mengizinkan aksi ini');
      return fn(tx, scope, doc);
    },
  );
}

/** Catat pengubah terakhir bagian `$5` = pengguna `$6` (`14` §3.2). */
export const EDITED = `last_editors = last_editors || jsonb_build_object($5::text, $6::uuid)`;

export async function update(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
  set: string,
  params: readonly unknown[] = [],
): Promise<Row> {
  const { rows } = await tx.query<Row>(
    `UPDATE opening_balances SET ${set}, updated_at = ${NEXT_VERSION}
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
    [scope.tenantId, scope.companyId, id, ...params],
  );
  return rows[0] as Row;
}

export function audit(
  tx: PoolClient,
  scope: CompanyScope,
  action: AuditAction,
  id: string,
  before: AuditSnapshot | null,
  after: AuditSnapshot,
  flags?: readonly string[],
): Promise<void> {
  return writeAudit(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorType: 'USER',
    actorId: scope.userId,
    action,
    resourceType: 'opening_balance',
    resourceId: id,
    before,
    after,
    ...(flags === undefined ? {} : { flags }),
    correlationId: scope.correlationId,
  });
}
