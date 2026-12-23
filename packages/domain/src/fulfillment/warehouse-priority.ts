/**
 * Prioritas gudang per storefront — `fulfillment.warehousePriority.get/set`
 * (kontrak R1a `11` §2.7, FR-075, DEC-R1A-39).
 *
 * Disimpan di `config_parameters` (`fulfillment.warehouse_priority`, scope STOREFRONT). Daftar
 * kosong menghapus baris (kembali ke gudang default company). Perubahan diaudit
 * `config.parameter.updated` dan menerbitkan `config.parameter_changed` (invalidasi cache HTML
 * storefront, `08` §5).
 */
import { AppError } from '@solva/shared';
import { checkUuid, runMutation, runQuery } from '../catalog/mutation.js';
import type { DomainCall } from '../catalog/mutation.js';
import { writeAudit } from '../audit/audit.js';
import { readWarehousePriority, setParameter } from '../registry/parameters.js';
import { listCompanyStorefronts } from '../storefront/sites.js';

const KEY = 'fulfillment.warehouse_priority';
const MAX_WAREHOUSES = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WarehousePriorityView {
  readonly storefrontId: string;
  /** Daftar tersimpan; [] = gudang default company. */
  readonly warehouseIds: readonly string[];
  readonly version: number;
}

export function getWarehousePriority(
  call: DomainCall,
  input: { readonly storefrontId: string },
): Promise<WarehousePriorityView> {
  return runQuery(
    call,
    'config.read',
    async (tx, scope) => {
      const id = input.storefrontId.toLowerCase();
      const own = await listCompanyStorefronts(tx);
      if (!own.some((s) => s.id === id)) {
        throw new AppError('NOT_FOUND', 'Storefront tidak ditemukan', scope.correlationId);
      }
      const p = await readWarehousePriority(tx, id);
      return { storefrontId: id, warehouseIds: p.warehouseIds, version: p.version };
    },
    (errors) => checkUuid(errors, 'storefrontId', input.storefrontId),
  );
}

export interface SetWarehousePriorityInput {
  readonly storefrontId: string;
  readonly warehouseIds: readonly string[];
  /** Versi yang ditinjau (0 = belum pernah disimpan). */
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

export function setWarehousePriority(
  call: DomainCall,
  input: SetWarehousePriorityInput,
): Promise<WarehousePriorityView> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'fulfillment.warehousePriority.set',
      permission: 'config.manage',
      idempotencyKey,
      payload,
      validate: (errors) => {
        checkUuid(errors, 'storefrontId', input.storefrontId);
        const ids: unknown = input.warehouseIds;
        if (
          !Array.isArray(ids) ||
          ids.length > MAX_WAREHOUSES ||
          ids.some((x) => typeof x !== 'string' || !UUID_RE.test(x))
        ) {
          errors.add('warehouseIds', `0–${String(MAX_WAREHOUSES)} UUID gudang`);
        } else if (new Set(ids.map((x: string) => x.toLowerCase())).size !== ids.length) {
          errors.add('warehouseIds', 'Gudang ganda');
        }
        if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0) {
          errors.add('expectedVersion', 'Bilangan bulat ≥ 0');
        }
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const storefrontId = input.storefrontId.toLowerCase();
      const ids = input.warehouseIds.map((x) => x.toLowerCase());
      const own = await listCompanyStorefronts(tx);
      if (!own.some((s) => s.id === storefrontId)) {
        throw new AppError('NOT_FOUND', 'Storefront tidak ditemukan', cid);
      }
      // Baris tersimpan dikunci supaya dua admin tidak saling menimpa.
      await tx.query(
        `SELECT 1 FROM config_parameters
          WHERE parameter_key = $1 AND storefront_id = $2 FOR UPDATE`,
        [KEY, storefrontId],
      );
      const before = await readWarehousePriority(tx, storefrontId);
      if (before.version !== input.expectedVersion) {
        throw new AppError('CONFLICT', 'Prioritas gudang sudah diubah; muat ulang', cid, {
          reason: 'STALE_SETTING',
        });
      }
      if (ids.length > 0) {
        const { rows } = await tx.query<{ id: string }>(
          `SELECT id FROM warehouses
            WHERE id = ANY($1::uuid[]) AND warehouse_type = 'PHYSICAL' AND is_sellable
              AND status = 'ACTIVE'`,
          [ids],
        );
        const ok = new Set(rows.map((r) => r.id));
        const bad = ids.filter((id) => !ok.has(id));
        if (bad.length > 0) {
          throw new AppError(
            'VALIDATION_FAILED',
            'Gudang tidak dapat dipakai untuk penjualan',
            cid,
            {
              fieldErrors: { warehouseIds: ['Gudang wajib PHYSICAL, dapat dijual, dan aktif'] },
            },
          );
        }
      }
      let version: number;
      if (ids.length === 0) {
        await tx.query(
          `DELETE FROM config_parameters WHERE parameter_key = $1 AND storefront_id = $2`,
          [KEY, storefrontId],
        );
        version = 0;
      } else {
        const saved = await setParameter(tx, {
          tenantId: scope.tenantId,
          companyId: scope.companyId,
          storefrontId,
          parameterKey: KEY,
          value: ids,
          updatedBy: scope.userId,
          correlationId: cid,
        });
        version = saved.version;
      }
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'config.parameter.updated',
        resourceType: 'storefront',
        resourceId: storefrontId,
        before: { parameterKey: KEY, warehouseIds: before.warehouseIds },
        after: { parameterKey: KEY, warehouseIds: ids },
        correlationId: cid,
      });
      return {
        result: { storefrontId, warehouseIds: ids, version },
        events: [
          {
            eventName: 'config.parameter_changed',
            aggregateType: 'storefront',
            aggregateId: storefrontId,
            payload: { parameterKey: KEY, storefrontId },
          },
        ],
      };
    },
  );
}
