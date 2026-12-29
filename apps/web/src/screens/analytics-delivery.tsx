/** SCR-035 — status pengiriman dari server, ulang manual, dan "Uji kirim" (kontrak `17` §5, §6). */
import { useState } from 'react';
import type { FormEvent } from 'react';
import {
  ANALYTICS_PROCEDURES,
  DESTINATION_FORM,
  deliveryErrorText,
  skippedText,
  type AnalyticsDeliveries,
  type AnalyticsSettings,
  type Destination,
  type TestSendResult,
} from '../lib/contracts-analytics.js';
import { formatDateTime } from '../lib/format.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { Field, FormError, SubmitButton } from '../components/form.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';

const labelOf = (key: Destination): string =>
  DESTINATION_FORM.find((d) => d.key === key)?.label ?? key;

export function DeliveryCard({
  settings,
  tz,
  canManage,
}: {
  readonly settings: AnalyticsSettings;
  readonly tz: string;
  readonly canManage: boolean;
}): JSX.Element | null {
  const list = useQueryProcedure<AnalyticsDeliveries>(ANALYTICS_PROCEDURES.deliveries, {});
  const retry = useMutationProcedure<
    { readonly deliveryIds: readonly string[] },
    { readonly retried: number }
  >(ANALYTICS_PROCEDURES.retryDeliveries, { idempotent: true });
  const [notice, setNotice] = useState('');
  const storeName = (id: string): string =>
    settings.storefronts.find((s) => s.storefrontId === id)?.name ?? '';
  const withToken = settings.storefronts.flatMap((s) =>
    s.destinations
      .filter((d) => d.secretUsable)
      .map((d) => ({ storefrontId: s.storefrontId, name: s.name, destination: d.destination })),
  );
  const run = async (deliveryIds: readonly string[]): Promise<void> => {
    setNotice('');
    retry.resetKey();
    const result = await retry.run({ deliveryIds });
    if (result === null) return;
    setNotice(
      result.retried === 0
        ? 'Tidak ada yang diulang; statusnya sudah berubah atau tujuannya dimatikan.'
        : `${String(result.retried)} pengiriman diulang. Hasilnya tampil dalam 1–2 menit.`,
    );
    list.reload();
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Status pengiriman</h2>
        <button type="button" className="btn btn-sm" onClick={list.reload}>
          Muat ulang
        </button>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={list.loading && list.data === null}
          error={list.data === null ? list.error : null}
          isEmpty={list.data?.destinations.length === 0}
          emptyTitle="Belum ada tujuan"
          emptyText="Simpan tujuan dulu untuk melihat status pengirimannya."
          onRetry={list.reload}
        >
          {list.data !== null && (
            <>
              <p className="small muted">
                Pembelian dan refund dalam {list.data.days} hari terakhir. &quot;Diterima&quot;
                berarti platform menerima kirimannya, belum tentu sudah tampil di laporannya.
                Jumlahnya lebih kecil dari penjualan, karena hanya customer yang setuju yang
                dikirim.
              </p>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Toko</th>
                      <th scope="col">Tujuan</th>
                      <th scope="col">Diterima</th>
                      <th scope="col">Menunggu</th>
                      <th scope="col">Dilewati</th>
                      <th scope="col">Gagal</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.data.destinations.map((d) => (
                      <tr key={`${d.storefrontId}-${d.destination}`}>
                        <td>{storeName(d.storefrontId)}</td>
                        <td>
                          {labelOf(d.destination)}{' '}
                          {d.problem !== null ? (
                            <Badge tone="danger">Token bermasalah</Badge>
                          ) : (
                            d.pausedUntil !== null && (
                              <Badge tone="warning">
                                Dijeda sampai {formatDateTime(d.pausedUntil, tz)}
                              </Badge>
                            )
                          )}
                        </td>
                        <td>{d.sent.toLocaleString('id-ID')}</td>
                        <td>{d.pending.toLocaleString('id-ID')}</td>
                        <td>{skippedText(d.skipped)}</td>
                        <td>{d.failed.toLocaleString('id-ID')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {list.data.failures.length > 0 && (
                <div className="stack-sm">
                  <div className="row">
                    <h3 className="card-title">Gagal terkirim</h3>
                    {canManage && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={retry.pending}
                        onClick={() =>
                          void run(
                            // Yang mungkin sudah diterima hanya diulang satu per satu.
                            (list.data?.failures ?? [])
                              .filter((f) => f.error !== 'MAYBE_RECEIVED')
                              .map((f) => f.id),
                          )
                        }
                        hidden={list.data.failures.every((f) => f.error === 'MAYBE_RECEIVED')}
                      >
                        Ulangi semua
                      </button>
                    )}
                  </div>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th scope="col">Pesanan</th>
                          <th scope="col">Tujuan</th>
                          <th scope="col">Penyebab</th>
                          <th scope="col">Waktu</th>
                          {canManage && <th scope="col">Tindakan</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {list.data.failures.map((f) => (
                          <tr key={f.id}>
                            <td>
                              {f.orderNumber}
                              {f.event === 'refund' ? ' (refund)' : ''}
                            </td>
                            <td>{labelOf(f.destination)}</td>
                            <td>{deliveryErrorText(f.error)}</td>
                            <td>{formatDateTime(f.failedAt, tz)}</td>
                            {canManage && (
                              <td>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={retry.pending}
                                  aria-label={`Ulangi ${f.orderNumber} ke ${labelOf(f.destination)}`}
                                  onClick={() => void run([f.id])}
                                >
                                  Ulangi
                                </button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
              <FormError error={retry.error} fields={[]} />
              <p className="small" role="status">
                {notice}
              </p>
            </>
          )}
        </AsyncBoundary>
        {canManage && withToken.length > 0 && <TestSend targets={withToken} />}
      </div>
    </section>
  );
}

function TestSend({
  targets,
}: {
  readonly targets: readonly {
    readonly storefrontId: string;
    readonly name: string;
    readonly destination: Destination;
  }[];
}): JSX.Element {
  const [picked, setPicked] = useState(0);
  const [code, setCode] = useState('');
  const [result, setResult] = useState<TestSendResult | null>(null);
  const send = useMutationProcedure<Record<string, unknown>, TestSendResult>(
    ANALYTICS_PROCEDURES.testSend,
    { idempotent: false },
  );
  const target = targets[picked] ?? targets[0];
  if (target === undefined) return <></>;
  const needsCode = target.destination !== 'GA4';
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setResult(null);
    setResult(
      await send.run({
        storefrontId: target.storefrontId,
        destination: target.destination,
        ...(needsCode ? { testEventCode: code.trim() } : {}),
      }),
    );
  };
  return (
    <form className="stack-sm" noValidate onSubmit={(e) => void submit(e)}>
      <h3 className="card-title">Uji kirim</h3>
      <p className="small muted">
        Mengirim satu pembelian palsu memakai token yang tersimpan. Tidak masuk laporan penjualan.
      </p>
      <Field id="anl-test-target" name="destination" label="Tujuan" error={send.error}>
        <select
          id="anl-test-target"
          className="input"
          value={picked}
          onChange={(e) => {
            setPicked(Number(e.target.value));
            setResult(null);
            send.clearError();
          }}
        >
          {targets.map((t, i) => (
            <option key={`${t.storefrontId}-${t.destination}`} value={i}>
              {t.name} — {labelOf(t.destination)}
            </option>
          ))}
        </select>
      </Field>
      {needsCode && (
        <Field
          id="anl-test-code"
          name="testEventCode"
          label="Kode uji"
          hint="Dari halaman Test Events platform, berlaku sebentar."
          error={send.error}
        >
          <input
            id="anl-test-code"
            className="input"
            autoComplete="off"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </Field>
      )}
      <FormError error={send.error} fields={['destination', 'testEventCode']} />
      <div className="row">
        <SubmitButton pending={send.pending} label="Uji kirim" pendingLabel="Mengirim…" />
      </div>
      <div role="status">
        {result !== null &&
          (result.ok ? (
            <Banner tone="info" title="Uji kirim berhasil">
              <p>
                {target.destination === 'GA4'
                  ? 'Google menyatakan isinya benar. API secret tidak ikut diperiksa; pastikan lewat pembelian uji di laporan Realtime.'
                  : 'Diterima. Periksa halaman Test Events platform untuk memastikan kejadiannya tampil.'}
              </p>
            </Banner>
          ) : (
            <Banner tone="danger" title="Uji kirim gagal">
              <p>{deliveryErrorText(result.code ?? '')}</p>
              {result.findings.length > 0 && (
                <ul>
                  {result.findings.map((f, i) => (
                    <li key={i}>{f}</li>
                  ))}
                </ul>
              )}
            </Banner>
          ))}
      </div>
    </form>
  );
}
