/**
 * SCR-022 — rekonsiliasi stok dan pembukuan (kontrak R1a `15` §5, §7): status, "Periksa sekarang",
 * riwayat, daftar selisih dengan jalan keluarnya, dan hitung ulang satu barang di satu gudang.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import {
  CHECK_LABEL,
  RECONCILIATION_PROCEDURES,
  amountText,
  hasLeftoverValue,
  partLabel,
  problemSteps,
  purposeLabel,
  remedy,
  runStatus,
  runTrigger,
  type ProjectionState,
  type RebuildPreview,
  type ReconciliationException,
  type ReconciliationRun,
} from '../lib/contracts-reconciliation.js';
import type { Page } from '../lib/contracts-inventory.js';
import { formatDateTime, formatQuantity, formatRupiah } from '../lib/format.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { ConfirmBar, Field, FormError } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { LatestRun, useLatestRun } from '../components/reconciliation-status.js';
import { AsyncBoundary, Badge, Banner, Spinner } from '../components/states.js';

export function ReconciliationCard({ tz }: { readonly tz: string }): JSX.Element {
  const { hasPermission } = useSession();
  const latest = useLatestRun();
  const [notice, setNotice] = useState('');
  const [shown, setShown] = useState<ReconciliationRun | null>(null);
  const request = useMutationProcedure<Record<string, never>, { runId: string }>(
    RECONCILIATION_PROCEDURES.run,
    { idempotent: true },
  );
  const run = latest.data?.items[0] ?? null;
  // Setiap hasil baru yang gagal langsung ditampilkan; hasil lulus menutup daftar yang lama.
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (run === null || run.finishedAt === null || seen.current === run.runId) return;
    seen.current = run.runId;
    setNotice('');
    setShown(run.status === 'FAILED' && run.errorCode === null ? run : null);
  }, [run]);
  const { reload } = latest;
  const queued = useCallback(
    (message: string): void => {
      setNotice(message);
      reload();
    },
    [reload],
  );
  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Rekonsiliasi</h2>
          {hasPermission('inventory.reconciliation.run') && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={request.pending}
              onClick={() =>
                void request.run({}).then((r) => {
                  if (r !== null) queued('Pemeriksaan diantrekan.');
                })
              }
            >
              {request.pending ? <Spinner /> : null}
              {request.pending ? 'Mengantrekan…' : 'Periksa sekarang'}
            </button>
          )}
        </div>
        <div className="card-body stack">
          <p className="small muted">
            Mencocokkan stok, reservasi, dan nilai persediaan dengan riwayatnya, serta deposit,
            titipan, dan utang dengan buku besar. Berjalan otomatis setiap hari dan tidak mengubah
            data.
          </p>
          <FormError error={request.error} fields={[]} />
          <p role="status" className="small" hidden={notice === ''}>
            {notice}
          </p>
          <LatestRun latest={latest} timeZone={tz} />
        </div>
      </section>
      {shown !== null && (
        <Exceptions
          key={shown.runId}
          run={shown}
          tz={tz}
          onRebuilt={(message) => queued(message)}
        />
      )}
      <History
        key={run?.runId === undefined ? 'none' : `${run.runId}-${run.status}`}
        tz={tz}
        shownId={shown?.runId ?? null}
        onShow={setShown}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Riwayat
// ---------------------------------------------------------------------------

function History({
  tz,
  shownId,
  onShow,
}: {
  readonly tz: string;
  readonly shownId: string | null;
  readonly onShow: (run: ReconciliationRun) => void;
}): JSX.Element {
  const pager = useCursorPager('runs');
  const page = useQueryProcedure<Page<ReconciliationRun>>(RECONCILIATION_PROCEDURES.listRuns, {
    limit: 10,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
  });
  const items = page.data?.items ?? [];
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Riwayat pemeriksaan</h2>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={page.loading && page.data === null}
          error={page.error}
          isEmpty={items.length === 0 && pager.page === 1}
          emptyTitle="Belum ada riwayat"
          emptyText="Hasil setiap pemeriksaan tampil di sini."
          onRetry={page.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Waktu</th>
                  <th scope="col">Pemicu</th>
                  <th scope="col">Hasil</th>
                  <th scope="col" className="num">
                    Selisih
                  </th>
                  <th scope="col">
                    <span className="sr-only">Aksi</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <tr key={r.runId}>
                    <td className="small nowrap">
                      {formatDateTime(r.finishedAt ?? r.requestedAt, tz)}
                    </td>
                    <td>{runTrigger(r)}</td>
                    <td>
                      <Badge tone={runStatus(r).tone}>{runStatus(r).label}</Badge>
                    </td>
                    <td className="num">{r.exceptionCount ?? '—'}</td>
                    <td>
                      {(r.exceptionCount ?? 0) > 0 && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          aria-label={`Lihat selisih ${formatDateTime(r.finishedAt, tz)}`}
                          disabled={r.runId === shownId}
                          onClick={() => onShow(r)}
                        >
                          {r.runId === shownId ? 'Ditampilkan' : 'Lihat selisih'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager
            page={pager.page}
            nextCursor={page.data?.nextCursor}
            onNext={pager.next}
            onPrev={pager.prev}
          />
        </AsyncBoundary>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Selisih
// ---------------------------------------------------------------------------

interface ExceptionPage {
  readonly items: readonly ReconciliationException[];
  readonly nextCursor: number | null;
}

const MAX_STORED = 200;

function Exceptions({
  run,
  tz,
  onRebuilt,
}: {
  readonly run: ReconciliationRun;
  readonly tz: string;
  readonly onRebuilt: (message: string) => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const canRebuild =
    hasPermission('inventory.projection.rebuild') && hasPermission('inventory.cost.read');
  const [check, setCheck] = useState('');
  const [target, setTarget] = useState<ReconciliationException | null>(null);
  const [done, setDone] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const pager = useCursorPager(check);
  const page = useQueryProcedure<ExceptionPage>(RECONCILIATION_PROCEDURES.listExceptions, {
    runId: run.runId,
    limit: 50,
    ...(check === '' ? {} : { check }),
    ...(pager.cursor === undefined ? {} : { cursor: Number(pager.cursor) }),
  });
  const counts = Object.entries(run.exceptionsByCheck ?? {}).filter(([, n]) => n > 0);
  const items = page.data?.items ?? [];
  const close = (message: string): void => {
    setTarget(null);
    setDone(message);
    heading.current?.focus();
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title" ref={heading} tabIndex={-1}>
          Selisih pada pemeriksaan {formatDateTime(run.finishedAt, tz)}
        </h2>
      </div>
      <div className="card-body stack">
        <p className="small muted">
          Satu kerusakan dapat memunculkan beberapa jenis selisih sekaligus. Selisih tanpa jalan
          keluar di layar ini: hubungi dukungan dengan nomor pemeriksaan{' '}
          <span className="mono">{run.runId}</span>.
        </p>
        {counts.some(([, n]) => n > MAX_STORED) && (
          <p className="small muted">
            Paling banyak {MAX_STORED} selisih per jenis disimpan rinciannya; jumlah di pilihan
            jenis adalah jumlah sebenarnya.
          </p>
        )}
        <p role="status" className="small" hidden={done === ''}>
          {done}
        </p>
        <div className="field">
          <label className="label" htmlFor="recon-check">
            Jenis selisih
          </label>
          <select
            id="recon-check"
            className="select"
            style={{ maxWidth: '100%' }}
            value={check}
            onChange={(e) => setCheck(e.target.value)}
          >
            <option value="">Semua jenis</option>
            {counts.map(([code, n]) => (
              <option key={code} value={code}>
                {CHECK_LABEL[code] ?? code} ({n})
              </option>
            ))}
          </select>
        </div>
        <AsyncBoundary
          loading={page.loading && page.data === null}
          error={page.error}
          isEmpty={items.length === 0}
          emptyTitle="Tidak ada selisih"
          emptyText="Tidak ada selisih untuk pilihan ini."
          onRetry={page.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Masalah</th>
                  <th scope="col">Barang atau akun</th>
                  <th scope="col" className="num">
                    Seharusnya
                  </th>
                  <th scope="col" className="num">
                    Tercatat
                  </th>
                  <th scope="col">Jalan keluar</th>
                </tr>
              </thead>
              <tbody>
                {items.map((e) => (
                  <tr key={e.position}>
                    <td>
                      {CHECK_LABEL[e.check] ?? e.check}
                      <div className="small muted">
                        {e.check}
                        {partLabel(e) === null ? '' : ` · ${partLabel(e) ?? ''}`}
                      </div>
                    </td>
                    <td>
                      {e.check === 'R-11' ? (
                        purposeLabel(e.part)
                      ) : (
                        <>
                          <span className="mono">{e.skuCode ?? '—'}</span> {e.skuName}
                          <div className="small muted">
                            {e.warehouseName}
                            {e.locationCode === null ? '' : ` · lokasi ${e.locationCode}`}
                          </div>
                        </>
                      )}
                    </td>
                    <td className="num">{amountText(e, e.expected)}</td>
                    <td className="num">{amountText(e, e.actual)}</td>
                    <td>
                      {remedy(e) === 'SUPPORT' ? (
                        <span className="small">Hubungi dukungan</span>
                      ) : canRebuild ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          aria-label={`Hitung ulang ${e.skuCode ?? ''} di ${e.warehouseName ?? ''}`}
                          onClick={() => {
                            setDone('');
                            setTarget(e);
                          }}
                        >
                          Hitung ulang
                        </button>
                      ) : (
                        <span className="small">Minta Owner menghitung ulang</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager
            page={pager.page}
            nextCursor={
              typeof page.data?.nextCursor === 'number' ? String(page.data.nextCursor) : null
            }
            onNext={pager.next}
            onPrev={pager.prev}
          />
        </AsyncBoundary>
        {target !== null && (
          <RebuildPanel
            key={`${target.warehouseId ?? ''}|${target.skuId ?? ''}`}
            target={target}
            runId={run.runId}
            onDone={(changed) => {
              const name = `${target.skuCode ?? ''} di ${target.warehouseName ?? ''}`;
              close(
                changed
                  ? `${name} sudah dihitung ulang. Daftar ini masih hasil pemeriksaan sebelumnya.`
                  : `${name} sudah sesuai; tidak ada yang diubah.`,
              );
              if (changed) onRebuilt('Pemeriksaan baru diantrekan setelah hitung ulang.');
            }}
            onCancel={() => close('')}
          />
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Hitung ulang
// ---------------------------------------------------------------------------

function RebuildPanel({
  target,
  runId,
  onDone,
  onCancel,
}: {
  readonly target: ReconciliationException;
  readonly runId: string;
  readonly onDone: (changed: boolean) => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const pool = { warehouseId: target.warehouseId, skuId: target.skuId };
  const title = `Hitung ulang ${target.skuCode ?? ''} di ${target.warehouseName ?? ''}`;
  const preview = useQueryProcedure<RebuildPreview>(RECONCILIATION_PROCEDURES.previewRebuild, pool);
  const m = useMutationProcedure<Record<string, unknown>, { changed: boolean }>(
    RECONCILIATION_PROCEDURES.rebuild,
    { idempotent: true },
  );
  const [reason, setReason] = useState('');
  const box: RefObject<HTMLDivElement> = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  // Ditolak server (mis. ada posting baru): pratinjau dimuat ulang supaya langkahnya terbaru.
  const { reload } = preview;
  useEffect(() => {
    if (m.error !== null) reload();
  }, [m.error, reload]);
  const p = preview.data;
  const steps = p === null ? [] : problemSteps(p);
  const cancel = (
    <div className="row">
      <button type="button" className="btn btn-ghost" onClick={onCancel}>
        Tutup
      </button>
    </div>
  );
  return (
    <div role="group" aria-label={title} tabIndex={-1} ref={box} className="stack">
      <h3 className="card-title">{title}</h3>
      <AsyncBoundary
        loading={preview.loading && p === null}
        error={preview.error}
        isEmpty={false}
        emptyTitle=""
        emptyText=""
        onRetry={preview.reload}
      >
        {p !== null && (
          <>
            <StateTable before={p.before} after={p.after} />
            {p.problem !== null ? (
              <>
                <Banner
                  tone="warning"
                  title={
                    steps === null
                      ? 'Barang ini tidak dapat dihitung ulang di sini'
                      : 'Perlu koreksi sebelum dihitung ulang'
                  }
                >
                  {steps === null ? (
                    <p>
                      Hubungi dukungan dengan nomor pemeriksaan{' '}
                      <span className="mono">{runId}</span>.
                    </p>
                  ) : (
                    <ol>
                      {steps.map((s) => (
                        <li key={s}>{s}</li>
                      ))}
                    </ol>
                  )}
                </Banner>
                {cancel}
              </>
            ) : !p.changed ? (
              <>
                <Banner tone="info" title="Barang ini sudah sesuai dengan riwayatnya">
                  {hasLeftoverValue(p.after) ? (
                    <p>
                      Stoknya habis tetapi masih bernilai {formatRupiah(p.after.inventoryValue)}.
                      Buat adjustment masuk 1, lalu adjustment keluar 1; sisa nilainya ikut keluar.
                    </p>
                  ) : (
                    <p>Tidak ada yang perlu diubah. Periksa lagi untuk memperbarui daftar.</p>
                  )}
                </Banner>
                {cancel}
              </>
            ) : (
              <>
                <Field id="rebuild-reason" label="Alasan" error={m.error} name="reason">
                  <input
                    id="rebuild-reason"
                    className="input"
                    value={reason}
                    maxLength={500}
                    onChange={(e) => {
                      m.resetKey();
                      setReason(e.target.value);
                    }}
                  />
                </Field>
                <ConfirmBar
                  title="Ganti saldo dengan hasil hitung ulang?"
                  impact={[
                    'Saldo stok, stok dipesan, nilai, dan harga rata-rata diganti dengan angka di kolom "Sesudah".',
                    'Riwayat stok, reservasi pesanan, dan jurnal tidak berubah.',
                    'Alasan dan kedua angkanya dicatat di audit log, lalu pemeriksaan baru diantrekan.',
                  ]}
                  confirmLabel="Hitung ulang"
                  pendingLabel="Menghitung…"
                  pending={m.pending}
                  confirmDisabled={reason.trim().length < 3}
                  error={m.error}
                  fields={['reason']}
                  onConfirm={() =>
                    void m.run({ ...pool, reason: reason.trim() }).then((r) => {
                      if (r !== null) onDone(r.changed);
                    })
                  }
                  onCancel={onCancel}
                />
              </>
            )}
          </>
        )}
      </AsyncBoundary>
    </div>
  );
}

function StateTable({
  before,
  after,
}: {
  readonly before: ProjectionState;
  readonly after: ProjectionState;
}): JSX.Element {
  const locations = new Map<string, { code: string; before: string; after: string }>();
  for (const l of before.locations)
    locations.set(l.locationId, { code: l.locationCode, before: l.quantity, after: '0' });
  for (const l of after.locations)
    locations.set(l.locationId, {
      code: l.locationCode,
      before: locations.get(l.locationId)?.before ?? '0',
      after: l.quantity,
    });
  const rows: readonly (readonly [string, string, string])[] = [
    ['Stok', formatQuantity(before.quantityOnHand), formatQuantity(after.quantityOnHand)],
    ...[...locations.values()].map(
      (l) =>
        [`Stok di lokasi ${l.code}`, formatQuantity(l.before), formatQuantity(l.after)] as const,
    ),
    [
      'Stok dipesan',
      formatQuantity(before.quantityReserved),
      formatQuantity(after.quantityReserved),
    ],
    ['Nilai persediaan', formatRupiah(before.inventoryValue), formatRupiah(after.inventoryValue)],
    ['Harga rata-rata', formatRupiah(before.averageCost), formatRupiah(after.averageCost)],
  ];
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Saldo</th>
            <th scope="col" className="num">
              Sebelum
            </th>
            <th scope="col" className="num">
              Sesudah
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, b, a]) => (
            <tr key={label}>
              <td>{label}</td>
              <td className="num">{b}</td>
              <td className="num">{a === b ? a : <strong>{a}</strong>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
