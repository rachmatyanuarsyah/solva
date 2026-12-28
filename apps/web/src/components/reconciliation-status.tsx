/** Status pemeriksaan terakhir (kontrak R1a `15` §7): dipakai SCR-022 dan dashboard. */
import { useEffect, useRef } from 'react';
import {
  RECONCILIATION_PROCEDURES,
  isPending,
  runStatus,
  runTrigger,
  type ReconciliationRun,
} from '../lib/contracts-reconciliation.js';
import type { Page } from '../lib/contracts-inventory.js';
import { isApiError, isPermissionError } from '../lib/errors.js';
import { formatDateTime } from '../lib/format.js';
import { useQueryProcedure } from '../lib/use-procedure.js';
import type { QueryState } from '../lib/use-procedure.js';
import { AsyncBoundary, Badge } from './states.js';

const POLL_MS = 5_000;
const MAX_RETRY_MS = 60_000;

const isDenied = (error: unknown): boolean =>
  isPermissionError(error) || (isApiError(error) && error.code === 'UNAUTHORIZED');

/**
 * Run terbaru; dimuat ulang berkala selama masih menunggu atau diperiksa. Galat sesaat (mis. server
 * dimulai ulang) tidak menghentikannya: hasil terakhir tetap tampil dan dicoba lagi makin jarang.
 */
export function useLatestRun(): QueryState<Page<ReconciliationRun>> {
  const latest = useQueryProcedure<Page<ReconciliationRun>>(RECONCILIATION_PROCEDURES.listRuns, {
    limit: 1,
  });
  const last = useRef<Page<ReconciliationRun> | null>(null);
  const failures = useRef(0);
  const { reload, loading, error, data } = latest;
  if (data !== null) last.current = data;
  const retry = error !== null && !isDenied(error);
  const run = data?.items[0];
  const waiting = run !== undefined && isPending(run);
  useEffect(() => {
    if (loading) return undefined;
    failures.current = retry ? failures.current + 1 : 0;
    if (!waiting && !retry) return undefined;
    const t = setTimeout(reload, Math.min(POLL_MS * 2 ** failures.current, MAX_RETRY_MS));
    return () => clearTimeout(t);
  }, [waiting, retry, loading, reload]);
  return retry && last.current !== null ? { ...latest, error: null, data: last.current } : latest;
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
          {run.errorCode !== null && (
            <p className="small muted">
              Nomor pemeriksaan <span className="mono">{run.runId}</span>
            </p>
          )}
        </div>
      )}
    </AsyncBoundary>
  );
}
