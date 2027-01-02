/** SCR-035 — tujuan analytics per toko, pengiriman server, dan ringkasan consent (kontrak `17`). */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ANALYTICS_PROCEDURES,
  DESTINATION_FORM,
  ENVIRONMENT_LABELS,
  destinationInputs,
  draftOf,
  share,
  type AnalyticsSettings,
  type AnalyticsStorefront,
  type ConsentSummary,
  type Destination,
  type DestinationDraft,
  type DestinationView,
} from '../lib/contracts-analytics.js';
import { useCompanyTimeZone } from '../lib/company.js';
import { describeError, isApiError } from '../lib/errors.js';
import { formatDateTime } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { DeliveryCard } from './analytics-delivery.js';

export function AnalyticsScreen(): JSX.Element {
  const tz = useCompanyTimeZone();
  const { hasPermission } = useSession();
  const settings = useQueryProcedure<AnalyticsSettings>(ANALYTICS_PROCEDURES.get, {});
  // Data terakhir tetap dipakai saat muat ulang gagal, supaya isian yang belum disimpan tidak hilang.
  const [data, setData] = useState(settings.data);
  useEffect(() => {
    if (settings.data !== null) setData(settings.data);
  }, [settings.data]);
  return (
    <div className="stack">
      <header className="page-head">
        <div>
          <h1 className="page-title">Analytics</h1>
          <p className="page-subtitle">
            Ke mana data kunjungan dan pembelian toko dikirim, sesudah pengunjung menyetujui.
          </p>
        </div>
      </header>
      <AsyncBoundary
        loading={(settings.loading && data === null) || tz === null}
        error={data === null ? settings.error : null}
        isEmpty={data !== null && data.storefronts.length === 0}
        emptyTitle="Belum ada toko"
        emptyText="Buat storefront dulu untuk mengatur analytics."
        onRetry={settings.reload}
      >
        {data !== null && tz !== null && (
          <>
            {settings.error !== null && (
              <Banner tone="warning" title="Data terbaru belum dimuat">
                <p>{describeError(settings.error)}</p>
                <button type="button" className="btn btn-sm" onClick={settings.reload}>
                  Coba lagi
                </button>
              </Banner>
            )}
            {data.environment !== 'production' && (
              <Banner
                tone="info"
                title={`Lingkungan ${ENVIRONMENT_LABELS[data.environment] ?? data.environment}`}
              >
                <p>Pakai properti dan pixel khusus uji. Kode uji Meta dan TikTok wajib diisi.</p>
              </Banner>
            )}
            {!data.secretsAvailable && (
              <Banner tone="warning" title="Token belum dapat disimpan">
                <p>Kunci enkripsi server belum dipasang. Hubungi pengelola sistem.</p>
              </Banner>
            )}
            <ServerModuleCard
              active={data.serverModuleActive}
              canManage={hasPermission('module.manage')}
              onChanged={settings.reload}
            />
            {data.storefronts.map((s) => (
              <StorefrontCard
                key={s.storefrontId}
                storefront={s}
                settings={data}
                tz={tz}
                canManage={hasPermission('storefront.manage')}
                onReload={settings.reload}
              />
            ))}
            <DeliveryCard
              key={data.storefronts.map((s) => s.updatedAt).join()}
              settings={data}
              tz={tz}
              canManage={hasPermission('storefront.manage')}
            />
            {hasPermission('analytics.consent.read') && (
              <ConsentCard storefronts={data.storefronts} />
            )}
          </>
        )}
      </AsyncBoundary>
    </div>
  );
}

