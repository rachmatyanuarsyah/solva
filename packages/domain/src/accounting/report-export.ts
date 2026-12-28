/**
 * Unduhan CSV laporan — kontrak R1a `06` §8, `13` §8, `15` §6. Selain izin laporannya juga butuh
 * `accounting.export.create`; dibatasi `MAX_EXPORT_ROWS` dan diaudit.
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import { requirePermission, runQuery } from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { companyToday } from '../inventory/doc-common.js';
import { MAX_EXPORT_ROWS, csv } from './csv.js';

export interface ReportExport {
  readonly filename: string;
  readonly contentType: 'text/csv';
  readonly rowCount: number;
  readonly content: string;
}

export interface ReportSheet {
  readonly header: readonly string[];
  readonly rows: readonly string[][];
}

export function exportReport(
  call: DomainCall,
  permission: string,
  report: string,
  file: string,
  read: (tx: PoolClient, scope: CompanyScope, limit: number) => Promise<ReportSheet>,
): Promise<ReportExport> {
  return runQuery(
    call,
    permission,
    async (tx, scope) => {
      requirePermission(call.ctx, 'accounting.export.create');
      const { header, rows } = await read(tx, scope, MAX_EXPORT_ROWS + 1);
      if (rows.length > MAX_EXPORT_ROWS) {
        throw new AppError('VALIDATION_FAILED', 'Laporan terlalu besar', scope.correlationId, {
          reason: 'EXPORT_TOO_LARGE',
          maxRows: MAX_EXPORT_ROWS,
        });
      }
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'report.exported',
        resourceType: 'company',
        resourceId: scope.companyId,
        after: { report, rowCount: rows.length },
        correlationId: scope.correlationId,
      });
      return {
        filename: `${file}_${await companyToday(tx, scope)}.csv`,
        contentType: 'text/csv' as const,
        rowCount: rows.length,
        content: csv(header, rows),
      };
    },
    undefined,
    'snapshot',
  );
}
