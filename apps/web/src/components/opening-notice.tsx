/**
 * Peringatan sebelum transaksi pertama — kontrak R1a `14` §7 (DEC-R1A-80). Dipasang di dalam
 * konfirmasi, jadi statusnya selalu dibaca saat konfirmasi dibuka. Transaksi tidak ditahan.
 */
import { OPENING_PROCEDURES } from '../lib/contracts-opening.js';
import type { OpeningList } from '../lib/contracts-opening.js';
import { isPermissionError } from '../lib/errors.js';
import { formatMonth } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useQueryProcedure } from '../lib/use-procedure.js';
import { Banner } from './states.js';

function Checking(): JSX.Element {
  return (
    <p className="small muted" role="status">
      Memeriksa status saldo awal…
    </p>
  );
}

function CheckFailed({
  children,
  onRetry,
}: {
  readonly children: string;
  readonly onRetry: () => void;
}): JSX.Element {
  return (
    <Banner tone="warning" title="Status saldo awal tidak dapat diperiksa">
      <p>{children}</p>
      <button type="button" className="btn btn-sm" onClick={onRetry}>
        Periksa lagi
      </button>
    </Banner>
  );
}

/** Transaksi yang menutup saldo awal: pembayaran, stok, dan tagihan kurir. */
export function OpeningBalanceWarning(): JSX.Element | null {
  const notice = useQueryProcedure<{ readonly possible: boolean }>(OPENING_PROCEDURES.notice, {});
  if (notice.loading && notice.data === null) return <Checking />;
  if (notice.error !== null && !isPermissionError(notice.error)) {
    return (
      <CheckFailed onRetry={notice.reload}>
        Bila saldo awal belum diposting, transaksi ini membuatnya tidak dapat dimasukkan lagi.
      </CheckFailed>
    );
  }
  if (notice.data?.possible !== true) return null;
  return (
    <Banner tone="warning" title="Saldo awal belum diposting">
      <p>Setelah transaksi ini, saldo awal tidak dapat dimasukkan lagi.</p>
    </Banner>
  );
}

/** Jurnal manual pertama tidak menutup saldo awal, tetapi mengunci awal pembukuan. */
export function FirstJournalWarning(): JSX.Element | null {
  const { hasPermission } = useSession();
  const { data, loading, error, reload } = useQueryProcedure<OpeningList>(
    OPENING_PROCEDURES.list,
    {},
    hasPermission('accounting.read'),
  );
  if (loading && data === null) return <Checking />;
  if (error !== null && !isPermissionError(error)) {
    return (
      <CheckFailed onRetry={reload}>
        Bila ini jurnal pertama, saldo awal nanti tidak dapat bertanggal sebelum bulan periode
        pertama.
      </CheckFailed>
    );
  }
  if (data === null || data.blocker !== null || data.locked) return null;
  return (
    <Banner tone="warning" title="Jurnal pertama mengunci awal pembukuan">
      <p>
        Setelah ini saldo awal tidak dapat bertanggal sebelum {formatMonth(data.firstPeriodStart)}.
      </p>
    </Banner>
  );
}
