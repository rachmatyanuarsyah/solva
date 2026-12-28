/**
 * Order manual (S5c) — kontrak R1a `10` §7.3 "Layar admin".
 *
 * Tab "Order manual" (permission `order.createManual`):
 *  - draft milik storefront internal (dari `order.manualContext`, urut `created_at`) dengan
 *    aksi ubah, buang, dan tempatkan;
 *  - form buat/ubah draft: customer, metode kirim storefront internal, alamat bila metode
 *    mewajibkan, baris SKU + qty. Harga, pajak, dan total selalu dihitung server; layar hanya
 *    menampilkan ringkasan yang dikembalikan.
 *
 *  - "pesanan lama" (kontrak `14` §4.1): sudah dibayar sebelum memakai Solva; harga dan ongkir
 *    diketik, tidak ditempatkan, melainkan masuk lewat saldo awal.
 *
 * Tempatkan mengirim `expectedTotal` (total draft yang ditampilkan) dan `expectedUpdatedAt`
 * (versi yang ditinjau): harga berubah → `PRICE_CHANGED`, draft diubah orang lain →
 * `CONFLICT STALE_DRAFT`. Order yang sudah ditempatkan tampil di tab "Pesanan" dengan filter
 * storefront "Order manual"; unggah bukti oleh staf ada di detail pesanan.
 */
import { useCallback, useState } from 'react';
import type { FormEvent } from 'react';
import { ORDER_PROCEDURES } from '../lib/contracts-orders.js';
import type { OrderDetail } from '../lib/contracts-orders.js';
import type { Sku } from '../lib/contracts-r1a.js';
import { OPENING_PROCEDURES } from '../lib/contracts-opening.js';
import { formatDateTime, formatRupiah, parseRupiahInput } from '../lib/format.js';
import { ProofUploadForm } from '../components/proof.js';
import { uploadPaymentProof } from '../lib/uploads.js';
import { fieldErrorsOf, isApiError } from '../lib/errors.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { SkuPicker } from '../components/sku-picker.js';

const PROC = {
  context: 'order.manualContext',
  create: 'order.createManual',
  update: 'order.updateDraft',
  discard: 'order.discardDraft',
  place: 'order.place',
} as const;

const MAX_LINES = 100;
const MAX_QTY = 9999;

interface ShippingOption {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly methodType: string;
  readonly fee: string;
  readonly pickupNote: string | null;
  readonly requiresAddress: boolean;
}

interface ManualContext {
  readonly storefrontId: string | null;
  readonly shippingMethods: readonly ShippingOption[];
  readonly drafts: readonly {
    readonly id: string;
    readonly orderNumber: string;
    readonly customerName: string;
    readonly totalAmount: string;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly isOpening: boolean;
    /** Ada di dokumen saldo awal yang sudah diajukan. */
    readonly openingLocked: boolean;
  }[];
}

type Draft = ManualContext['drafts'][number];

interface Totals {
  readonly subtotal: string;
  readonly shipping: string;
  readonly tax: string;
  readonly total: string;
  readonly pricesIncludeTax: boolean;
}

interface DraftResult {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly status: 'DRAFT';
  readonly totals: Totals;
  readonly updatedAt: string;
}

interface PlaceResult {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly status: 'PLACED';
  readonly totals: Totals;
  readonly paymentDeadlineAt: string;
  readonly instructions: {
    readonly amount: string;
    readonly reference: string;
    readonly deadlineAt: string;
    readonly accounts: readonly {
      readonly bankName: string;
      readonly accountNumber: string;
      readonly accountHolder: string;
    }[];
  };
}

/** [kunci, label, wajib, panjang maks.] — sama dengan `parseContact` server. */
const ADDRESS_FIELDS = [
  ['recipientName', 'Nama penerima', true, 120],
  ['phone', 'Telepon penerima', true, 20],
  ['line1', 'Alamat', true, 200],
  ['line2', 'Alamat (lanjutan)', false, 200],
  ['district', 'Kecamatan', true, 100],
  ['city', 'Kota/kabupaten', true, 100],
  ['province', 'Provinsi', true, 100],
  ['postalCode', 'Kode pos', true, 5],
  ['note', 'Catatan', false, 500],
] as const;

