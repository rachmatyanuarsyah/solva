/** Status pemeriksaan terakhir (kontrak R1a `15` §7): dipakai SCR-022 dan dashboard. */
import { useEffect } from 'react';
import {
  RECONCILIATION_PROCEDURES,
  isPending,
  runStatus,
  runTrigger,
  type ReconciliationRun,
} from '../lib/contracts-reconciliation.js';
import type { Page } from '../lib/contracts-inventory.js';
import { formatDateTime } from '../lib/format.js';
import { useQueryProcedure } from '../lib/use-procedure.js';
import type { QueryState } from '../lib/use-procedure.js';
import { AsyncBoundary, Badge } from './states.js';

const POLL_MS = 5_000;

/** Run terbaru; dimuat ulang berkala selama masih menunggu atau diperiksa. */
export function useLatestRun(): QueryState<Page<ReconciliationRun>> {
  const latest = useQueryProcedure<Page<ReconciliationRun>>(RECONCILIATION_PROCEDURES.listRuns, {
    limit: 1,
  });
  const run = latest.data?.items[0];
  const waiting = run !== undefined && isPending(run);
  const { reload, loading } = latest;
  useEffect(() => {
    if (!waiting || loading) return undefined;
    const t = setTimeout(reload, POLL_MS);
    return () => clearTimeout(t);
  }, [waiting, loading, reload]);
  return latest;
}

const outcome = (run: ReconciliationRun): string => {
  switch (run.status) {
    case 'WAITING':
      return 'Menunggu giliran. Hasilnya tampil di sini.';
    case 'RUNNING':
      return 'Sedang diperiksa. Hasilnya tampil di sini.';
    case 'PASSED':
      return `${String(run.checkedPools ?? 0)} barang per gudang diperiksa, semuanya cocok.`;
    default:
      return run.errorCode === null
        ? `${String(run.exceptionCount ?? 0)} selisih ditemukan. Tidak ada data yang diubah otomatis.`
        : 'Pemeriksaan tidak dapat diselesaikan. Coba periksa lagi; bila berulang, hubungi dukungan.';
  }
};

export function LatestRun({
  latest,
  timeZone,
}: {
  readonly latest: QueryState<Page<ReconciliationRun>>;
  readonly timeZone: string;
}): JSX.Element {
  const run = latest.data?.items[0];
  return (
    <AsyncBoundary
      loading={latest.loading && latest.data === null}
      error={latest.error}
      isEmpty={run === undefined}
      emptyTitle="Belum pernah diperiksa"
      emptyText="Pemeriksaan berjalan otomatis setiap hari."
      onRetry={latest.reload}
    >
      {run !== undefined && (
        <div className="stack-sm" role="status">
          <div className="row">
            <Badge tone={runStatus(run).tone}>{runStatus(run).label}</Badge>
            <span className="small muted">
              {formatDateTime(run.finishedAt ?? run.requestedAt, timeZone)} · {runTrigger(run)}
            </span>
          </div>
          <p>{outcome(run)}</p>
        </div>
      )}
    </AsyncBoundary>
  );
}
