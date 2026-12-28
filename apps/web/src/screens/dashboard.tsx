/**
 * SCR-002 — Dashboard "perlu tindakan" + company switcher. (FR-017, FR-070)
 *
 * Procedure yang ADA di kontrak R0 dan dipakai layar ini:
 *  - `context.me`            → user, tenant, companies[], activeCompanyId, permissions, singleOwnerWarning
 *  - `context.switchCompany` → ganti company aktif (server memverifikasi keanggotaan)
 *
 * Procedure yang BELUM ADA di kontrak R0 (lihat laporan ENDPOINT HILANG):
 *  - antrean "perlu tindakan" (bukti menunggu, SLA terlampaui, paket siap handover)
 *    tidak punya procedure di 03-kontrak-trpc.md §5. Modul-modulnya (pembayaran,
 *    fulfillment) baru ada R1a. Layar ini TIDAK mengarang angka: ia menampilkan
 *    state "belum tersedia" beserta nama endpoint yang dibutuhkan.
 *
 * State: loading, kosong, error, tanpa izin — keempatnya ada.
 */
import { useCallback, useState } from 'react';
import { useSession } from '../lib/session.js';
import { AsyncBoundary, Badge, Banner, EmptyState, Spinner } from '../components/states.js';
import { LatestRun, useLatestRun } from '../components/reconciliation-status.js';
import { useCompanyTimeZone } from '../lib/company.js';
import { describeError, isApiError } from '../lib/errors.js';

interface QueueItem {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly dueAt: string;
}

/**
 * Antrean tindakan belum punya procedure. Konstanta ini sengaja `null` dan
 * BUKAN array contoh: layar harus membedakan "tidak ada tindakan" dari
 * "belum bisa diketahui".
 */
const ACTION_QUEUE: readonly QueueItem[] | null = null;

/** Status pemeriksaan terakhir (S10b, kontrak R1a `15` §7). */
function ReconciliationSummary({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const latest = useLatestRun();
  const failed = latest.data?.items[0]?.status === 'FAILED';
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Pemeriksaan stok dan pembukuan</h2>
      </div>
      <div className="card-body stack-sm">
        <LatestRun latest={latest} timeZone={timeZone} />
        {failed && <p className="small">Buka Stok &amp; gudang, lalu tab Rekonsiliasi.</p>}
      </div>
    </section>
  );
}