type AddressKey = (typeof ADDRESS_FIELDS)[number][0];
type Address = Record<AddressKey, string>;

const EMPTY_ADDRESS: Address = {
  recipientName: '',
  phone: '',
  line1: '',
  line2: '',
  district: '',
  city: '',
  province: '',
  postalCode: '',
  note: '',
};

interface FormLine {
  readonly skuId: string;
  readonly label: string;
  readonly qty: string;
  /** Rupiah ketikan; hanya dipakai pesanan lama. */
  readonly price: string;
}

interface FormInitial {
  readonly opening: boolean;
  readonly fee: string;
  readonly orderId: string;
  readonly updatedAt: string;
  readonly customer: { email: string; fullName: string; phone: string };
  readonly customerMasked: boolean;
  readonly shippingMethodId: string;
  readonly address: Address | null;
  readonly lines: readonly FormLine[];
}

export function ManualOrdersTab({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const ctx = useQueryProcedure<ManualContext>(PROC.context, {});
  const [mode, setMode] = useState<
    | { kind: 'list' }
    | { kind: 'create' }
    | { kind: 'edit'; draft: Draft }
    | { kind: 'place'; draft: Draft }
    | { kind: 'discard'; draft: Draft }
  >({ kind: 'list' });
  const [placed, setPlaced] = useState<PlaceResult | null>(null);
  const [saved, setSaved] = useState<{ result: DraftResult; opening: boolean } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const open = (next: typeof mode): void => {
    setPlaced(null);
    setSaved(null);
    setNotice(null);
    setMode(next);
  };
  const back = useCallback(() => {
    setMode({ kind: 'list' });
    ctx.reload();
  }, [ctx]);
  const data = ctx.data;
  return (
    <div className="stack">
      <AsyncBoundary
        loading={ctx.loading && data === null}
        error={ctx.error}
        isEmpty={false}
        emptyTitle=""
        emptyText=""
        onRetry={ctx.reload}
      >
        {data !== null && data.storefrontId === null && (
          <Banner tone="warning" title="Storefront order manual belum tersedia">
            <p>
              Company ini belum punya storefront internal "Order manual". Hubungi admin platform.
            </p>
          </Banner>
        )}
        {data !== null && data.storefrontId !== null && (
          <>
            {notice !== null && (
              <Banner tone="info" title={notice}>
                <p>Daftar draft sudah dimuat ulang.</p>
              </Banner>
            )}
            {placed !== null && <PlacedBanner result={placed} timeZone={timeZone} />}
            {saved !== null && <SavedBanner {...saved} />}
            {mode.kind === 'create' && (
              <DraftForm
                context={data}
                initial={null}
                onCancel={back}
                onSaved={(result, opening) => {
                  setSaved({ result, opening });
                  back();
                }}
              />
            )}
            {mode.kind === 'edit' && (
              <EditDraft
                context={data}
                draft={mode.draft}
                onCancel={back}
                onSaved={(result, opening) => {
                  setSaved({ result, opening });
                  back();
                }}
              />
            )}
            {mode.kind === 'place' && (
              <PlacePanel
                draft={mode.draft}
                onCancel={() => setMode({ kind: 'list' })}
                onPlaced={(r) => {
                  setPlaced(r);
                  setNotice(null);
                  back();
                }}
                onStale={() => {
                  setNotice('Draft berubah atau sudah diproses staf lain; periksa lagi');
                  back();
                }}
              />
            )}
            {mode.kind === 'discard' && (
              <DiscardPanel
                draft={mode.draft}
                onCancel={back}
                onDone={() => {
                  setNotice(`Draft ${mode.draft.orderNumber} dibuang`);
                  back();
                }}
              />
            )}
            {mode.kind === 'list' && (
              <section className="card">
                <div className="card-head">
                  <h2 className="card-title">Draft order manual</h2>
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => open({ kind: 'create' })}
                    >
                      Buat order manual
                    </button>
                    <button type="button" className="btn btn-sm" onClick={ctx.reload}>
                      Muat ulang
                    </button>
                  </div>
                </div>
                <div className="card-body stack">
                  {data.drafts.length === 0 ? (
                    <p className="small muted">
                      Belum ada draft. Order yang sudah ditempatkan ada di tab Pesanan (filter
                      storefront "Order manual").
                    </p>
                  ) : (
                    <div className="table-wrap">
                      <table className="table">
                        <thead>
                          <tr>
                            <th scope="col">Nomor</th>
                            <th scope="col">Customer</th>
                            <th scope="col" className="num">
                              Total
                            </th>
                            <th scope="col">Dibuat</th>
                            <th scope="col">Diubah</th>
                            <th scope="col">Aksi</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.drafts.map((d) => (
                            <tr key={d.id}>
                              <td className="mono">
                                {d.orderNumber} <Badge tone="neutral">Draft</Badge>{' '}
                                {d.isOpening && <Badge tone="info">Pesanan lama</Badge>}
                              </td>
                              <td>{d.customerName}</td>
                              <td className="num">{formatRupiah(d.totalAmount)}</td>
                              <td className="small">{formatDateTime(d.createdAt, timeZone)}</td>
                              <td className="small">{formatDateTime(d.updatedAt, timeZone)}</td>
                              <td>
                                {d.openingLocked ? (
                                  <span className="small muted">
                                    Terkunci: saldo awal sudah diajukan
                                  </span>
                                ) : (
                                  <div className="row">
                                    {!d.isOpening && (
                                      <button
                                        type="button"
                                        className="btn btn-sm btn-primary"
                                        onClick={() => open({ kind: 'place', draft: d })}
                                      >
                                        Tempatkan
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      onClick={() => open({ kind: 'edit', draft: d })}
                                    >
                                      Ubah
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-ghost"
                                      onClick={() => open({ kind: 'discard', draft: d })}
                                    >
                                      Buang
                                    </button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </section>
            )}
          </>
        )}
      </AsyncBoundary>
    </div>
  );
}

function SavedBanner({
  result,
  opening,
}: {
  readonly result: DraftResult;
  readonly opening: boolean;
}): JSX.Element {
  const t = result.totals;
  return (
    <Banner tone="info" title={`Draft ${result.orderNumber} disimpan`}>
      <p className="small">
        {opening ? 'Harga ketikan' : 'Harga dihitung server'}: subtotal {formatRupiah(t.subtotal)} ·
        ongkir {formatRupiah(t.shipping)} · pajak
        {t.pricesIncludeTax ? ' (termasuk dalam harga)' : ''} {formatRupiah(t.tax)} ·{' '}
        <strong>total {formatRupiah(t.total)}</strong>.
      </p>
      <p className="small">
        {opening ? (
          <>
            Masukkan nomor <span className="mono">{result.orderNumber}</span> dan total ini ke
            Akuntansi → Saldo awal → Pesanan lama yang sudah dibayar.
          </>
        ) : (
          'Periksa total ini sebelum menempatkan order.'
        )}
      </p>
    </Banner>
  );
}

function PlacedBanner({
  result,
  timeZone,
}: {
  readonly result: PlaceResult;
  readonly timeZone: string;
}): JSX.Element {
  const i = result.instructions;
  return (
    <Banner tone="info" title={`Order ${result.orderNumber} ditempatkan`}>
      <p>
        Tagihan {formatRupiah(i.amount)} · referensi <span className="mono">{i.reference}</span> ·
        batas bayar {formatDateTime(i.deadlineAt, timeZone)}. Email instruksi transfer dikirim ke
        customer.
      </p>
      {i.accounts.length > 0 && (
        <ul className="small">
          {i.accounts.map((a) => (
            <li key={`${a.bankName}-${a.accountNumber}`}>
              {a.bankName} <span className="mono">{a.accountNumber}</span> a.n. {a.accountHolder}
            </li>
          ))}
        </ul>
      )}
      <p className="small">
        Bukti transfer yang dikirim customer diunggah dari detail pesanan di tab Pesanan.
      </p>
    </Banner>
  );
}

/** Muat detail draft (`order.get`) lalu tampilkan form dengan isi draft. */
function EditDraft({
  context,
  draft,
  onCancel,
  onSaved,
}: {
  readonly context: ManualContext;
  readonly draft: Draft;
  readonly onCancel: () => void;
  readonly onSaved: (r: DraftResult, opening: boolean) => void;
}): JSX.Element {
  const detail = useQueryProcedure<OrderDetail>(ORDER_PROCEDURES.orderGet, { orderId: draft.id });
  const o = detail.data;
  return (
    <AsyncBoundary
      loading={detail.loading && o === null}
      error={detail.error}
      isEmpty={false}
      emptyTitle=""
      emptyText=""
      onRetry={detail.reload}
    >
      {o !== null && (o.hiddenLineCount > 0 || o.totals === null) && (
        <Banner tone="warning" title="Draft memuat baris di luar scope gudang Anda">
          <p>
            Menyimpan dari sini akan menghapus baris yang tidak terlihat. Minta staf dengan scope
            company untuk mengubah draft ini.
          </p>
          <button type="button" className="btn btn-sm" onClick={onCancel}>
            Kembali
          </button>
        </Banner>
      )}
      {o !== null && o.hiddenLineCount === 0 && o.totals !== null && (
        <DraftForm
          context={context}
          initial={initialFromDetail(o, draft)}
          onCancel={onCancel}
          onSaved={onSaved}
        />
      )}
    </AsyncBoundary>
  );
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Nilai server → isian tanpa "Rp". */
const rupiahInput = (v: string | undefined): string =>
  v === undefined ? '' : formatRupiah(v).replace(/^Rp\s*/, '');

/** Rupiah bulat dari ketikan, atau `null`. */
const wholeRupiah = (raw: string): string | null => {
  const n = parseRupiahInput(raw);
  return n === null || n.includes('.') ? null : n;
};

function initialFromDetail(o: OrderDetail, draft: Draft): FormInitial {
  const addr = o.address;
  return {
    orderId: o.id,
    opening: draft.isOpening,
    fee: rupiahInput(o.totals?.shipping),
    // Versi dari daftar draft: perubahan staf lain setelah itu → CONFLICT STALE_DRAFT.
    updatedAt: draft.updatedAt,
    customer: o.customer.unmasked
      ? { email: o.customer.email, fullName: o.customer.fullName, phone: o.customer.phone }
      : { email: '', fullName: '', phone: '' },
    customerMasked: !o.customer.unmasked,
    shippingMethodId: str(o.shippingMethod?.['id']),
    address:
      addr === null
        ? null
        : (Object.fromEntries(ADDRESS_FIELDS.map(([k]) => [k, str(addr[k])])) as Address),
    lines: o.lines.map((l) => ({
      skuId: l.skuId,
      label: `${l.skuCode} — ${l.productName} ${l.skuName}`,
      qty: String(Math.trunc(Number(l.qty))),
      price: rupiahInput(l.unitPrice),
    })),
  };
}

function DraftForm({
  context,
  initial,
  onCancel,
  onSaved,
}: {
  readonly context: ManualContext;
  readonly initial: FormInitial | null;
  readonly onCancel: () => void;
  readonly onSaved: (r: DraftResult, opening: boolean) => void;
}): JSX.Element {
  const editing = initial !== null;
  const notice = useQueryProcedure<{ readonly possible: boolean }>(
    OPENING_PROCEDURES.notice,
    {},
    !editing,
  );
  const [opening, setOpening] = useState(initial?.opening ?? false);
  const [fee, setFee] = useState(initial?.fee ?? '');
  const [customer, setCustomer] = useState(
    initial?.customer ?? { email: '', fullName: '', phone: '' },
  );
  const [methodId, setMethodId] = useState(
    initial?.shippingMethodId ??
      (context.shippingMethods.length === 1 ? (context.shippingMethods[0]?.id ?? '') : ''),
  );
  const [address, setAddress] = useState<Address>(initial?.address ?? EMPTY_ADDRESS);
  const [lines, setLines] = useState<readonly FormLine[]>(initial?.lines ?? []);
  const [picked, setPicked] = useState<Sku | null>(null);
  const create = useMutationProcedure<Record<string, unknown>, DraftResult>(PROC.create, {
    idempotent: true,
  });
  const update = useMutationProcedure<Record<string, unknown>, DraftResult>(PROC.update, {
    idempotent: true,
  });
  const mutation = editing ? update : create;
  const method = context.shippingMethods.find((m) => m.id === methodId) ?? null;
  const needsAddress = method?.requiresAddress ?? false;
  const pickup = method?.methodType === 'PICKUP';
  const feeRupiah = pickup ? '0' : wholeRupiah(fee);
  const touch = (): void => mutation.resetKey();

  const qtyOk = (q: string): boolean =>
    /^\d{1,4}$/.test(q) && Number(q) >= 1 && Number(q) <= MAX_QTY;
  const addressOk =
    !needsAddress ||
    ADDRESS_FIELDS.every(([k, , required]) => !required || address[k].trim() !== '');
  const valid =
    customer.email.trim() !== '' &&
    customer.fullName.trim() !== '' &&
    customer.phone.trim() !== '' &&
    method !== null &&
    addressOk &&
    lines.length > 0 &&
    lines.length <= MAX_LINES &&
    lines.every((l) => qtyOk(l.qty) && (!opening || wholeRupiah(l.price) !== null)) &&
    (!opening || feeRupiah !== null);

  const addLine = (): void => {
    if (picked === null || lines.some((l) => l.skuId === picked.id)) return;
    touch();
    setLines([
      ...lines,
      { skuId: picked.id, label: `${picked.skuCode} — ${picked.name}`, qty: '1', price: '' },
    ]);
    setPicked(null);
  };

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!valid) return;
    const body: Record<string, unknown> = {
      customer: {
        email: customer.email.trim(),
        fullName: customer.fullName.trim(),
        phone: customer.phone.trim(),
      },
      shippingMethodId: methodId,
      lines: lines.map((l) => ({
        skuId: l.skuId,
        qty: Number(l.qty),
        ...(opening ? { unitPrice: wholeRupiah(l.price) } : {}),
      })),
      ...(opening ? { opening: true, shippingFee: feeRupiah } : {}),
      ...(needsAddress
        ? {
            address: Object.fromEntries(
              ADDRESS_FIELDS.map(([k, , required]) => [
                k,
                required ? address[k].trim() : address[k].trim() === '' ? null : address[k].trim(),
              ]),
            ),
          }
        : {}),
      ...(initial === null
        ? {}
        : { orderId: initial.orderId, expectedUpdatedAt: initial.updatedAt }),
    };
    const r = await mutation.run(body);
    if (r !== null) onSaved(r, opening);
  };

  const conflict = isApiError(mutation.error) && mutation.error.code === 'CONFLICT';
  const fieldErrors = mutation.error === null ? {} : fieldErrorsOf(mutation.error);
  const unsellable =
    isApiError(mutation.error) && Array.isArray(mutation.error.details?.['unsellableSkuIds'])
      ? (mutation.error.details['unsellableSkuIds'] as unknown[])
      : [];
  /** Error per baris dari server: `lines.N.*` atau SKU tidak dapat dijual. */
  function lineError(i: number, skuId: string): string | null {
    const msgs = [
      ...(fieldErrors[`lines.${String(i)}.qty`] ?? []),
      ...(fieldErrors[`lines.${String(i)}.skuId`] ?? []),
      ...(fieldErrors[`lines.${String(i)}.unitPrice`] ?? []),
    ];
    if (unsellable.includes(skuId)) msgs.push('SKU ini tidak dapat dijual di channel Manual');
    return msgs.length === 0 ? null : msgs.join('; ');
  }

  return (
    <section className="card" aria-label={editing ? 'Ubah draft' : 'Buat order manual'}>
      <div className="card-head">
        <h2 className="card-title">{editing ? 'Ubah draft' : 'Buat order manual'}</h2>
        <button type="button" className="btn btn-sm" onClick={onCancel}>
          Tutup
        </button>
      </div>
      <form className="card-body stack" onSubmit={(e) => void submit(e)} noValidate>
        {initial?.customerMasked === true && (
          <Banner tone="warning" title="Data customer disamarkan">
            <p>
              Tanpa izin customer.read, isi ulang email, nama, telepon, dan alamat lengkap customer
              (hanya kota dan provinsi yang terbawa).
            </p>
          </Banner>
        )}
        {(opening || notice.data?.possible === true) && (
          <div className="stack-sm">
            <label className="row">
              <input
                type="checkbox"
                checked={opening}
                disabled={editing}
                aria-describedby="mo-opening-hint"
                onChange={(e) => {
                  touch();
                  setOpening(e.target.checked);
                }}
              />
              Pesanan lama yang sudah dibayar sebelum memakai Solva
            </label>
            <p className="hint" id="mo-opening-hint">
              {editing
                ? 'Jenis draft tidak dapat diganti. Bila salah, buang draft ini lalu buat yang baru.'
                : 'Isi hanya barang yang belum dikirim, dengan harga dan ongkir yang dulu dibayar. Pesanan ini tidak ditempatkan; ia masuk lewat Akuntansi → Saldo awal, tanpa email ke customer.'}
            </p>
          </div>
        )}
        <fieldset className="stack-sm">
          <legend className="label">Customer</legend>
          <div className="grid-2">
            <Field id="mo-email" label="Email" error={mutation.error} name="customer.email">
              <input
                id="mo-email"
                className="input"
                type="email"
                autoComplete="off"
                value={customer.email}
                onChange={(e) => {
                  touch();
                  setCustomer({ ...customer, email: e.target.value });
                }}
              />
            </Field>
            <Field id="mo-fullName" label="Nama" error={mutation.error} name="customer.fullName">
              <input
                id="mo-fullName"
                className="input"
                maxLength={120}
                autoComplete="off"
                value={customer.fullName}
                onChange={(e) => {
                  touch();
                  setCustomer({ ...customer, fullName: e.target.value });
                }}
              />
            </Field>
            <Field id="mo-phone" label="Telepon" error={mutation.error} name="customer.phone">
              <input
                id="mo-phone"
                className="input"
                inputMode="tel"
                autoComplete="off"
                value={customer.phone}
                onChange={(e) => {
                  touch();
                  setCustomer({ ...customer, phone: e.target.value });
                }}
              />
            </Field>
            <Field id="mo-shippingMethodId" label="Metode kirim" error={mutation.error}>
              <select
                id="mo-shippingMethodId"
                className="input"
                value={methodId}
                onChange={(e) => {
                  touch();
                  setMethodId(e.target.value);
                }}
              >
                <option value="">Pilih metode</option>
                {context.shippingMethods.map((m) => (
                  <option key={m.id} value={m.id}>
                    {opening ? m.name : `${m.name} · ${formatRupiah(m.fee)}`}
                  </option>
                ))}
              </select>
            </Field>
            {opening && !pickup && (
              <Field
                id="mo-shippingFee"
                name="shippingFee"
                label="Ongkir yang sudah dibayar"
                hint="Rupiah bulat, contoh 15.000. Isi 0 bila tanpa ongkir."
                error={mutation.error}
              >
                <input
                  id="mo-shippingFee"
                  className="input"
                  inputMode="numeric"
                  autoComplete="off"
                  value={fee}
                  onChange={(e) => {
                    touch();
                    setFee(e.target.value);
                  }}
                />
              </Field>
            )}
          </div>
          {initial !== null &&
            initial.shippingMethodId !== '' &&
            methodId === initial.shippingMethodId &&
            method === null && (
              <p className="small field-error">
                Metode kirim draft ini tidak aktif lagi; pilih metode lain.
              </p>
            )}
          {context.shippingMethods.length === 0 && (
            <p className="small field-error">
              Storefront "Order manual" belum punya metode kirim aktif. Tambahkan di tab Metode
              kirim.
            </p>
          )}
        </fieldset>
        {needsAddress && (
          <fieldset className="stack-sm">
            <legend className="label">Alamat pengiriman</legend>
            <div className="grid-2">
              {ADDRESS_FIELDS.map(([k, label, required, max]) => (
                <Field
                  key={k}
                  id={`mo-addr-${k}`}
                  label={required ? label : `${label} (opsional)`}
                  error={mutation.error}
                  name={`address.${k}`}
                >
                  <input
                    id={`mo-addr-${k}`}
                    className="input"
                    autoComplete="off"
                    maxLength={max}
                    {...(k === 'postalCode' || k === 'phone'
                      ? { inputMode: 'numeric' as const }
                      : {})}
                    value={address[k]}
                    onChange={(e) => {
                      touch();
                      setAddress({ ...address, [k]: e.target.value });
                    }}
                  />
                </Field>
              ))}
            </div>
          </fieldset>
        )}
        <fieldset className="stack-sm">
          <legend className="label">Barang</legend>
          {lines.length > 0 && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">SKU</th>
                    <th scope="col" className="num">
                      Qty
                    </th>
                    {opening && (
                      <th scope="col" className="num">
                        Harga satuan
                      </th>
                    )}
                    <th scope="col">
                      <span className="sr-only">Aksi</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => (
                    <tr key={l.skuId}>
                      <td>
                        {l.label}
                        {lineError(i, l.skuId) !== null && (
                          <p className="field-error" id={`mo-line-${String(i)}-error`}>
                            {lineError(i, l.skuId)}
                          </p>
                        )}
                      </td>
                      <td className="num">
                        <input
                          className="input"
                          inputMode="numeric"
                          aria-label={`Qty ${l.label}`}
                          aria-invalid={!qtyOk(l.qty) || lineError(i, l.skuId) !== null}
                          {...(lineError(i, l.skuId) === null
                            ? {}
                            : { 'aria-describedby': `mo-line-${String(i)}-error` })}
                          value={l.qty}
                          onChange={(e) => {
                            touch();
                            setLines(
                              lines.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)),
                            );
                          }}
                        />
                      </td>
                      {opening && (
                        <td className="num">
                          <input
                            className="input"
                            inputMode="numeric"
                            aria-label={`Harga satuan ${l.label}`}
                            aria-invalid={
                              (l.price !== '' && wholeRupiah(l.price) === null) ||
                              lineError(i, l.skuId) !== null
                            }
                            {...(lineError(i, l.skuId) === null
                              ? {}
                              : { 'aria-describedby': `mo-line-${String(i)}-error` })}
                            value={l.price}
                            onChange={(e) => {
                              touch();
                              setLines(
                                lines.map((x, j) =>
                                  j === i ? { ...x, price: e.target.value } : x,
                                ),
                              );
                            }}
                          />
                        </td>
                      )}
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => {
                            touch();
                            setLines(lines.filter((_, j) => j !== i));
                          }}
                        >
                          Hapus
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {lines.length < MAX_LINES && (
            <div className="stack-sm">
              <SkuPicker idPrefix="mo-sku" value={picked} onChange={setPicked} />
              <div className="row">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={picked === null || lines.some((l) => l.skuId === picked.id)}
                  onClick={addLine}
                >
                  Tambah baris
                </button>
                <span className="small muted">
                  Qty 1–9.999 per baris, maksimal 100 baris.{' '}
                  {opening
                    ? 'Harga satuan ditulis dalam rupiah bulat, contoh 50.000.'
                    : 'Harga dari price list channel Manual dihitung server saat disimpan.'}
                </span>
              </div>
            </div>
          )}
        </fieldset>
        {conflict && (
          <Banner tone="warning" title="Draft sudah diubah atau diproses staf lain">
            <p>Tutup form ini; daftar draft dimuat ulang dengan versi terbaru.</p>
          </Banner>
        )}
        <FormError
          error={mutation.error}
          fields={[
            'customer.email',
            'customer.fullName',
            'customer.phone',
            'shippingMethodId',
            ...(opening && !pickup ? ['shippingFee'] : []),
            ...ADDRESS_FIELDS.map(([k]) => `address.${k}`),
            ...lines.flatMap((_, i) => [
              `lines.${String(i)}.qty`,
              `lines.${String(i)}.skuId`,
              `lines.${String(i)}.unitPrice`,
            ]),
          ]}
        />
        <div className="row">
          <SubmitButton
            pending={mutation.pending}
            disabled={!valid}
            label={editing ? 'Simpan perubahan' : 'Simpan draft'}
            pendingLabel="Menyimpan…"
          />
          <span className="small">
            {opening
              ? 'Stok baru dipesan saat saldo awal diposting. Tidak ada email ke customer.'
              : 'Draft belum memesan stok dan belum mengirim email. Tempatkan dari daftar draft.'}
          </span>
        </div>
      </form>
    </section>
  );
}

function PlacePanel({
  draft,
  onCancel,
  onPlaced,
  onStale,
}: {
  readonly draft: Draft;
  readonly onCancel: () => void;
  readonly onPlaced: (r: PlaceResult) => void;
  readonly onStale: () => void;
}): JSX.Element {
  const mutation = useMutationProcedure<Record<string, unknown>, PlaceResult>(PROC.place, {
    idempotent: true,
  });
  const conflict = isApiError(mutation.error) && mutation.error.code === 'CONFLICT';
  const priceChanged = isApiError(mutation.error) && mutation.error.code === 'PRICE_CHANGED';
  return (
    <section className="card" aria-label="Tempatkan order manual">
      <div className="card-body stack">
        {priceChanged && (
          <Banner tone="warning" title="Harga berubah sejak draft disimpan">
            <p>Buka draft dan simpan ulang untuk menghitung harga terbaru, lalu tempatkan lagi.</p>
          </Banner>
        )}
        <ConfirmBar
          title={`Tempatkan ${draft.orderNumber}?`}
          impact={[
            `Total ${formatRupiah(draft.totalAmount)} untuk ${draft.customerName}.`,
            'Stok dipesan dan tagihan transfer dibuat dengan batas waktu pembayaran.',
            'Email instruksi transfer dikirim ke customer.',
            'Setelah ditempatkan, isi order tidak bisa diubah lagi.',
          ]}
          confirmLabel="Tempatkan order"
          pendingLabel="Menempatkan…"
          pending={mutation.pending}
          confirmDisabled={priceChanged || conflict}
          error={priceChanged ? null : mutation.error}
          onConfirm={() => {
            void mutation
              .run({
                orderId: draft.id,
                expectedTotal: draft.totalAmount,
                expectedUpdatedAt: draft.updatedAt,
              })
              .then((r) => {
                if (r !== null) onPlaced(r);
              });
          }}
          onCancel={conflict || priceChanged ? onStale : onCancel}
        />
      </div>
    </section>
  );
}

function DiscardPanel({
  draft,
  onCancel,
  onDone,
}: {
  readonly draft: Draft;
  readonly onCancel: () => void;
  readonly onDone: () => void;
}): JSX.Element {
  const mutation = useMutationProcedure<{ orderId: string }, unknown>(PROC.discard, {
    idempotent: true,
  });
  const conflict = isApiError(mutation.error) && mutation.error.code === 'CONFLICT';
  return (
    <section className="card" aria-label="Buang draft">
      <div className="card-body">
        <ConfirmBar
          title={`Buang draft ${draft.orderNumber}?`}
          tone="danger"
          impact={[
            'Draft dibatalkan dan hilang dari daftar.',
            'Belum ada stok atau tagihan yang terpengaruh.',
            'Tidak dapat diurungkan.',
          ]}
          confirmLabel="Buang draft"
          pendingLabel="Membuang…"
          pending={mutation.pending}
          confirmDisabled={conflict}
          error={mutation.error}
          onConfirm={() => {
            void mutation.run({ orderId: draft.id }).then((r) => {
              if (r !== null) onDone();
            });
          }}
          onCancel={onCancel}
        />
      </div>
    </section>
  );
}

/**
 * Unggah bukti transfer oleh staf (kontrak `10` §7.3, ADR-0048) untuk order mana pun yang
 * menerima bukti. Server menegakkan permission, status payment, isi file, dan batas laju;
 * layar hanya memeriksa tipe dan ukuran supaya file salah tidak dikirim.
 */
export function StaffProofUpload({
  orderId,
  onUploaded,
}: {
  readonly orderId: string;
  /** Dipanggil setelah sukses; panel ini lalu hilang (payment `UNDER_REVIEW`). */
  readonly onUploaded: () => void;
}): JSX.Element {
  return (
    <ProofUploadForm
      id="staff-proof-file"
      title="Unggah bukti transfer"
      hint="Untuk bukti yang dikirim customer lewat email atau chat. Bila Anda sendiri yang nanti mencatat receipt, alasan verifikasi wajib diisi."
      upload={(file, key) => uploadPaymentProof(orderId, file, key)}
      onUploaded={onUploaded}
    />
  );
}