function ServerModuleCard({
  active,
  canManage,
  onChanged,
}: {
  readonly active: boolean;
  readonly canManage: boolean;
  readonly onChanged: () => void;
}): JSX.Element {
  const [confirming, setConfirming] = useState(false);
  const set = useMutationProcedure<{ readonly active: boolean }, unknown>(
    ANALYTICS_PROCEDURES.serverModule,
    { idempotent: true },
  );
  const toggle = useRef<HTMLButtonElement>(null);
  const [returnFocus, setReturnFocus] = useState(false);
  const close = (): void => {
    setConfirming(false);
    setReturnFocus(true);
  };
  useEffect(() => {
    if (!returnFocus || confirming) return;
    toggle.current?.focus();
    setReturnFocus(false);
  }, [returnFocus, confirming]);
  const submit = async (): Promise<void> => {
    if ((await set.run({ active: !active })) === null) return;
    close();
    onChanged();
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Pengiriman dari server</h2>
        <Badge tone={active ? 'success' : 'neutral'}>{active ? 'Aktif' : 'Nonaktif'}</Badge>
      </div>
      <div className="card-body stack">
        <p className="small muted">
          Pembelian dikirim server saat pembayaran diterima, bukan saat pesanan dibuat. Berlaku
          untuk semua toko di company ini.
        </p>
        {confirming ? (
          <ConfirmBar
            title={active ? 'Hentikan pengiriman dari server?' : 'Aktifkan pengiriman dari server?'}
            impact={
              active
                ? ['Pembelian baru tidak lagi dikirim ke tujuan mana pun.']
                : [
                    'Pembelian dari customer yang setuju dikirim ke tujuan yang memilih "Kirim dari server".',
                    'Pembelian sebelum ini tidak dikirim.',
                  ]
            }
            confirmLabel={active ? 'Hentikan' : 'Aktifkan'}
            pendingLabel="Menyimpan…"
            pending={set.pending}
            error={set.error}
            focusOnMount
            onConfirm={() => void submit()}
            onCancel={() => {
              close();
              set.clearError();
            }}
          />
        ) : canManage ? (
          <div className="row">
            <button
              ref={toggle}
              type="button"
              className="btn btn-sm"
              onClick={() => setConfirming(true)}
            >
              {active ? 'Hentikan' : 'Aktifkan'}
            </button>
          </div>
        ) : (
          <p className="small muted">
            Hanya Owner dan Tenant Administrator yang dapat mengubahnya.
          </p>
        )}
      </div>
    </section>
  );
}

const hasSecret = (
  d: DestinationView | undefined,
): d is DestinationView & { secretSetAt: string } => d !== undefined && d.secretSetAt !== null;

const draftsOf = (s: AnalyticsStorefront): Record<Destination, DestinationDraft> => {
  const of = (key: Destination) => draftOf(s.destinations.find((d) => d.destination === key));
  return { GA4: of('GA4'), META: of('META'), TIKTOK: of('TIKTOK') };
};

const FIELDS = [
  'privacyPolicyUrl',
  ...DESTINATION_FORM.flatMap(({ key }) =>
    ['publicId', 'secret', 'testEventCode'].map((f) => `destinations.${key}.${f}`),
  ),
];