export function DashboardScreen(): JSX.Element {
  const { status, me, error, refresh, switchCompany, hasPermission } = useSession();
  const timeZone = useCompanyTimeZone();
  const [switching, setSwitching] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<unknown>(null);

  const handleSwitch = useCallback(
    async (companyId: string): Promise<void> => {
      setSwitching(companyId);
      setSwitchError(null);
      try {
        await switchCompany(companyId);
      } catch (caught) {
        setSwitchError(caught);
      } finally {
        setSwitching(null);
      }
    },
    [switchCompany],
  );

  const loading = status === 'loading';
  const activeCompany =
    me === null
      ? null
      : (me.companies.find((company) => company.id === me.activeCompanyId) ?? null);

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Dashboard</h1>
          <p className="page-subtitle">
            Ringkasan pekerjaan yang menunggu tindakan pada company aktif.
          </p>
        </div>
        <button type="button" className="btn" onClick={() => void refresh()} disabled={loading}>
          {loading ? <Spinner /> : null}
          Muat ulang
        </button>
      </div>

      <AsyncBoundary
        loading={loading}
        error={error}
        isEmpty={me === null}
        emptyTitle="Belum ada konteks tenant"
        emptyText="Akun Anda belum terhubung ke tenant mana pun. Hubungi Tenant Administrator."
        onRetry={() => void refresh()}
      >
        {me !== null && (
          <>
            {me.singleOwnerWarning && (
              <Banner tone="warning" title="Tenant ini hanya punya satu Owner aktif">
                Bila Owner tersebut kehilangan akses, tidak ada yang bisa menyetujui aksi sensitif.
                Tambahkan Owner kedua. Ini peringatan, bukan blokir (FR-014).
              </Banner>
            )}

            {!me.mfaSatisfied && (
              <Banner tone="warning" title="MFA belum terverifikasi pada sesi ini">
                Sebagian aksi akan ditolak sampai MFA terpenuhi. Keluar lalu masuk kembali dengan
                kode autentikator.
              </Banner>
            )}

            <section className="card">
              <div className="card-head">
                <h2 className="card-title">Company aktif</h2>
                <Badge tone={activeCompany?.status === 'ACTIVE' ? 'success' : 'warning'}>
                  {activeCompany?.status ?? 'TIDAK ADA'}
                </Badge>
              </div>
              <div className="card-body stack">
                {me.companies.length === 0 ? (
                  <EmptyState
                    title="Tidak ada company"
                    text="Akun Anda belum menjadi anggota company mana pun pada tenant ini."
                  />
                ) : (
                  <>
                    <div className="field" style={{ maxWidth: 420 }}>
                      <label className="label" htmlFor="company-switcher">
                        Pilih company
                      </label>
                      <select
                        id="company-switcher"
                        className="select"
                        value={me.activeCompanyId ?? ''}
                        onChange={(event) => void handleSwitch(event.target.value)}
                        disabled={switching !== null}
                      >
                        {me.companies.map((company) => (
                          <option key={company.id} value={company.id}>
                            {company.displayName}
                          </option>
                        ))}
                      </select>
                      <p className="hint">
                        Perpindahan company diverifikasi server lewat{' '}
                        <code>context.switchCompany</code>. Company yang bukan hak Anda akan
                        ditolak.
                      </p>
                    </div>

                    {switching !== null && (
                      <p className="small muted" role="status">
                        Berpindah company…
                      </p>
                    )}

                    {switchError !== null && (
                      <Banner tone="danger" title="Tidak dapat berpindah company">
                        <p>{describeError(switchError)}</p>
                        {isApiError(switchError) && (
                          <p className="state-meta" style={{ marginTop: 'var(--s2)' }}>
                            correlationId: {switchError.correlationId}
                          </p>
                        )}
                      </Banner>
                    )}

                    {activeCompany !== null && (
                      <dl className="kv">
                        <dt>Nama legal</dt>
                        <dd>{activeCompany.legalName}</dd>
                        <dt>Zona waktu</dt>
                        <dd>{activeCompany.timezone}</dd>
                        <dt>Tenant</dt>
                        <dd>
                          {me.tenant.name} <span className="subtle">({me.tenant.slug})</span>
                        </dd>
                        <dt>Permission aktif</dt>
                        <dd>{me.permissions.length} permission pada company ini</dd>
                      </dl>
                    )}
                  </>
                )}
              </div>
            </section>

            {activeCompany !== null &&
              timeZone !== null &&
              hasPermission('inventory.reconciliation.read') && (
                <ReconciliationSummary timeZone={timeZone} />
              )}

            <section className="card">
              <div className="card-head">
                <h2 className="card-title">Perlu tindakan</h2>
                <Badge tone="neutral">Belum tersedia</Badge>
              </div>
              {ACTION_QUEUE === null ? (
                <div className="state-block">
                  <div className="state-icon" aria-hidden="true">
                    ⏳
                  </div>
                  <p className="state-title">Antrean tindakan belum tersedia</p>
                  <p className="state-text">
                    Belum ada procedure yang mengembalikan antrean ini. Layar tidak menampilkan
                    angka contoh: jumlah bukti menunggu, SLA terlampaui, dan paket siap handover
                    baru bisa dihitung setelah modul pembayaran dan fulfillment tersedia.
                  </p>
                  <p className="state-meta">endpoint dibutuhkan: dashboard.actionQueue</p>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th scope="col">Tindakan</th>
                        <th scope="col">Keterangan</th>
                        <th scope="col">Batas waktu</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ACTION_QUEUE.map((item) => (
                        <tr key={item.id}>
                          <td>{item.title}</td>
                          <td className="muted">{item.detail}</td>
                          <td className="nowrap">{item.dueAt}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </AsyncBoundary>
    </div>
  );
}
