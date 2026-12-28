/**
 * Procedure rekonsiliasi dan hitung ulang — kontrak R1a `15` §5, §7 (SCR-022).
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import { skuLabelsForInventory } from '../catalog/inventory-lock.js';
import { checkUuid, iso, requirePermission, runMutation, runQuery } from '../catalog/mutation.js';
import type { CompanyScope, DomainCall, FieldErrors } from '../catalog/mutation.js';
import { COST_READ, mapDocumentError, notFound, pageArgs } from '../inventory/doc-common.js';
import { applyPoolRebuild, planPoolRebuild } from '../inventory/projection.js';
import type { ProjectionState, RebuildPlan, RebuildProblem } from '../inventory/projection.js';
import { locationLabels, warehouseLabels } from '../inventory/reservations.js';
import { userNames } from '../rbac/enforce.js';
import { companyWide } from '../order/admin.js';
import { CHECK_CODES } from './checks.js';
import type { CheckCode } from './checks.js';
import { insertRun } from './worker.js';
import type { RunTrigger } from './worker.js';

const RUN = 'inventory.reconciliation.run';
const READ_RUNS = 'inventory.reconciliation.read';
const REBUILD = 'inventory.projection.rebuild';

export interface ReconciliationRun {
  readonly runId: string;
  readonly trigger: RunTrigger;
  /** `WAITING` = belum pernah dikerjakan worker. */
  readonly status: 'WAITING' | 'RUNNING' | 'PASSED' | 'FAILED';
  readonly requestedAt: string;
  readonly requestedByName: string | null;
  readonly finishedAt: string | null;
  readonly checkedPools: number | null;
  readonly exceptionCount: number | null;
  /** Jumlah selisih per kode; `null` selama belum selesai atau `INTERNAL`. */
  readonly exceptionsByCheck: Readonly<Record<string, number>> | null;
  /** `INTERNAL` = pemeriksaannya sendiri tidak selesai. */
  readonly errorCode: string | null;
}

interface RunRow {
  id: string;
  trigger: RunTrigger;
  status: 'RUNNING' | 'PASSED' | 'FAILED';
  attempts: number;
  started_at: Date;
  requested_by: string | null;
  finished_at: Date | null;
  checked_pools: number | null;
  exception_count: number | null;
  exceptions_by_check: Record<string, number> | null;
  error_code: string | null;
}

const RUN_COLUMNS = `id, trigger, status, attempts, started_at, requested_by, finished_at,
  checked_pools, exception_count, exceptions_by_check, error_code`;

async function describe(tx: PoolClient, rows: readonly RunRow[]): Promise<ReconciliationRun[]> {
  const names = await userNames(
    tx,
    rows.map((r) => r.requested_by),
  );
  return rows.map((r) => ({
    runId: r.id,
    trigger: r.trigger,
    status: r.status === 'RUNNING' && r.attempts === 0 ? 'WAITING' : r.status,
    requestedAt: r.started_at.toISOString(),
    requestedByName: r.requested_by === null ? null : (names.get(r.requested_by) ?? ''),
    finishedAt: iso(r.finished_at),
    checkedPools: r.checked_pools,
    exceptionCount: r.exception_count,
    exceptionsByCheck: r.exceptions_by_check,
    errorCode: r.error_code,
  }));
}

