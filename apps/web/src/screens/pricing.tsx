/**
 * SCR-017 — Price list dan cek harga (FR-040, FR-041).
 *
 * Procedure (kontrak R1a `02` §2.2): `pricing.priceList.list/get/create/
 * setItems/activate/archive`, `pricing.resolve`.
 *
 * Batas yang disengaja:
 *  - Kalkulator margin/markup/fee (FR-043) dan floor price (FR-044) adalah
 *    R1b. Bagian "Cek harga" di sini hanya menampilkan hasil resolusi FR-041.
 *  - Price list per channel belum dapat dipilih: belum ada procedure daftar
 *    channel. List baru selalu slot DEFAULT.
 *  - Harga promo berbatas waktu pada list ACTIVE (DEC-R1A-01 opsi A, #80):
 *    setelah batasnya, server menyisipkan item lanjutan dengan harga lama.
 *
 * Uang = string desimal; waktu dibaca dan ditulis di zona waktu company.
 */
import { useCallback, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  PRICE_SOURCE_LABEL,
  R1A_PROCEDURES,
  ROUNDING_LABEL,
  UNSELLABLE_LABEL,
} from '../lib/contracts-r1a.js';
import type {
  PriceList,
  PriceListDetail,
  PriceListStatus,
  ResolvedPrice,
  RoundingRule,
  Sku,
} from '../lib/contracts-r1a.js';
import {
  formatDateTime,
  formatRupiah,
  isoToZonedLocal,
  parseRupiahInput,
  zonedLocalToIso,
} from '../lib/format.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { useCompanyTimeZone } from '../lib/company.js';
import { AsyncBoundary, Badge, Banner, PermissionState } from '../components/states.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { SkuPicker } from '../components/sku-picker.js';

const STATUS_TONE: Record<PriceListStatus, 'neutral' | 'success' | 'warning'> = {
  DRAFT: 'neutral',
  ACTIVE: 'success',
  ARCHIVED: 'warning',
};

function slotLabel(list: Pick<PriceList, 'channelId'>): string {
  return list.channelId === null ? 'Default' : `Channel ${list.channelId.slice(0, 8)}`;
}

/** Label SKU yang pernah dimuat di layar ini (kontrak tidak punya `sku.list`). */
function useSkuLabels(): {
  readonly label: (id: string) => string;
  readonly remember: (skus: readonly Sku[]) => void;
} {
  const [known, setKnown] = useState<ReadonlyMap<string, Sku>>(new Map());
  const remember = useCallback((skus: readonly Sku[]) => {
    setKnown((prev) => {
      if (skus.every((s) => prev.has(s.id))) return prev;
      const next = new Map(prev);
      for (const s of skus) next.set(s.id, s);
      return next;
    });
  }, []);
  const label = useCallback(
    (id: string) => {
      const sku = known.get(id);
      return sku === undefined ? id.slice(0, 8) : `${sku.skuCode} — ${sku.name}`;
    },
    [known],
  );
  return { label, remember };
}

export function PricingScreen(): JSX.Element {
  const { hasPermission, me } = useSession();
  const [selected, setSelected] = useState<string | null>(null);
  const skuLabels = useSkuLabels();
  const timeZone = useCompanyTimeZone();

  if (!hasPermission('pricing.read')) {
    return <PermissionState />;
  }
  if (me?.activeCompanyId === null) {
    return (
      <Banner tone="warning" title="Belum ada company aktif">
        <p>Pilih company di dashboard. Price list dikelola per company.</p>
      </Banner>
    );
  }

  if (timeZone === null) {
    return (
      <Banner tone="danger" title="Zona waktu company tidak diketahui">
        <p>Waktu tidak dapat ditampilkan atau disimpan dengan benar. Muat ulang halaman.</p>
      </Banner>
    );
  }

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Price list dan cek harga</h1>
          <p className="page-subtitle">
            Harga jual per periode berlaku. Urutan resolusi: price list channel → price list default
            → harga dasar SKU (FR-041).
          </p>
        </div>
      </div>
      {selected === null ? (
        <PriceListsCard onSelect={setSelected} />
      ) : (
        <PriceListDetailCard
          priceListId={selected}
          skuLabel={skuLabels.label}
          rememberSkus={skuLabels.remember}
          onBack={() => setSelected(null)}
        />
      )}
      <ResolveCard rememberSkus={skuLabels.remember} />
    </div>
  );
}

