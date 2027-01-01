/**
 * SCR-005 "Storefront dan domain" — domain toko (kontrak R1a `19` §2–§8, FR-022).
 *
 * Aturan ditegakkan server; layar menyembunyikan aksi yang pasti ditolak dan menampilkan
 * pesan server untuk sisanya. Daftar berbentuk tumpukan (bukan tabel) supaya terbaca di ponsel.
 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import {
  DOMAIN_FAILURE,
  DOMAIN_PROCEDURES,
  DOMAIN_STATUS,
  PRIMARY_IMPACT,
  canSetPrimary,
  canVerify,
  failureHint,
  removeImpact,
} from '../lib/contracts-domains.js';
import type { DnsRecord, DomainStorefront, StorefrontDomain } from '../lib/contracts-domains.js';
import { useCompanyTimeZone } from '../lib/company.js';
import { describeError } from '../lib/errors.js';
import { formatDateTime } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { AsyncBoundary, Badge, Banner, LoadingState } from '../components/states.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';

const MANAGE = 'storefront.domain.manage';

export function DomainsScreen(): JSX.Element {
  const tz = useCompanyTimeZone();
  const storefronts = useQueryProcedure<DomainStorefront[]>(DOMAIN_PROCEDURES.storefronts, {});
  const list = useQueryProcedure<StorefrontDomain[]>(DOMAIN_PROCEDURES.list, {});
  const reload = (): void => {
    storefronts.reload();
    list.reload();
  };
  return (
    <div className="stack">
      <header className="page-head">
        <div>
          <h1 className="page-title">Storefront dan domain</h1>
          <p className="page-subtitle">Alamat web toko Anda.</p>
        </div>
        <button type="button" className="btn btn-sm" onClick={reload}>
          Muat ulang
        </button>
      </header>
      {tz === null ? (
        <LoadingState />
      ) : (
        <AsyncBoundary
          loading={
            (storefronts.loading && storefronts.data === null) ||
            (list.loading && list.data === null)
          }
          error={storefronts.error ?? list.error}
          isEmpty={(storefronts.data ?? []).length === 0}
          emptyTitle="Belum ada storefront"
          emptyText="Storefront dibuat saat company disiapkan."
          onRetry={reload}
        >
          {(storefronts.data ?? []).map((s) => (
            <StorefrontCard
              key={s.id}
              storefront={s}
              domains={(list.data ?? []).filter((d) => d.storefrontId === s.id)}
              timeZone={tz}
              onChanged={list.reload}
            />
          ))}
        </AsyncBoundary>
      )}
    </div>
  );
}

type Pending = { readonly kind: 'primary' | 'remove'; readonly target: StorefrontDomain };

function StorefrontCard({
  storefront,
  domains,
  timeZone,
  onChanged,
}: {
  readonly storefront: DomainStorefront;
  readonly domains: readonly StorefrontDomain[];
  readonly timeZone: string;
  readonly onChanged: () => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const canManage = hasPermission(MANAGE);
  const [action, setAction] = useState<Pending | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const verify = useMutationProcedure<{ domainId: string }, StorefrontDomain>(
    DOMAIN_PROCEDURES.verify,
    { idempotent: false },
  );
  const setPrimary = useMutationProcedure<{ domainId: string }, StorefrontDomain>(
    DOMAIN_PROCEDURES.setPrimary,
    { idempotent: true },
  );
  const remove = useMutationProcedure<{ domainId: string }, { removed: true }>(
    DOMAIN_PROCEDURES.remove,
    { idempotent: true },
  );
  const [silent, setSilent] = useState<string | null>(null);
  const saving = setPrimary.pending || remove.pending;
  // Domain yang dikonfirmasi sudah tidak ada: errornya tetap harus terlihat.
  const orphanError =
    action !== null && !domains.some((d) => d.id === action.target.id)
      ? (setPrimary.error ?? remove.error)
      : null;
  const hasCustom = domains.some((d) => d.domainType === 'CUSTOM');

  const openAction = (next: Pending | null): void => {
    setPrimary.clearError();
    remove.clearError();
    setPrimary.resetKey();
    remove.resetKey();
    verify.clearError();
    setAction(next);
  };

  const check = async (domainId: string): Promise<void> => {
    setChecking(domainId);
    setSilent(null);
    verify.clearError();
    const result = await verify.run({ domainId });
    // Resolver tidak menjawab: status berubah tanpa alasan gagal (`19` §3).
    if (result?.status === 'PENDING_VERIFICATION' && result.failureReason === null) {
      setSilent(domainId);
    }
    // Juga saat gagal: status di server bisa sudah berubah (mis. oleh worker).
    onChanged();
  };

  const confirm = async (): Promise<void> => {
    if (action === null) return;
    const input = { domainId: action.target.id };
    const done = action.kind === 'primary' ? await setPrimary.run(input) : await remove.run(input);
    if (done !== null) setAction(null);
    // Juga saat gagal: daftar di layar bisa sudah basi.
    onChanged();
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">{storefront.name}</h2>
        {storefront.status !== 'ACTIVE' && <Badge tone="neutral">Nonaktif</Badge>}
      </div>
      <div className="card-body stack">
        {orphanError !== null && (
          <Banner tone="danger" title="Perubahan tidak tersimpan">
            <p>{describeError(orphanError)}</p>
          </Banner>
        )}
        {domains.map((d) => (
          <div key={d.id} className="stack-sm">
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <strong className="mono" style={{ overflowWrap: 'anywhere' }}>
                {d.domain}
              </strong>
              <Badge tone={DOMAIN_STATUS[d.status].tone}>{DOMAIN_STATUS[d.status].label}</Badge>
              {d.isPrimary && <Badge tone="success">Domain utama</Badge>}
              {d.domainType === 'PLATFORM_SUBDOMAIN' && (
                <Badge tone="neutral">Bawaan platform</Badge>
              )}
            </div>
            {d.failureReason !== null && (
              <Banner tone="warning" title={DOMAIN_FAILURE[d.failureReason]}>
                {failureHint(d) !== null && <p>{failureHint(d)}</p>}
              </Banner>
            )}
            {d.domainType === 'CUSTOM' && d.lastCheckedAt !== null && (
              <p className="small muted">
                Terakhir diperiksa {formatDateTime(d.lastCheckedAt, timeZone)}
              </p>
            )}
            {d.status === 'VERIFIED' && d.failureReason === null && (
              <p className="small muted">
                Sertifikat dibuat otomatis. Muat ulang beberapa menit lagi.
              </p>
            )}
            {d.dnsRecords.length > 0 && (
              <DnsGuide
                records={d.dnsRecords}
                open={d.status !== 'ACTIVE' || d.failureReason !== null}
              />
            )}
            {canManage && (
              <div className="row" style={{ flexWrap: 'wrap' }}>
                {canVerify(d) && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={verify.pending}
                    onClick={() => void check(d.id)}
                  >
                    {verify.pending && checking === d.id ? 'Memeriksa…' : 'Periksa sekarang'}
                  </button>
                )}
                {canSetPrimary(d) && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={saving}
                    onClick={() => openAction({ kind: 'primary', target: d })}
                    aria-label={`Jadikan domain utama: ${d.domain}`}
                  >
                    Jadikan domain utama
                  </button>
                )}
                {d.domainType === 'CUSTOM' && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={saving}
                    onClick={() => openAction({ kind: 'remove', target: d })}
                    aria-label={`Hapus domain ${d.domain}`}
                  >
                    Hapus
                  </button>
                )}
              </div>
            )}
            {checking === d.id && canVerify(d) && verify.error !== null && (
              <Banner tone="danger" title="Belum dapat memeriksa">
                <p>{describeError(verify.error)}</p>
              </Banner>
            )}
            {silent === d.id && d.status === 'PENDING_VERIFICATION' && d.failureReason === null && (
              <p className="small muted" role="status">
                Belum ada jawaban DNS. Dicoba lagi otomatis.
              </p>
            )}
            {action !== null && action.target.id === d.id && (
              <ConfirmBar
                key={action.kind}
                title={
                  action.kind === 'primary'
                    ? `Jadikan ${d.domain} domain utama?`
                    : `Hapus domain ${d.domain}?`
                }
                impact={action.kind === 'primary' ? PRIMARY_IMPACT : removeImpact(d)}
                confirmLabel={action.kind === 'primary' ? 'Jadikan domain utama' : 'Hapus domain'}
                pendingLabel="Menyimpan…"
                pending={setPrimary.pending || remove.pending}
                error={action.kind === 'primary' ? setPrimary.error : remove.error}
                tone={action.kind === 'remove' ? 'danger' : 'primary'}
                focusOnMount
                onConfirm={() => void confirm()}
                onCancel={() => openAction(null)}
              />
            )}
          </div>
        ))}
        {canManage && !hasCustom && (
          <AddDomainForm storefrontId={storefront.id} onAdded={onChanged} />
        )}
      </div>
    </section>
  );
}

function DnsGuide({
  records,
  open,
}: {
  readonly records: readonly DnsRecord[];
  readonly open: boolean;
}): JSX.Element {
  const [copied, setCopied] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const copy = async (key: string, value: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      setStatus(`Tersalin: ${key}`);
    } catch {
      // Tanpa izin clipboard nilai tetap dapat diblok dan disalin manual.
      setCopied(null);
      setStatus('Gagal menyalin; blok lalu salin manual.');
    }
  };
  return (
    <details open={open}>
      <summary className="small">Record DNS yang harus dipasang</summary>
      <div className="stack-sm">
        <p className="small muted">
          Pasang record TXT, lalu salah satu dari CNAME (untuk subdomain seperti www) atau A (untuk
          domain tanpa subdomain). Biarkan record ini terpasang selama domain dipakai.
        </p>
        <ul className="plain-list stack-sm">
          {records.map((r) => (
            <li key={r.type} className="stack-sm">
              <strong className="small">{r.type}</strong>
              {(
                [
                  ['Nama', r.name],
                  ['Nilai', r.value],
                ] as const
              ).map(([label, value]) => (
                <div key={label} className="row small" style={{ flexWrap: 'wrap' }}>
                  <span className="muted">{label}</span>
                  <span className="mono" style={{ overflowWrap: 'anywhere' }}>
                    {value}
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void copy(`${label} ${r.type}`, value)}
                    aria-label={`${copied === `${label} ${r.type}` ? 'Tersalin' : 'Salin'} ${label.toLowerCase()} record ${r.type}`}
                  >
                    {copied === `${label} ${r.type}` ? 'Tersalin' : 'Salin'}
                  </button>
                </div>
              ))}
            </li>
          ))}
        </ul>
        <p className="small muted" role="status">
          {status}
        </p>
      </div>
    </details>
  );
}

function AddDomainForm({
  storefrontId,
  onAdded,
}: {
  readonly storefrontId: string;
  readonly onAdded: () => void;
}): JSX.Element {
  const add = useMutationProcedure<{ storefrontId: string; domain: string }, StorefrontDomain>(
    DOMAIN_PROCEDURES.add,
    { idempotent: true },
  );
  const [domain, setDomain] = useState('');
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const created = await add.run({ storefrontId, domain: domain.trim() });
    if (created !== null) {
      setDomain('');
      onAdded();
    }
  };
  const id = `domain-${storefrontId}-domain`;
  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">Tambah domain sendiri</h3>
      <Field
        id={id}
        name="domain"
        label="Nama domain"
        error={add.error}
        hint="Tanpa https://, mis. www.tokoanda.com"
      >
        <input
          id={id}
          className="input mono"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={domain}
          onChange={(e) => {
            setDomain(e.target.value);
            add.resetKey();
          }}
        />
      </Field>
      <FormError error={add.error} fields={['domain']} />
      <div className="row">
        <SubmitButton
          pending={add.pending}
          disabled={domain.trim() === ''}
          label="Tambah domain"
          pendingLabel="Menyimpan…"
        />
      </div>
    </form>
  );
}