function StorefrontCard({
  storefront: latest,
  settings,
  tz,
  canManage,
  onReload,
}: {
  readonly storefront: AnalyticsStorefront;
  readonly settings: AnalyticsSettings;
  readonly tz: string;
  readonly canManage: boolean;
  readonly onReload: () => void;
}): JSX.Element {
  // Versi yang menjadi dasar isian ini; perubahan orang lain tidak menimpa ketikan.
  const [s, setBase] = useState(latest);
  const saved = (key: Destination) => s.destinations.find((d) => d.destination === key);
  const [url, setUrl] = useState(latest.privacyPolicyUrl ?? '');
  const [drafts, setDrafts] = useState(() => draftsOf(latest));
  const [saveState, setSaveState] = useState<'idle' | 'refreshing' | 'saved'>('idle');
  const update = useMutationProcedure<Record<string, unknown>, { readonly updatedAt: string }>(
    ANALYTICS_PROCEDURES.update,
    { idempotent: true },
  );
  const dirty =
    url !== (s.privacyPolicyUrl ?? '') || JSON.stringify(drafts) !== JSON.stringify(draftsOf(s));
  const adopt = (next: AnalyticsStorefront): void => {
    setBase(next);
    setUrl(next.privacyPolicyUrl ?? '');
    setDrafts(draftsOf(next));
    update.clearError();
    update.resetKey();
  };
  useEffect(() => {
    if (latest.updatedAt === s.updatedAt || (dirty && saveState !== 'refreshing')) return;
    adopt(latest);
    if (saveState === 'refreshing') setSaveState('saved');
  });
  const conflict = isApiError(update.error) && update.error.details?.['reason'] === 'STALE_VERSION';
  const production = settings.environment === 'production';
  const patch = (key: Destination, change: Partial<DestinationDraft>): void => {
    setSaveState('idle');
    setDrafts((d) => ({ ...d, [key]: { ...d[key], ...change } }));
    // Isian berubah = permintaan baru, bukan pengulangan yang lama.
    update.resetKey();
  };
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const result = await update.run({
      storefrontId: s.storefrontId,
      privacyPolicyUrl: url.trim(),
      expectedUpdatedAt: s.updatedAt,
      destinations: destinationInputs(s.destinations, drafts),
    });
    if (result === null) {
      // Supaya "Pakai data terbaru" memang yang terbaru.
      onReload();
      return;
    }
    setSaveState('refreshing');
    onReload();
  };
  const off = !canManage || update.pending || saveState === 'refreshing';
  const prefix = `anl-${s.storefrontId}`;

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">{s.name}</h2>
        {s.updatedAt !== null && (
          <span className="small muted">Disimpan {formatDateTime(s.updatedAt, tz)}</span>
        )}
      </div>
      <form className="card-body stack" noValidate onSubmit={(e) => void submit(e)}>
        {s.otherEnvironment.length > 0 && (
          <Banner tone="warning" title="Ada tujuan dari lingkungan lain">
            <p>
              {DESTINATION_FORM.filter((d) => s.otherEnvironment.includes(d.key))
                .map((d) => d.label)
                .join(', ')}{' '}
              tersimpan untuk lingkungan lain dan tidak dipakai di sini. Isi ulang bila diperlukan.
            </p>
          </Banner>
        )}
        <Field
          id={`${prefix}-privacyPolicyUrl`}
          name="privacyPolicyUrl"
          label="Halaman kebijakan privasi toko"
          hint="Wajib. Ditautkan di banner persetujuan; mengubahnya membuat pengunjung ditanya lagi."
          error={update.error}
        >
          <input
            id={`${prefix}-privacyPolicyUrl`}
            className="input"
            type="url"
            inputMode="url"
            placeholder="https://"
            value={url}
            disabled={off}
            onChange={(e) => {
              setUrl(e.target.value);
              setSaveState('idle');
              update.resetKey();
            }}
          />
        </Field>
        {s.privacyPageUrl && s.privacyPageUrl !== url.trim() && !off && (
          <p>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setUrl(s.privacyPageUrl ?? '');
                setSaveState('idle');
                update.resetKey();
              }}
            >
              Pakai halaman kebijakan privasi toko ini
            </button>{' '}
            {s.privacyPageUrl}
          </p>
        )}
        {DESTINATION_FORM.map((f) => {
          const d = drafts[f.key];
          const old = saved(f.key);
          const at = (name: string): string => `${prefix}-${f.key}-${name}`;
          const err = (name: string): string => `destinations.${f.key}.${name}`;
          return (
            <fieldset
              key={f.key}
              className="stack-sm"
              style={{
                border: 0,
                borderTop: '1px solid var(--border)',
                margin: 0,
                padding: 'var(--s4) 0 0',
              }}
            >
              <legend className="card-title" style={{ padding: 0, marginBottom: 'var(--s2)' }}>
                {f.label}
              </legend>
              <Field
                id={at('publicId')}
                name={err('publicId')}
                label={f.idLabel}
                hint={f.idHint}
                error={update.error}
              >
                <input
                  id={at('publicId')}
                  className="input"
                  autoComplete="off"
                  spellCheck={false}
                  value={d.publicId}
                  disabled={off}
                  onChange={(e) => patch(f.key, { publicId: e.target.value })}
                />
              </Field>
              <Field
                id={at('secret')}
                name={err('secret')}
                label={f.secretLabel}
                hint={
                  hasSecret(old) && !old.secretUsable
                    ? 'Token lama tidak dapat dibaca lagi karena kunci server berubah. Isi ulang.'
                    : hasSecret(old)
                      ? `Terisi sejak ${formatDateTime(old.secretSetAt, tz)}. Kosongkan bila tidak diganti; wajib diisi ulang bila ${f.idLabel} berubah.`
                      : 'Hanya untuk pengiriman dari server. Tidak ditampilkan lagi sesudah disimpan.'
                }
                error={update.error}
              >
                <input
                  id={at('secret')}
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={d.secret}
                  disabled={off || !settings.secretsAvailable}
                  onChange={(e) => patch(f.key, { secret: e.target.value, clearSecret: false })}
                />
              </Field>
              {hasSecret(old) && (
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={d.clearSecret}
                    disabled={off}
                    onChange={(e) => patch(f.key, { clearSecret: e.target.checked, secret: '' })}
                  />
                  <span>Hapus token yang tersimpan</span>
                </label>
              )}
              {!production && f.key !== 'GA4' && (
                <Field
                  id={at('testEventCode')}
                  name={err('testEventCode')}
                  label="Kode uji (Test Events)"
                  hint="Membuat data dari lingkungan ini masuk ke Test Events, bukan laporan."
                  error={update.error}
                >
                  <input
                    id={at('testEventCode')}
                    className="input"
                    autoComplete="off"
                    value={d.testEventCode}
                    disabled={off}
                    onChange={(e) => patch(f.key, { testEventCode: e.target.value })}
                  />
                </Field>
              )}
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={d.browserEnabled}
                  disabled={off}
                  onChange={(e) => patch(f.key, { browserEnabled: e.target.checked })}
                />
                <span>Pasang tag di toko</span>
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={d.serverEnabled}
                  disabled={off}
                  onChange={(e) => patch(f.key, { serverEnabled: e.target.checked })}
                />
                <span>
                  Kirim dari server
                  {d.serverEnabled && !settings.serverModuleActive && (
                    <span className="small muted" style={{ display: 'block' }}>
                      Belum berjalan sampai "Pengiriman dari server" di atas diaktifkan.
                    </span>
                  )}
                </span>
              </label>
            </fieldset>
          );
        })}
        <FormError error={update.error} fields={FIELDS} />
        {conflict && latest.updatedAt !== s.updatedAt && (
          <div className="row">
            <button type="button" className="btn btn-sm" onClick={() => adopt(latest)}>
              Buang isian dan pakai data terbaru
            </button>
          </div>
        )}
        {canManage && (
          <>
            <p className="small muted">
              Menambah tujuan membuat pengunjung yang sudah memilih ditanya lagi. Untuk berhenti
              memakai sebuah tujuan, hapus kedua centangnya.
            </p>
            <div className="row">
              <SubmitButton
                pending={update.pending || saveState === 'refreshing'}
                label="Simpan"
                pendingLabel="Menyimpan…"
              />
              <span className="small" role="status">
                {saveState === 'saved' ? 'Tersimpan.' : ''}
              </span>
            </div>
          </>
        )}
      </form>
    </section>
  );
}

