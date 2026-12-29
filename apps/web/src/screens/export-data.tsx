/** SCR-033 — tab Ekspor data (kontrak R1a `16` §4–§6). */
import { useEffect, useState } from 'react';
import {
  EXPORT_PROCEDURES,
  EXPORT_STATUS,
  failureText,
  formatBytes,
  isActive,
  timeLeft,
  type ExportJob,
  type ExportOption,
} from '../lib/contracts-export.js';
import { describeError } from '../lib/errors.js';
import { formatDateTime } from '../lib/format.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { AsyncBoundary, Badge, Banner, Spinner } from '../components/states.js';

const POLL_MS = 5_000;

export function ExportData({ tz }: { readonly tz: string }): JSX.Element {
  const options = useQueryProcedure<{ readonly items: readonly ExportOption[] }>(
    EXPORT_PROCEDURES.options,
    {},
  );
  const pager = useCursorPager('export');
  const jobs = useQueryProcedure<{
    readonly items: readonly ExportJob[];
    readonly nextCursor: string | null;
  }>(EXPORT_PROCEDURES.list, {
    limit: 20,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
  });
  const request = useMutationProcedure<
    { readonly datasets: readonly string[] },
    { readonly id: string }
  >(EXPORT_PROCEDURES.request, { idempotent: true });
  const link = useMutationProcedure<{ readonly exportJobId: string }, { readonly url: string }>(
    EXPORT_PROCEDURES.downloadUrl,
    { idempotent: false },
  );
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [requested, setRequested] = useState(false);

  // Hasil terakhir tetap tampil saat satu pembaruan gagal, dan pembaruan berikutnya tetap berjalan.
  const { data, reload } = jobs;
  const [shown, setShown] = useState(data);
  const [active, setActive] = useState(false);
  useEffect(() => {
    if (data === null) return;
    setShown(data);
    // Pekerjaan aktif selalu di halaman pertama; halaman lain tidak mengubah statusnya.
    if (pager.page === 1) setActive(data.items.some(isActive));
  }, [data, pager.page]);
  const items = shown?.items ?? [];
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(reload, POLL_MS);
    return () => clearInterval(t);
  }, [active, reload]);

  const list = options.data?.items ?? [];
  const personal = list.filter((o) => o.personal && picked.includes(o.key));
  const change = (next: readonly string[]): void => {
    setPicked(next);
    setRequested(false);
    request.clearError();
    // Pilihan berubah = permintaan baru, bukan pengulangan yang lama.
    request.resetKey();
  };
  const submit = async (): Promise<void> => {
    setRequested(false);
    if ((await request.run({ datasets: picked })) === null) return;
    setPicked([]);
    setRequested(true);
    setActive(true);
    reload();
  };
  const save = async (id: string): Promise<void> => {
    const result = await link.run({ exportJobId: id });
    if (result === null) {
      reload();
      return;
    }
    // Storage menjawab `attachment`, jadi halaman ini tidak berpindah.
    const a = document.createElement('a');
    a.href = result.url;
    a.rel = 'noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <>
      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Ekspor data</h2>
        </div>
        <div className="card-body stack">
          <p className="small muted">
            Data company ini dalam satu berkas ZIP berisi CSV yang dapat dibuka di Excel. Alasan dan
            catatan yang diketik staf, atribut produk, opsi varian, alamat gudang, rekening bank
            customer dan supplier, serta berkas bukti tidak ikut. Keterangan jurnal, nomor surat
            jalan, dan referensi pembayaran supplier ikut.
          </p>
          <AsyncBoundary
            loading={options.loading && options.data === null}
            error={options.error}
            isEmpty={false}
            emptyTitle=""
            emptyText=""
            onRetry={options.reload}
          >
            <fieldset className="stack-sm" style={{ border: 0, margin: 0, padding: 0 }}>
              <legend className="label">Pilih jenis data</legend>
              {list.map((o) => (
                <label key={o.key} className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={picked.includes(o.key)}
                    disabled={!o.allowed || request.pending}
                    onChange={(e) =>
                      change(
                        e.target.checked ? [...picked, o.key] : picked.filter((k) => k !== o.key),
                      )
                    }
                  />
                  <span>
                    {o.label}
                    <span className="small muted" style={{ display: 'block' }}>
                      {o.description}
                      {o.allowed ? '' : ' Tidak tersedia: role Anda tidak boleh membaca data ini.'}
                    </span>
                  </span>
                </label>
              ))}
            </fieldset>
          </AsyncBoundary>
          {personal.length > 0 && (
            <Banner tone="warning" title="Berisi data pribadi">
              <p>
                {personal.map((o) => o.label).join(' dan ')} memuat nama, telepon, email, atau
                alamat. Simpan berkasnya di tempat aman dan hapus bila sudah tidak dipakai.
              </p>
            </Banner>
          )}
          {request.error !== null && (
            <Banner tone="danger" title="Ekspor belum dibuat">
              <p>{describeError(request.error)}</p>
            </Banner>
          )}
          {requested && (
            <p className="small" role="status">
              Ekspor masuk antrean. Halaman ini memperbarui statusnya sendiri.
            </p>
          )}
          <div className="row">
            <button
              type="button"
              className="btn btn-sm"
              disabled={request.pending || list.length === 0}
              onClick={() =>
                change(picked.length > 0 ? [] : list.filter((o) => o.allowed).map((o) => o.key))
              }
            >
              {picked.length > 0 ? 'Kosongkan pilihan' : 'Pilih semua'}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={request.pending || picked.length === 0 || active}
              onClick={() => void submit()}
            >
              {request.pending ? <Spinner /> : null}
              {request.pending ? 'Mengirim…' : 'Buat ekspor'}
            </button>
            {active && (
              <span className="small muted">Tunggu ekspor yang sedang berjalan selesai.</span>
            )}
          </div>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Riwayat ekspor</h2>
          <button type="button" className="btn btn-sm" onClick={reload}>
            Muat ulang
          </button>
        </div>
        <div className="card-body stack">
          <p className="small muted">
            Berkas tersedia 24 jam dan hanya dapat diunduh oleh pemohonnya. Setiap unduhan tercatat
            di audit log.
          </p>
          {link.error !== null && (
            <Banner tone="danger" title="Gagal mengunduh">
              <p>{describeError(link.error)}</p>
            </Banner>
          )}
          {shown !== null && jobs.error !== null && (
            <Banner tone="warning" title="Status belum diperbarui">
              <p>{describeError(jobs.error)}</p>
            </Banner>
          )}
          <AsyncBoundary
            loading={jobs.loading && shown === null}
            error={shown === null ? jobs.error : null}
            isEmpty={items.length === 0 && pager.page === 1}
            emptyTitle="Belum ada ekspor"
            emptyText="Ekspor yang dibuat akan tampil di sini."
            onRetry={reload}
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Diminta</th>
                    <th scope="col">Jenis data</th>
                    <th scope="col">Status</th>
                    <th scope="col">Berkas</th>
                    <th scope="col">
                      <span className="sr-only">Unduh</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((j) => (
                    <tr key={j.id}>
                      <td>
                        {formatDateTime(j.createdAt, tz)}
                        <div className="small muted">{j.requestedByName}</div>
                      </td>
                      <td>{j.datasets.map((d) => d.label).join(', ')}</td>
                      <td>
                        <Badge tone={EXPORT_STATUS[j.status].tone}>
                          {EXPORT_STATUS[j.status].label}
                        </Badge>
                        {j.status === 'FAILED' && (
                          <div className="small muted">{failureText(j.errorCode)}</div>
                        )}
                      </td>
                      <td className="small">
                        {j.sizeBytes === null || j.rowCount === null ? (
                          '–'
                        ) : (
                          <>
                            {formatBytes(j.sizeBytes)}, {j.rowCount.toLocaleString('id-ID')} baris
                            {j.status === 'READY' && j.expiresAt !== null && (
                              <div className="muted">
                                Dihapus {timeLeft(j.expiresAt, Date.now())}
                              </div>
                            )}
                          </>
                        )}
                      </td>
                      <td>
                        {j.status === 'READY' && j.mine && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={link.pending}
                            aria-label={`Unduh ekspor ${formatDateTime(j.createdAt, tz)}`}
                            onClick={() => void save(j.id)}
                          >
                            Unduh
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
              nextCursor={shown?.nextCursor}
              onNext={pager.next}
              onPrev={pager.prev}
            />
          </AsyncBoundary>
        </div>
      </section>
    </>
  );
}