function PriceListsCard({ onSelect }: { readonly onSelect: (id: string) => void }): JSX.Element {
  const { hasPermission } = useSession();
  const canManage = hasPermission('pricing.manage');
  const tz = useCompanyTimeZone() ?? 'UTC';
  const [status, setStatus] = useState<PriceListStatus | ''>('');
  const lists = useQueryProcedure<PriceList[]>(
    R1A_PROCEDURES.priceListList,
    status === '' ? {} : { status },
  );
  const [creating, setCreating] = useState(false);

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Price list</h2>
        <div className="row">
          <label className="sr-only" htmlFor="pl-filter-status">
            Status
          </label>
          <select
            id="pl-filter-status"
            className="select"
            value={status}
            onChange={(e) => setStatus(e.target.value as PriceListStatus | '')}
          >
            <option value="">Semua status</option>
            <option value="DRAFT">DRAFT</option>
            <option value="ACTIVE">ACTIVE</option>
            <option value="ARCHIVED">ARCHIVED</option>
          </select>
          <button type="button" className="btn btn-sm" onClick={lists.reload}>
            Muat ulang
          </button>
          {canManage && !creating && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setCreating(true)}
            >
              Price list baru
            </button>
          )}
        </div>
      </div>
      <div className="card-body stack">
        {creating && (
          <CreatePriceListForm
            onCancel={() => setCreating(false)}
            onCreated={(list) => {
              setCreating(false);
              onSelect(list.id);
            }}
          />
        )}
        <AsyncBoundary
          loading={lists.loading && lists.data === null}
          error={lists.error}
          isEmpty={(lists.data ?? []).length === 0}
          emptyTitle={status === '' ? 'Belum ada price list' : `Tidak ada price list ${status}`}
          emptyText="Tanpa price list ACTIVE, harga jual memakai harga dasar SKU."
          onRetry={lists.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Nama</th>
                  <th scope="col">Slot</th>
                  <th scope="col">Pembulatan</th>
                  <th scope="col">Status</th>
                  <th scope="col">Aktif sejak</th>
                </tr>
              </thead>
              <tbody>
                {(lists.data ?? []).map((l) => (
                  <tr key={l.id}>
                    <td>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => onSelect(l.id)}
                      >
                        {l.name}
                      </button>
                    </td>
                    <td className="small">{slotLabel(l)}</td>
                    <td className="small">{ROUNDING_LABEL[l.roundingRule]}</td>
                    <td>
                      <Badge tone={STATUS_TONE[l.status]}>{l.status}</Badge>
                    </td>
                    <td className="small nowrap">{formatDateTime(l.activatedAt, tz)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AsyncBoundary>
      </div>
    </section>
  );
}

function CreatePriceListForm({
  onCancel,
  onCreated,
}: {
  readonly onCancel: () => void;
  readonly onCreated: (list: PriceList) => void;
}): JSX.Element {
  const mutation = useMutationProcedure<Record<string, unknown>, PriceList>(
    R1A_PROCEDURES.priceListCreate,
    { idempotent: true },
  );
  const [name, setName] = useState('');
  const [roundingRule, setRoundingRule] = useState<RoundingRule>('NONE');

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const list = await mutation.run({ name: name.trim(), roundingRule });
    if (list !== null) onCreated(list);
  };

  return (
    <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
      <div className="grid-2">
        <Field id="pl-name" label="Nama price list" error={mutation.error}>
          <input
            id="pl-name"
            className="input"
            value={name}
            onChange={(e) => {
              mutation.resetKey();
              setName(e.target.value);
            }}
          />
        </Field>
        <Field id="pl-roundingRule" label="Pembulatan" error={mutation.error}>
          <select
            id="pl-roundingRule"
            className="select"
            value={roundingRule}
            onChange={(e) => {
              mutation.resetKey();
              setRoundingRule(e.target.value as RoundingRule);
            }}
          >
            {(Object.keys(ROUNDING_LABEL) as RoundingRule[]).map((r) => (
              <option key={r} value={r}>
                {ROUNDING_LABEL[r]}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <p className="hint">
        Slot DEFAULT, mata uang = mata uang dasar company. Dibuat sebagai DRAFT.
      </p>
      <FormError error={mutation.error} fields={['name', 'roundingRule']} />
      <div className="row">
        <SubmitButton
          pending={mutation.pending}
          disabled={name.trim() === ''}
          label="Simpan price list"
          pendingLabel="Menyimpan…"
        />
        <button
          type="button"
          className="btn btn-ghost"
          onClick={onCancel}
          disabled={mutation.pending}
        >
          Batal
        </button>
      </div>
    </form>
  );
}

function PriceListDetailCard({
  priceListId,
  skuLabel,
  rememberSkus,
  onBack,
}: {
  readonly priceListId: string;
  readonly skuLabel: (id: string) => string;
  readonly rememberSkus: (skus: readonly Sku[]) => void;
  readonly onBack: () => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const canManage = hasPermission('pricing.manage');
  const tz = useCompanyTimeZone() ?? 'UTC';
  const detail = useQueryProcedure<PriceListDetail>(R1A_PROCEDURES.priceListGet, { priceListId });
  const activeLists = useQueryProcedure<PriceList[]>(R1A_PROCEDURES.priceListList, {
    status: 'ACTIVE',
  });
  const [confirm, setConfirm] = useState<'activate' | 'archive' | null>(null);
  const activate = useMutationProcedure<{ priceListId: string }, PriceList>(
    R1A_PROCEDURES.priceListActivate,
    { idempotent: true },
  );
  const archive = useMutationProcedure<{ priceListId: string }, PriceList>(
    R1A_PROCEDURES.priceListArchive,
    { idempotent: true },
  );

  const list = detail.data;
  const now = Date.now();
  const items = useMemo(
    () =>
      [...(list?.items ?? [])].sort(
        (a, b) =>
          skuLabel(a.skuId).localeCompare(skuLabel(b.skuId)) ||
          a.effectiveFrom.localeCompare(b.effectiveFrom),
      ),
    [list, skuLabel],
  );
  const displaced = (activeLists.data ?? []).filter(
    (l) => list !== null && l.id !== list.id && l.channelId === list.channelId,
  );

  const runStatus = async (kind: 'activate' | 'archive'): Promise<void> => {
    const m = kind === 'activate' ? activate : archive;
    const result = await m.run({ priceListId });
    if (result !== null) {
      setConfirm(null);
      detail.reload();
      activeLists.reload();
    }
  };

  return (
    <div className="stack">
      <div className="row">
        <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
          ← Daftar price list
        </button>
      </div>
      <AsyncBoundary
        loading={detail.loading && detail.data === null}
        error={detail.error}
        isEmpty={false}
        emptyTitle=""
        emptyText=""
        onRetry={detail.reload}
      >
        {list !== null && (
          <section className="card">
            <div className="card-head">
              <h2 className="card-title">{list.name}</h2>
              <Badge tone={STATUS_TONE[list.status]}>{list.status}</Badge>
            </div>
            <div className="card-body stack">
              <dl className="kv">
                <dt>Slot</dt>
                <dd>{slotLabel(list)}</dd>
                <dt>Mata uang</dt>
                <dd>{list.currency}</dd>
                <dt>Pembulatan</dt>
                <dd>{ROUNDING_LABEL[list.roundingRule]}</dd>
                <dt>Aktif sejak</dt>
                <dd>{formatDateTime(list.activatedAt, tz)}</dd>
              </dl>

              {canManage && confirm === null && list.status !== 'ARCHIVED' && (
                <div className="row">
                  {list.status === 'DRAFT' && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => setConfirm('activate')}
                    >
                      Aktifkan
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => setConfirm('archive')}
                  >
                    Arsipkan
                  </button>
                </div>
              )}
              {confirm === 'activate' && (
                <ConfirmBar
                  title="Aktifkan price list?"
                  impact={[
                    `Harga di list ini berlaku untuk slot ${slotLabel(list)} mulai sekarang.`,
                    activeLists.error !== null
                      ? 'GAGAL memeriksa list ACTIVE lain di slot ini — dampak tidak diketahui. Muat ulang sebelum mengaktifkan.'
                      : activeLists.loading
                        ? 'Memeriksa list ACTIVE lain di slot yang sama…'
                        : displaced.length === 0
                          ? 'Tidak ada list ACTIVE lain di slot ini.'
                          : `List ACTIVE "${displaced.map((d) => d.name).join('", "')}" akan DIARSIPKAN dalam transaksi yang sama (INV-P1).`,
                    `${String(list.items.length)} item harga.`,
                  ]}
                  confirmLabel="Ya, aktifkan"
                  pendingLabel="Mengaktifkan…"
                  pending={activate.pending}
                  confirmDisabled={activeLists.loading || activeLists.error !== null}
                  error={activate.error}
                  onConfirm={() => void runStatus('activate')}
                  onCancel={() => (activate.clearError(), setConfirm(null))}
                />
              )}
              {confirm === 'archive' && (
                <ConfirmBar
                  tone="danger"
                  title="Arsipkan price list?"
                  impact={[
                    list.status === 'ACTIVE'
                      ? `Slot ${slotLabel(list)} tidak lagi punya list ACTIVE: harga jatuh ke tingkat berikutnya (default / harga dasar SKU).`
                      : 'List DRAFT tidak pernah berlaku; tidak ada harga yang berubah.',
                    'List ARCHIVED tidak dapat diubah atau diaktifkan lagi.',
                  ]}
                  confirmLabel="Ya, arsipkan"
                  pendingLabel="Mengarsipkan…"
                  pending={archive.pending}
                  error={archive.error}
                  onConfirm={() => void runStatus('archive')}
                  onCancel={() => (archive.clearError(), setConfirm(null))}
                />
              )}

              <h3 className="card-title">Item harga</h3>
              {items.length === 0 ? (
                <p className="muted small">
                  Belum ada item. SKU tanpa item memakai tingkat resolusi berikutnya.
                </p>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th scope="col">SKU</th>
                        <th scope="col">Harga</th>
                        <th scope="col">Berlaku mulai</th>
                        <th scope="col">Berlaku sampai</th>
                        <th scope="col">Keadaan</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item) => {
                        const from = new Date(item.effectiveFrom).getTime();
                        const until =
                          item.effectiveUntil === null
                            ? null
                            : new Date(item.effectiveUntil).getTime();
                        const state =
                          from > now
                            ? 'Terjadwal'
                            : until !== null && until <= now
                              ? 'Berakhir'
                              : 'Berlaku';
                        return (
                          <tr key={item.id}>
                            <td className="small">{skuLabel(item.skuId)}</td>
                            <td className="nowrap">{formatRupiah(item.price)}</td>
                            <td className="small nowrap">
                              {formatDateTime(item.effectiveFrom, tz)}
                            </td>
                            <td className="small nowrap">
                              {formatDateTime(item.effectiveUntil, tz)}
                            </td>
                            <td>
                              <Badge
                                tone={
                                  state === 'Berlaku'
                                    ? 'success'
                                    : state === 'Terjadwal'
                                      ? 'info'
                                      : 'neutral'
                                }
                              >
                                {state}
                              </Badge>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {canManage && list.status !== 'ARCHIVED' && (
                <SetItemForm
                  // Status berubah (DRAFT → ACTIVE) = aturan berbeda (INV-P2): form dari nol.
                  key={list.status}
                  list={list}
                  rememberSkus={rememberSkus}
                  onSaved={detail.reload}
                />
              )}
            </div>
          </section>
        )}
      </AsyncBoundary>
    </div>
  );
}

function SetItemForm({
  list,
  rememberSkus,
  onSaved,
}: {
  readonly list: PriceListDetail;
  readonly rememberSkus: (skus: readonly Sku[]) => void;
  readonly onSaved: () => void;
}): JSX.Element {
  const tz = useCompanyTimeZone() ?? 'UTC';
  const isActive = list.status === 'ACTIVE';
  const mutation = useMutationProcedure<
    Record<string, unknown>,
    { upserted: number; closed: number; resumed: number }
  >(R1A_PROCEDURES.priceListSetItems, { idempotent: true });
  const defaultFrom = (): string =>
    isoToZonedLocal(new Date(Date.now() + (isActive ? 5 * 60_000 : 0)).toISOString(), tz);
  const [sku, setSku] = useState<Sku | null>(null);
  const [price, setPrice] = useState('');
  const [from, setFrom] = useState(defaultFrom);
  const [until, setUntil] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const edit =
    <T,>(setter: (v: T) => void) =>
    (value: T): void => {
      mutation.resetKey();
      setLocalError(null);
      setSaved(null);
      setter(value);
    };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const amount = parseRupiahInput(price);
    if (amount === null) {
      setLocalError(
        'Harga tidak sah. Titik = ribuan, koma = desimal. Contoh: 15000, 15.000 atau 15.000,50',
      );
      return;
    }
    const effectiveFrom = zonedLocalToIso(from, tz);
    if (effectiveFrom === null) {
      setLocalError('Waktu mulai berlaku wajib diisi.');
      return;
    }
    if (isActive && new Date(effectiveFrom).getTime() < Date.now()) {
      setLocalError('List ACTIVE: waktu mulai tidak boleh di masa lalu (INV-P2).');
      return;
    }
    const effectiveUntil = until === '' ? null : zonedLocalToIso(until, tz);
    if (effectiveUntil !== null && effectiveUntil <= effectiveFrom) {
      setLocalError('"Berlaku sampai" harus setelah "Berlaku mulai".');
      return;
    }
    if (sku === null) return;
    const result = await mutation.run({
      priceListId: list.id,
      items: [
        {
          skuId: sku.id,
          price: amount,
          effectiveFrom,
          ...(effectiveUntil === null ? {} : { effectiveUntil }),
        },
      ],
    });
    if (result !== null) {
      setSaved(
        `${String(result.upserted)} item disimpan${result.closed > 0 ? `, ${String(result.closed)} item lama ditutup` : ''}${result.resumed > 0 ? `, harga lama berlaku lagi setelah batas (${String(result.resumed)} item)` : ''}.${isActive && effectiveUntil !== null && result.resumed === 0 ? ' Harga sebelum promo tidak dilanjutkan (sudah berakhir pada atau sebelum batas ini, atau tidak ada). Bila tidak ada harga terjadwal setelah batas, SKU memakai harga dasar atau tidak dapat dijual — cek di "Cek harga jual".' : ''}`,
      );
      setPrice('');
      setUntil('');
      setFrom(defaultFrom());
      onSaved();
    }
  };

  return (
    <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">
        {isActive ? 'Ubah harga (list ACTIVE)' : 'Tambah / ganti item'}
      </h3>
      {isActive && (
        <Banner tone="info" title="Perubahan pada list ACTIVE">
          <p>
            Item yang berlaku saat harga baru mulai akan ditutup otomatis. Harga mundur ditolak.
            Harga promo berbatas waktu belum didukung (menunggu keputusan #80).
          </p>
        </Banner>
      )}
      <fieldset
        disabled={mutation.pending}
        className="stack"
        style={{ border: 0, padding: 0, margin: 0 }}
      >
        <SkuPicker
          idPrefix="item"
          value={sku}
          onChange={edit(setSku)}
          onSkusLoaded={rememberSkus}
        />
        <div className="grid-2">
          <Field
            id="item-price"
            label={`Harga (${list.currency})`}
            hint="Contoh: 15.000"
            error={mutation.error}
          >
            <input
              id="item-price"
              className="input"
              inputMode="decimal"
              value={price}
              onChange={(e) => edit(setPrice)(e.target.value)}
            />
          </Field>
          <Field
            id="item-effectiveFrom"
            label="Berlaku mulai"
            hint={`Zona waktu ${tz}`}
            error={mutation.error}
          >
            <input
              id="item-effectiveFrom"
              type="datetime-local"
              className="input"
              value={from}
              onChange={(e) => edit(setFrom)(e.target.value)}
            />
          </Field>
          <Field
            id="item-effectiveUntil"
            label="Berlaku sampai (opsional)"
            hint={
              isActive
                ? 'Kosong = tanpa batas. Bila diisi, harga yang berlaku pada waktu mulai otomatis berlaku lagi setelah batas ini. Promo bersambung: buat yang lebih akhir lebih dulu.'
                : 'Kosong = tanpa batas.'
            }
            error={mutation.error}
          >
            <input
              id="item-effectiveUntil"
              type="datetime-local"
              className="input"
              value={until}
              onChange={(e) => edit(setUntil)(e.target.value)}
            />
          </Field>
        </div>
      </fieldset>
      {localError !== null && <p className="field-error">{localError}</p>}
      {saved !== null && (
        <p className="small" role="status">
          {saved}
        </p>
      )}
      <FormError
        error={mutation.error}
        fields={['skuId', 'price', 'effectiveFrom', 'effectiveUntil', 'items']}
      />
      <div className="row">
        <SubmitButton
          pending={mutation.pending}
          disabled={sku === null || price.trim() === ''}
          label="Simpan harga"
          pendingLabel="Menyimpan…"
        />
      </div>
    </form>
  );
}

function ResolveCard({
  rememberSkus,
}: {
  readonly rememberSkus: (skus: readonly Sku[]) => void;
}): JSX.Element {
  const tz = useCompanyTimeZone() ?? 'UTC';
  const [sku, setSku] = useState<Sku | null>(null);
  const [at, setAt] = useState('');
  const [query, setQuery] = useState<{ skuIds: string[]; at?: string } | null>(null);
  const result = useQueryProcedure<ResolvedPrice[]>(R1A_PROCEDURES.resolve, query, query !== null);
  const [localError, setLocalError] = useState<string | null>(null);

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (sku === null) return;
    const atIso = at === '' ? null : zonedLocalToIso(at, tz);
    if (at !== '' && atIso === null) {
      setLocalError('Waktu tidak sah.');
      return;
    }
    setLocalError(null);
    setQuery({ skuIds: [sku.id], ...(atIso === null ? {} : { at: atIso }) });
  };

  const row = result.data?.[0];

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Cek harga jual</h2>
        <Badge tone="neutral">FR-041</Badge>
      </div>
      <form className="card-body stack" onSubmit={submit} noValidate>
        <p className="hint">
          Menampilkan harga yang akan dipakai checkout untuk SKU pada waktu tertentu. Kalkulator
          margin/markup (FR-043) menyusul di R1b.
        </p>
        <SkuPicker
          idPrefix="resolve"
          value={sku}
          onChange={(s) => {
            setSku(s);
            setQuery(null);
          }}
          onSkusLoaded={rememberSkus}
        />
        <Field
          id="resolve-at"
          label="Pada waktu (opsional)"
          hint={`Kosong = sekarang. Zona waktu ${tz}`}
        >
          <input
            id="resolve-at"
            type="datetime-local"
            className="input"
            value={at}
            onChange={(e) => {
              setAt(e.target.value);
              setQuery(null);
            }}
          />
        </Field>
        {localError !== null && <p className="field-error">{localError}</p>}
        <div className="row">
          <button type="submit" className="btn" disabled={sku === null || result.loading}>
            Cek harga
          </button>
        </div>
        {query !== null && (
          <AsyncBoundary
            loading={result.loading && result.data === null}
            error={result.error}
            isEmpty={row === undefined}
            emptyTitle="Tidak ada hasil"
            emptyText="Server tidak mengembalikan hasil untuk SKU ini."
            onRetry={result.reload}
          >
            {row !== undefined &&
              (row.sellable ? (
                <dl className="kv">
                  <dt>Harga</dt>
                  <dd>
                    <strong>{formatRupiah(row.price)}</strong>
                  </dd>
                  <dt>Sumber</dt>
                  <dd>{PRICE_SOURCE_LABEL[row.source]}</dd>
                </dl>
              ) : (
                <Banner tone="warning" title="Tidak dapat dijual">
                  <p>{UNSELLABLE_LABEL[row.reason]}</p>
                </Banner>
              ))}
          </AsyncBoundary>
        )}
      </form>
    </section>
  );
}