/** `inventory.reconciliation.run` — antrekan, atau kembalikan run manual yang masih menunggu. */
export function requestReconciliation(
  call: DomainCall,
  input: { readonly idempotencyKey: string },
): Promise<{ readonly runId: string }> {
  return runMutation(
    call,
    {
      operation: 'inventory.reconciliation.run',
      permission: RUN,
      idempotencyKey: input.idempotencyKey,
      payload: {},
    },
    async (tx, scope) => {
      // Permintaan bersamaan diantrekan, sehingga yang kedua melihat run milik yang pertama.
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('reconciliation-request:' || $1, 0))`,
        [scope.companyId],
      );
      // Baris terkunci: worker yang sedang mengklaimnya selesai dulu, lalu ia bukan lagi menunggu.
      const { rows } = await tx.query<{ id: string }>(
        `SELECT id FROM inventory_reconciliation_runs
          WHERE tenant_id = $1 AND company_id = $2 AND status = 'RUNNING' AND attempts = 0
            AND trigger = 'MANUAL'
          ORDER BY started_at LIMIT 1 FOR UPDATE`,
        [scope.tenantId, scope.companyId],
      );
      if (rows[0] !== undefined) return { result: { runId: rows[0].id } };
      const runId = await insertRun(tx, scope, { trigger: 'MANUAL', requestedBy: scope.userId });
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'inventory.reconciliation.requested',
        resourceType: 'reconciliation_run',
        resourceId: runId,
        correlationId: scope.correlationId,
      });
      return { result: { runId } };
    },
  );
}

/** `inventory.reconciliation.listRuns` — terbaru dulu. */
export function listReconciliationRuns(
  call: DomainCall,
  input: { readonly cursor?: unknown; readonly limit?: unknown } = {},
): Promise<{ readonly items: readonly ReconciliationRun[]; readonly nextCursor: string | null }> {
  let page = { cursor: null as string | null, limit: 50 };
  return runQuery(
    call,
    READ_RUNS,
    async (tx, scope) => {
      const { rows } = await tx.query<RunRow>(
        `SELECT ${RUN_COLUMNS} FROM inventory_reconciliation_runs
          WHERE tenant_id = $1 AND company_id = $2
            AND ($3::uuid IS NULL OR (started_at, id) < (
              SELECT started_at, id FROM inventory_reconciliation_runs
               WHERE tenant_id = $1 AND company_id = $2 AND id = $3))
          ORDER BY started_at DESC, id DESC LIMIT $4`,
        [scope.tenantId, scope.companyId, page.cursor, page.limit + 1],
      );
      const items = await describe(tx, rows.slice(0, page.limit));
      return {
        items,
        nextCursor: rows.length > page.limit ? (items.at(-1)?.runId ?? null) : null,
      };
    },
    (errors) => {
      page = pageArgs(errors, input);
    },
  );
}

async function readRun(tx: PoolClient, scope: CompanyScope, runId: string): Promise<RunRow> {
  const { rows } = await tx.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM inventory_reconciliation_runs
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
    [scope.tenantId, scope.companyId, runId],
  );
  if (rows[0] === undefined) throw notFound(scope.correlationId, 'Pemeriksaan');
  return rows[0];
}

/** `inventory.reconciliation.getRun`. */
export function getReconciliationRun(
  call: DomainCall,
  input: { readonly runId: string },
): Promise<ReconciliationRun> {
  return runQuery(
    call,
    READ_RUNS,
    async (tx, scope) =>
      (await describe(tx, [await readRun(tx, scope, input.runId)]))[0] as ReconciliationRun,
    (errors) => checkUuid(errors, 'runId', input.runId),
  );
}

export interface ReconciliationException {
  readonly position: number;
  readonly check: CheckCode;
  readonly warehouseId: string | null;
  readonly warehouseName: string | null;
  readonly skuId: string | null;
  readonly skuCode: string | null;
  readonly skuName: string | null;
  readonly locationCode: string | null;
  /** Bagian pemeriksaan yang gagal; untuk R-11 = purpose. */
  readonly part: string | null;
  /** `null` = tidak berhak melihat angkanya (`amountHidden`). */
  readonly expected: string | null;
  readonly actual: string | null;
  readonly amountHidden: boolean;
  readonly movementIds: readonly string[];
  readonly costLedgerId: string | null;
}

/** Izin untuk melihat angka satu selisih (`15` §7); `null` = cukup izin baca rekonsiliasi. */
function amountPermission(check: CheckCode, part: string | null): string | null {
  if (check === 'R-11') return 'accounting.read';
  if (check === 'R-05' || check === 'R-08') return COST_READ;
  if (part === 'RUNNING_VALUE' || (check === 'R-09' && part === 'VALUE')) return COST_READ;
  return null;
}

/** `inventory.reconciliation.listExceptions` — urutan pemeriksaan; kursor = posisi. */
export function listReconciliationExceptions(
  call: DomainCall,
  input: {
    readonly runId: string;
    readonly check?: unknown;
    readonly cursor?: unknown;
    readonly limit?: unknown;
  },
): Promise<{
  readonly items: readonly ReconciliationException[];
  readonly nextCursor: number | null;
}> {
  let limit = 50;
  let after = 0;
  return runQuery(
    call,
    READ_RUNS,
    async (tx, scope) => {
      await readRun(tx, scope, input.runId);
      const { rows } = await tx.query<{
        position: number;
        check_code: CheckCode;
        warehouse_id: string | null;
        sku_id: string | null;
        expected: string;
        actual: string;
        detail: Record<string, unknown>;
      }>(
        `SELECT position, check_code, warehouse_id, sku_id, expected::text, actual::text, detail
           FROM inventory_reconciliation_exceptions
          WHERE tenant_id = $1 AND company_id = $2 AND run_id = $3 AND position > $4
            AND ($5::text IS NULL OR check_code = $5)
          ORDER BY position LIMIT $6`,
        [scope.tenantId, scope.companyId, input.runId, after, input.check ?? null, limit + 1],
      );
      const page = rows.slice(0, limit);
      const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
      const present = (list: readonly (string | null)[]): string[] =>
        list.filter((v): v is string => v !== null);
      const skus = await skuLabelsForInventory(tx, present(page.map((r) => r.sku_id)));
      const warehouses = await warehouseLabels(tx, present(page.map((r) => r.warehouse_id)));
      const locations = await locationLabels(
        tx,
        present(page.map((r) => text(r.detail['locationId']))),
      );
      return {
        items: page.map((r) => {
          const part = text(r.detail['purpose']) ?? text(r.detail['part']);
          const need = amountPermission(r.check_code, part);
          const visible = need === null || companyWide(call.ctx, need);
          const sku = r.sku_id === null ? undefined : skus.get(r.sku_id);
          const movementId = text(r.detail['movementId']);
          return {
            position: r.position,
            check: r.check_code,
            warehouseId: r.warehouse_id,
            warehouseName:
              r.warehouse_id === null ? null : (warehouses.get(r.warehouse_id)?.name ?? ''),
            skuId: r.sku_id,
            skuCode: sku?.skuCode ?? null,
            skuName: sku?.name ?? null,
            locationCode: locations.get(text(r.detail['locationId']) ?? '') ?? null,
            part,
            expected: visible ? r.expected : null,
            actual: visible ? r.actual : null,
            amountHidden: !visible,
            movementIds: Array.isArray(r.detail['movementIds'])
              ? (r.detail['movementIds'] as string[])
              : movementId === null
                ? []
                : [movementId],
            costLedgerId: text(r.detail['costLedgerId']),
          };
        }),
        nextCursor: rows.length > limit ? (page.at(-1)?.position ?? null) : null,
      };
    },
    (errors) => {
      checkUuid(errors, 'runId', input.runId);
      limit = pageArgs(errors, { limit: input.limit }).limit;
      if (input.cursor !== undefined && input.cursor !== null) {
        if (Number.isInteger(input.cursor) && (input.cursor as number) >= 1)
          after = input.cursor as number;
        else errors.add('cursor', 'Cursor tidak sah');
      }
      if (
        input.check !== undefined &&
        input.check !== null &&
        !(CHECK_CODES as readonly unknown[]).includes(input.check)
      )
        errors.add('check', 'Kode pemeriksaan tidak dikenal');
    },
  );
}

// ---------------------------------------------------------------------------
// Hitung ulang proyeksi
// ---------------------------------------------------------------------------

export interface PoolInput {
  readonly warehouseId: string;
  readonly skuId: string;
}

type NamedState = Omit<ProjectionState, 'locations'> & {
  readonly locations: readonly {
    readonly locationId: string;
    readonly locationCode: string;
    readonly quantity: string;
  }[];
};

export interface RebuildPreview {
  readonly warehouseId: string;
  readonly skuId: string;
  readonly before: NamedState;
  readonly after: NamedState;
  readonly changed: boolean;
  readonly problem: RebuildProblem | null;
  /** Kode lokasi untuk `problem.locations`. */
  readonly locationCodes: Readonly<Record<string, string>>;
}

const checkPool =
  (input: PoolInput) =>
  (errors: FieldErrors): void => {
    checkUuid(errors, 'warehouseId', input.warehouseId);
    checkUuid(errors, 'skuId', input.skuId);
  };

const poolOf = (input: PoolInput): PoolInput => ({
  warehouseId: input.warehouseId.toLowerCase(),
  skuId: input.skuId.toLowerCase(),
});

async function present(
  tx: PoolClient,
  pool: PoolInput,
  plan: RebuildPlan,
): Promise<RebuildPreview> {
  const short = plan.problem?.code === 'REBUILD_BELOW_ZERO' ? plan.problem.locations : [];
  const codes = await locationLabels(
    tx,
    [...plan.before.locations, ...plan.after.locations, ...short].map((l) => l.locationId),
  );
  const named = (s: ProjectionState): NamedState => ({
    ...s,
    locations: s.locations.map((l) => ({
      ...l,
      locationCode: codes.get(l.locationId) ?? '',
    })),
  });
  return {
    ...pool,
    before: named(plan.before),
    after: named(plan.after),
    changed: plan.changed,
    problem: plan.problem,
    locationCodes: Object.fromEntries(
      short.map((l) => [l.locationId, codes.get(l.locationId) ?? '']),
    ),
  };
}

/** `inventory.admin.previewRebuild` — nilai sebelum dan sesudah, tanpa menulis. */
export function previewProjectionRebuild(
  call: DomainCall,
  input: PoolInput,
): Promise<RebuildPreview> {
  return runQuery(
    call,
    REBUILD,
    async (tx, scope) => {
      const pool = poolOf(input);
      const plan = await planPoolRebuild(tx, scope, pool, false);
      if (plan === null) throw notFound(scope.correlationId, 'Stok barang di gudang ini');
      return present(tx, pool, plan);
    },
    (errors) => {
      requirePermission(call.ctx, COST_READ);
      checkPool(input)(errors);
    },
  );
}

const PROBLEM_MESSAGE: Readonly<Record<RebuildProblem['code'], string>> = {
  LEDGER_INCONSISTENT:
    'Riwayat stok dan riwayat nilai barang ini tidak cocok, jadi saldo tidak dapat dihitung ulang',
  REBUILD_BELOW_ZERO: 'Hasil hitung ulang kurang dari nol; koreksi dulu dengan adjustment masuk',
  REBUILD_BELOW_RESERVED:
    'Hasil hitung ulang lebih kecil dari stok yang dipesan; batalkan pesanannya atau koreksi dulu',
};

/** `inventory.admin.rebuildProjections` (`15` §5.1): satu pool, beralasan, diaudit. */
export function rebuildProjection(
  call: DomainCall,
  input: PoolInput & { readonly reason: string; readonly idempotencyKey: string },
): Promise<RebuildPreview & { readonly runId: string | null }> {
  const { idempotencyKey, ...payload } = input;
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  return runMutation<RebuildPreview & { readonly runId: string | null }>(
    call,
    {
      operation: 'inventory.admin.rebuildProjections',
      permission: REBUILD,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapDocumentError,
      validate: (errors) => {
        requirePermission(call.ctx, COST_READ);
        checkPool(input)(errors);
        if ([...reason].length < 3 || [...reason].length > 500)
          errors.add('reason', 'Alasan 3–500 karakter');
      },
    },
    async (tx, scope) => {
      const pool = poolOf(input);
      const plan = await planPoolRebuild(tx, scope, pool, true);
      if (plan === null) throw notFound(scope.correlationId, 'Stok barang di gudang ini');
      if (plan.problem !== null) {
        const { code, ...numbers } = plan.problem;
        throw new AppError('CONFLICT', PROBLEM_MESSAGE[code], scope.correlationId, {
          reason: code,
          ...numbers,
        });
      }
      const preview = await present(tx, pool, plan);
      if (!plan.changed) return { result: { ...preview, runId: null } };
      await applyPoolRebuild(tx, scope, pool, plan, reason);
      const runId = await insertRun(tx, scope, { trigger: 'REBUILD', requestedBy: scope.userId });
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'inventory.projection.rebuilt',
        resourceType: 'inventory_balance',
        resourceId: pool.skuId,
        before: { ...pool, ...plan.before },
        after: { ...pool, ...plan.after, reason, runId },
        correlationId: scope.correlationId,
      });
      return {
        result: { ...preview, runId },
        events: [
          {
            eventName: 'inventory.projection.rebuilt',
            aggregateType: 'inventory_balance',
            aggregateId: pool.skuId,
            payload: { ...pool, before: plan.before, after: plan.after },
          },
        ],
      };
    },
  );
}
