/** `export.*` — kontrak R1a `16` §5.3, §6 (FR-008, SCR-033). */
import type { PoolClient } from 'pg';
import { AppError, forbidden, rateLimited, uuidv7 } from '@solva/shared';
import { auditStaff } from '../audit/audit.js';
import {
  FieldErrors,
  checkUuid,
  mapDatabaseError,
  requireCompanyScope,
  requirePermission,
  runMutation,
  runQuery,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import { pageArgs } from '../inventory/doc-common.js';
import { userNames } from '../rbac/enforce.js';
import type { ObjectStore } from '../storage/object-store.js';
import { EXPORT_PERMISSION, allowedDatasets } from './access.js';
import { EXPORT_DATASETS, EXPORT_DATASET_KEYS, isExportDataset } from './registry.js';
import type { ExportDataset } from './registry.js';

const URL_TTL_SECONDS = 300;
const MAX_DOWNLOADS_PER_HOUR = 10;

/** Hak pemohon saat ini; transaksinya tanpa konteks company (`access.ts`). */
async function currentDatasets(
  call: DomainCall,
  scope: CompanyScope,
): Promise<ReadonlySet<ExportDataset>> {
  requirePermission(call.ctx, EXPORT_PERMISSION);
  return withResolvedContext(call.pool, { ...call.ctx, companyId: null }, (tx) =>
    allowedDatasets(tx, scope),
  );
}

export interface ExportOption {
  readonly key: ExportDataset;
  readonly label: string;
  readonly description: string;
  readonly personal: boolean;
  readonly allowed: boolean;
}

export async function exportOptions(
  call: DomainCall,
): Promise<{ readonly items: readonly ExportOption[] }> {
  const allowed = await currentDatasets(call, requireCompanyScope(call.ctx));
  return {
    items: EXPORT_DATASET_KEYS.map((key) => {
      const spec = EXPORT_DATASETS[key];
      return {
        key,
        label: spec.label,
        description: spec.description,
        personal: 'personal' in spec,
        allowed: allowed.has(key),
      };
    }),
  };
}

export type ExportStatus = 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'EXPIRED';

export interface ExportJob {
  readonly id: string;
  readonly status: ExportStatus;
  readonly datasets: readonly { readonly key: string; readonly label: string }[];
  readonly requestedByName: string;
  /** Pemohonnya sendiri: hanya ia yang dapat mengunduh. */
  readonly mine: boolean;
  readonly createdAt: string;
  readonly finishedAt: string | null;
  readonly expiresAt: string | null;
  readonly sizeBytes: number | null;
  readonly rowCount: number | null;
  readonly errorCode: string | null;
}

/** `export.request` — hanya mengantre; worker yang mengerjakan. */
export async function requestExport(
  call: DomainCall & { readonly store: ObjectStore },
  input: { readonly datasets?: unknown; readonly idempotencyKey: string },
): Promise<{ readonly id: string }> {
  const scope = requireCompanyScope(call.ctx);
  const allowed = await currentDatasets(call, scope);
  const given = Array.isArray(input.datasets) ? (input.datasets as unknown[]) : [];
  const errors = new FieldErrors();
  if (given.length === 0) errors.add('datasets', 'Pilih minimal satu jenis data');
  else if (!given.every(isExportDataset)) errors.add('datasets', 'Jenis data tidak dikenal');
  errors.throwIfAny(scope.correlationId);
  const datasets = EXPORT_DATASET_KEYS.filter((d) => given.includes(d));
  if (datasets.some((d) => !allowed.has(d)))
    throw forbidden(scope.correlationId, 'Tidak berhak mengekspor salah satu jenis data ini');
  if (!call.store.shared) {
    throw new AppError(
      'INTEGRATION_NOT_CONFIGURED',
      'Penyimpanan berkas belum dikonfigurasi, jadi ekspor belum dapat dibuat',
      scope.correlationId,
    );
  }
  return runMutation(
    call,
    {
      operation: 'export.request',
      permission: EXPORT_PERMISSION,
      idempotencyKey: input.idempotencyKey,
      payload: { datasets },
    },
    async (tx) => {
      const id = uuidv7();
      const { rowCount } = await tx.query(
        `INSERT INTO export_jobs (id, tenant_id, company_id, requested_by, datasets)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, company_id) WHERE status IN ('QUEUED', 'RUNNING') DO NOTHING`,
        [id, scope.tenantId, scope.companyId, scope.userId, datasets],
      );
      if (rowCount !== 1) {
        throw new AppError(
          'CONFLICT',
          'Masih ada ekspor yang berjalan untuk company ini; tunggu sampai selesai',
          scope.correlationId,
          { reason: 'EXPORT_IN_PROGRESS' },
        );
      }
      await auditStaff(
        tx,
        scope,
        'export.requested',
        { type: 'export_job', id },
        { after: { datasets } },
      );
      return { result: { id } };
    },
  );
}

interface JobRow {
  id: string;
  status: ExportStatus;
  datasets: string[];
  requested_by: string;
  created_at: Date;
  finished_at: Date | null;
  expires_at: Date | null;
  size_bytes: string | null;
  row_count: string | null;
  error_code: string | null;
}

/** `READY` yang sudah lewat waktunya tampil `EXPIRED` walau pembersihan belum berjalan. */
const STATUS_SQL = `CASE WHEN status = 'READY' AND expires_at <= now() THEN 'EXPIRED' ELSE status END`;

/** `export.list` — riwayat company ini, terbaru dulu. */
export function listExports(
  call: DomainCall,
  input: { readonly cursor?: unknown; readonly limit?: unknown },
): Promise<{ readonly items: readonly ExportJob[]; readonly nextCursor: string | null }> {
  let page = { cursor: null as string | null, limit: 50 };
  return runQuery(
    call,
    EXPORT_PERMISSION,
    async (tx, scope) => {
      const { rows } = await tx.query<JobRow>(
        `SELECT id, ${STATUS_SQL} AS status, datasets, requested_by, created_at, finished_at,
                expires_at, size_bytes, row_count, error_code
           FROM export_jobs
          WHERE tenant_id = $1 AND company_id = $2
            AND ($3::uuid IS NULL OR (created_at, id) < (SELECT c.created_at, c.id FROM export_jobs c
                                   WHERE c.tenant_id = $1 AND c.company_id = $2 AND c.id = $3))
          ORDER BY created_at DESC, id DESC LIMIT $4`,
        [scope.tenantId, scope.companyId, page.cursor, page.limit + 1],
      );
      const shown = rows.slice(0, page.limit);
      const names = await userNames(
        tx,
        shown.map((r) => r.requested_by),
      );
      return {
        items: shown.map((r) => ({
          id: r.id,
          status: r.status,
          datasets: r.datasets.map((key) => ({
            key,
            label: isExportDataset(key) ? EXPORT_DATASETS[key].label : key,
          })),
          requestedByName: names.get(r.requested_by) ?? 'Pengguna',
          mine: r.requested_by === scope.userId,
          createdAt: r.created_at.toISOString(),
          finishedAt: r.finished_at?.toISOString() ?? null,
          expiresAt: r.expires_at?.toISOString() ?? null,
          sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
          rowCount: r.row_count === null ? null : Number(r.row_count),
          errorCode: r.error_code,
        })),
        nextCursor: rows.length > page.limit ? (shown.at(-1) as JobRow).id : null,
      };
    },
    (errors) => {
      page = pageArgs(errors, input);
    },
  );
}

/**
 * `export.downloadUrl` — URL 5 menit, hanya untuk pemohonnya, dengan hak yang diperiksa ulang dan
 * audit yang sudah tersimpan sebelum URL dibuat (`16` §5.3 [K]).
 */
export async function exportDownloadUrl(
  call: DomainCall & { readonly store: ObjectStore },
  input: { readonly exportJobId: string },
): Promise<{ readonly url: string; readonly expiresInSeconds: number }> {
  const scope = requireCompanyScope(call.ctx);
  const allowed = await currentDatasets(call, scope);
  const errors = new FieldErrors();
  checkUuid(errors, 'exportJobId', input.exportJobId);
  errors.throwIfAny(scope.correlationId);
  const file = await grantDownload(call, scope, input.exportJobId.toLowerCase(), allowed);
  const url = await call.store.presignGet(file.key, URL_TTL_SECONDS, {
    contentType: 'application/zip',
    contentDisposition: `attachment; filename="ekspor-solva-${file.day}.zip"`,
  });
  return { url, expiresInSeconds: URL_TTL_SECONDS };
}

async function grantDownload(
  call: DomainCall,
  scope: CompanyScope,
  id: string,
  allowed: ReadonlySet<ExportDataset>,
): Promise<{ readonly key: string; readonly day: string }> {
  try {
    return await withResolvedContext(call.pool, call.ctx, async (tx: PoolClient) => {
      // Kunci baris: dua klik bersamaan tidak dapat melewati batas per jam.
      const { rows } = await tx.query<{
        requested_by: string;
        datasets: ExportDataset[];
        status: ExportStatus;
        object_key: string | null;
        day: string;
      }>(
        `SELECT requested_by, datasets, ${STATUS_SQL} AS status, object_key,
                to_char(created_at AT TIME ZONE (SELECT timezone FROM companies
                  WHERE tenant_id = $1 AND id = $2), 'YYYY-MM-DD') AS day
           FROM export_jobs WHERE tenant_id = $1 AND company_id = $2 AND id = $3 FOR UPDATE`,
        [scope.tenantId, scope.companyId, id],
      );
      const job = rows[0];
      if (job === undefined)
        throw new AppError('NOT_FOUND', 'Ekspor tidak ditemukan', scope.correlationId);
      if (job.requested_by !== scope.userId || job.datasets.some((d) => !allowed.has(d)))
        throw forbidden(scope.correlationId, 'Tidak berhak mengunduh ekspor ini');
      if (job.status !== 'READY' || job.object_key === null) {
        throw new AppError(
          'CONFLICT',
          job.status === 'EXPIRED'
            ? 'Berkas sudah lewat 24 jam dan dihapus; minta ekspor baru'
            : 'Berkas belum siap diunduh',
          scope.correlationId,
          { reason: job.status === 'EXPIRED' ? 'EXPORT_EXPIRED' : 'EXPORT_NOT_READY' },
        );
      }
      const { rows: used } = await tx.query<{ n: number; wait: number }>(
        `SELECT count(*)::int AS n,
                greatest(1, ceil(extract(epoch FROM min(created_at) + interval '1 hour' - now())))::int
                  AS wait
           FROM audit_logs
          WHERE tenant_id = $1 AND company_id = $2 AND action = 'export.downloaded'
            AND resource_id = $3 AND created_at > now() - interval '1 hour'`,
        [scope.tenantId, scope.companyId, id],
      );
      const usage = used[0] as { n: number; wait: number };
      if (usage.n >= MAX_DOWNLOADS_PER_HOUR) throw rateLimited(scope.correlationId, usage.wait);
      await auditStaff(
        tx,
        scope,
        'export.downloaded',
        { type: 'export_job', id },
        { after: { datasets: job.datasets } },
      );
      return { key: job.object_key, day: job.day };
    });
  } catch (error) {
    return mapDatabaseError(error, scope.correlationId);
  }
}