function ConsentCard({
  storefronts,
}: {
  readonly storefronts: readonly AnalyticsStorefront[];
}): JSX.Element {
  const summary = useQueryProcedure<ConsentSummary>(ANALYTICS_PROCEDURES.consentSummary, {});
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Persetujuan pengunjung</h2>
      </div>
      <div className="card-body stack">
        <p className="small muted">
          Pengunjung yang memilih dalam 30 hari terakhir. Yang menutup atau mengabaikan banner tidak
          tercatat dan tidak dilacak.
        </p>
        {summary.error !== null && (
          <Banner tone="danger" title="Ringkasan tidak dapat dimuat">
            <p>{describeError(summary.error)}</p>
          </Banner>
        )}
        {summary.data !== null && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Toko</th>
                  <th scope="col">Setuju Analytics</th>
                  <th scope="col">Setuju Pemasaran</th>
                </tr>
              </thead>
              <tbody>
                {storefronts.map((s) => {
                  const row = summary.data?.items.find((i) => i.storefrontId === s.storefrontId);
                  return (
                    <tr key={s.storefrontId}>
                      <td>{s.name}</td>
                      <td>{share(row?.analytics ?? 0, row?.total ?? 0)}</td>
                      <td>{share(row?.marketing ?? 0, row?.total ?? 0)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
