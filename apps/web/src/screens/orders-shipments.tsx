/**
 * Layar pengiriman S7b — kontrak R1a `11` §8.9 (SCR-014, FR-076, FR-077).
 *
 *  - Tab "Pengiriman": antrean "Perlu resi" lebih dulu, lalu status lain; catat resi, terkirim,
 *    gagal, kembali ke pengirim, batalkan resi.
 *  - `OrderShipments`: paket satu pesanan dan riwayatnya, untuk detail pesanan.
 *  - `RecipientPanel`: alamat customer, dimuat hanya saat diminta (setiap pembukaan diaudit).
 *
 * Izin, scope gudang, status, dan versi ditegakkan server; layar hanya menyembunyikan aksi yang
 * pasti ditolak.
 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { FULFILLMENT_PROCEDURES } from '../lib/contracts-fulfillment.js';
import type { FulfillmentDetail } from '../lib/contracts-fulfillment.js';
import { INVENTORY_PROCEDURES } from '../lib/contracts-inventory.js';
import type { Warehouse } from '../lib/contracts-inventory.js';
import {
  COURIER_OPTIONS,
  SHIPMENT_PROCEDURES,
  SHIPMENT_STATUS_LABEL,
  shipmentStatusLabel,
} from '../lib/contracts-shipments.js';
import type {
  ShipmentDetail,
  ShipmentListItem,
  ShipmentListResult,
  ShipmentRecipient,
  ShipmentView,
} from '../lib/contracts-shipments.js';
import { fieldErrorsOf, isApiError } from '../lib/errors.js';
import { formatDateTime, formatDay, formatQuantity, isoToZonedLocal } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useDebounced } from '../lib/use-debounced.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { AsyncBoundary, Badge, Banner, Spinner } from '../components/states.js';

const NEEDS_TRACKING = 'NEEDS_TRACKING';

function ShipmentBadge({ shipment }: { readonly shipment: ShipmentView | null }): JSX.Element {
  if (shipment === null) return <Badge tone="warning">Perlu resi</Badge>;
  const s = shipment.status;
  const tone =
    s === 'DELIVERED'
      ? 'success'
      : s === 'FAILED' || s === 'RETURN_TO_SENDER'
        ? 'danger'
        : s === 'CANCELLED'
          ? 'neutral'
          : 'info';
  return <Badge tone={tone}>{shipmentStatusLabel(s, shipment.deliveryBasis)}</Badge>;
}

function Tracking({ shipment }: { readonly shipment: ShipmentView | null }): JSX.Element {
  if (shipment === null) return <span className="muted">—</span>;
  return (
    <>
      {shipment.courier}
      <br />
      <span className="small mono">{shipment.trackingNumber ?? 'tanpa resi'}</span>
    </>
  );
}

const reasonOf = (error: unknown): unknown =>
  isApiError(error) ? error.details?.['reason'] : undefined;

// ---------------------------------------------------------------------------
// Tab antrean
// ---------------------------------------------------------------------------

export function ShipmentsTab({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const [show, setShow] = useState(NEEDS_TRACKING);
  const [warehouseId, setWarehouseId] = useState('');
  const [orderNumber, setOrderNumber] = useState('');
  const orderFilter = useDebounced(orderNumber.trim().toUpperCase());
  // Baris disimpan utuh: setelah resi dicatat, paket keluar dari antrean tetapi kartunya tetap.
  const [selected, setSelected] = useState<ShipmentListItem | null>(null);
  const warehouses = useQueryProcedure<Warehouse[]>(INVENTORY_PROCEDURES.warehouseList, {
    type: 'PHYSICAL',
  });
  const filter = {
    ...(show === NEEDS_TRACKING ? { needsTracking: true } : show === '' ? {} : { status: show }),
    ...(warehouseId === '' ? {} : { warehouseId }),
    ...(orderFilter === '' ? {} : { orderNumber: orderFilter }),
  };
  const pager = useCursorPager(JSON.stringify(filter));
  const list = useQueryProcedure<ShipmentListResult>(SHIPMENT_PROCEDURES.list, {
    ...filter,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
    limit: 50,
  });
  const items = list.data?.items ?? [];
  const numberError = fieldErrorsOf(list.error)['orderNumber']?.[0];
  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Pengiriman</h2>
          <div className="filter-bar">
            <label className="small" htmlFor="shp-status">
              Tampilkan
            </label>
            <select
              id="shp-status"
              className="input"
              value={show}
              onChange={(e) => setShow(e.target.value)}
            >
              <option value={NEEDS_TRACKING}>Perlu resi</option>
              {Object.entries(SHIPMENT_STATUS_LABEL)
                // `IN_TRANSIT` baru dipakai adapter kurir (R3).
                .filter(([k]) => k !== 'IN_TRANSIT')
                .map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              <option value="">Semua</option>
            </select>
            {(warehouses.data?.length ?? 0) > 1 && (
              <select
                className="input"
                aria-label="Gudang"
                value={warehouseId}
                onChange={(e) => setWarehouseId(e.target.value)}
              >
                <option value="">Semua gudang</option>
                {(warehouses.data ?? []).map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            )}
            <input
              className="input mono"
              aria-label="Nomor pesanan"
              placeholder="SO-2026-…"
              value={orderNumber}
              onChange={(e) => setOrderNumber(e.target.value)}
            />
            <button type="button" className="btn btn-sm" onClick={list.reload}>
              Muat ulang
            </button>
          </div>
        </div>
        <div className="card-body stack">
          {numberError !== undefined && (
            <p className="field-error" role="alert">
              {numberError}
            </p>
          )}
          <AsyncBoundary
            loading={list.loading && list.data === null}
            error={numberError === undefined ? list.error : null}
            isEmpty={items.length === 0 && pager.page === 1}
            emptyTitle={
              show === NEEDS_TRACKING ? 'Tidak ada paket yang perlu resi' : 'Tidak ada paket'
            }
            emptyText="Paket muncul di sini setelah barang pesanan dengan ongkir diserahkan di tab Fulfillment."
            onRetry={list.reload}
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Pesanan</th>
                    <th scope="col">Fulfillment</th>
                    <th scope="col">Gudang</th>
                    <th scope="col">Diserahkan</th>
                    <th scope="col">Kurir dan resi</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((i) => (
                    <tr
                      key={i.fulfillmentId}
                      aria-selected={selected?.fulfillmentId === i.fulfillmentId}
                    >
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm mono"
                          aria-label={`Buka paket ${i.orderNumber} ${i.fulfillmentNumber}`}
                          onClick={() => setSelected(i)}
                        >
                          {i.orderNumber}
                        </button>
                      </td>
                      <td className="mono small">{i.fulfillmentNumber}</td>
                      <td>{i.warehouseName}</td>
                      <td className="small">{formatDateTime(i.handedOverAt, timeZone)}</td>
                      <td>
                        <Tracking shipment={i.shipment} />
                      </td>
                      <td>
                        <ShipmentBadge shipment={i.shipment} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager
              page={pager.page}
              nextCursor={list.data?.nextCursor}
              onNext={pager.next}
              onPrev={pager.prev}
            />
          </AsyncBoundary>
        </div>
      </section>
      {selected !== null && (
        <PackageCard
          key={selected.fulfillmentId}
          item={selected}
          timeZone={timeZone}
          onChanged={list.reload}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Kartu paket (satu fulfillment)
// ---------------------------------------------------------------------------

function PackageCard({
  item,
  timeZone,
  onChanged,
  onClose,
}: {
  readonly item: ShipmentListItem;
  readonly timeZone: string;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  const [shipmentId, setShipmentId] = useState(item.shipment?.id ?? null);
  const shipment = useQueryProcedure<ShipmentDetail>(
    SHIPMENT_PROCEDURES.get,
    { shipmentId },
    shipmentId !== null,
  );
  // Belum ada resi: isi paket dari fulfillment.
  const fulfillment = useQueryProcedure<FulfillmentDetail>(
    FULFILLMENT_PROCEDURES.get,
    { fulfillmentId: item.fulfillmentId },
    shipmentId === null,
  );
  const s = shipment.data;
  const source = shipmentId === null ? fulfillment : shipment;
  const lines =
    s?.lines ??
    fulfillment.data?.lines
      .filter((l) => /[1-9]/.test(l.qtyEffective))
      .map((l) => ({ ...l, qty: l.qtyEffective }));
  const done = (r: ShipmentDetail): void => {
    if (r.id === shipmentId) shipment.reload();
    else setShipmentId(r.id);
    onChanged();
  };
  const active = (s === null ? [] : [s, ...s.others]).find(
    (x) => x.status !== 'FAILED' && x.status !== 'CANCELLED',
  );
  const closed = active?.status === 'DELIVERED' || active?.status === 'RETURN_TO_SENDER';
  return (
    <section className="card" aria-label="Detail paket">
      <div className="card-head">
        <h2 className="card-title">Paket {item.orderNumber}</h2>
        <div className="row">
          <button type="button" className="btn btn-sm" onClick={source.reload}>
            Muat ulang
          </button>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Tutup
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={source.loading && source.data === null}
          error={source.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={source.reload}
        >
          {source.data !== null && (
            <>
              <div className="row">
                <ShipmentBadge shipment={s} />
                <span className="small">
                  <span className="mono">{item.fulfillmentNumber}</span> · {item.warehouseName} ·
                  diserahkan {formatDateTime(item.handedOverAt, timeZone)}
                </span>
              </div>
              {s !== null && <ShipmentSummary s={s} timeZone={timeZone} />}
              <ul className="small">
                {(lines ?? []).map((l) => (
                  <li key={l.skuCode}>
                    {formatQuantity(l.qty)} × {l.productName} — {l.skuName}{' '}
                    <span className="mono muted">{l.skuCode}</span>
                  </li>
                ))}
              </ul>
              {!closed && <RecipientPanel fulfillmentId={item.fulfillmentId} />}
              {s !== null && (
                // `key` = versi: form dan kunci idempotency dibuang saat shipment berubah.
                <ShipmentActions
                  key={`${s.id}:${s.updatedAt}`}
                  s={s}
                  timeZone={timeZone}
                  onDone={done}
                />
              )}
              {active === undefined && (
                <BookForm
                  key={`book:${s?.id ?? ''}:${s?.updatedAt ?? ''}`}
                  fulfillmentId={item.fulfillmentId}
                  resend={s !== null}
                  onDone={done}
                />
              )}
              {s !== null && <ShipmentHistory s={s} timeZone={timeZone} />}
              {s !== null && s.others.length > 0 && (
                <div className="stack-sm">
                  <h3 className="card-title">Resi lain untuk paket ini</h3>
                  <ul className="small">
                    {s.others.map((o) => (
                      <li key={o.id}>
                        {o.courier} <span className="mono">{o.trackingNumber ?? 'tanpa resi'}</span>{' '}
                        <ShipmentBadge shipment={o} />{' '}
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          aria-label={`Buka resi ${o.trackingNumber ?? o.courier}`}
                          onClick={() => setShipmentId(o.id)}
                        >
                          Buka
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}

function ShipmentSummary({
  s,
  timeZone,
}: {
  readonly s: ShipmentDetail;
  readonly timeZone: string;
}): JSX.Element {
  return (
    <>
      <p className="small">
        {s.courier} ·{' '}
        {s.trackingNumber === null ? (
          'tanpa resi'
        ) : (
          <>
            resi <span className="mono">{s.trackingNumber}</span>
          </>
        )}{' '}
        · dicatat {formatDateTime(s.bookedAt, timeZone)}
        {s.deliveredOn !== null && ` · sampai ${formatDay(s.deliveredOn)}`}
      </p>
      {s.status === 'DELIVERED' && s.deliveryBasis === 'ASSUMED' && (
        <Banner tone="info" title="Dianggap terkirim">
          <p>
            Tidak ada kabar dari kurir sampai batas waktu, jadi paket dianggap sampai. Bila ternyata
            belum, koreksi statusnya di bawah.
          </p>
        </Banner>
      )}
      {s.statusReason !== null && (
        <p className="small">
          Alasan: <span>{s.statusReason}</span>
        </p>
      )}
      {s.status === 'RETURN_TO_SENDER' && (
        <Banner tone="warning" title="Stok dan refund belum tercatat">
          <p>
            Fitur retur belum tersedia. Simpan barang ini terpisah dan jangan memasukkannya lewat
            adjustment atau opname, supaya tidak terhitung dua kali saat retur diproses.
          </p>
        </Banner>
      )}
    </>
  );
}

function ShipmentHistory({
  s,
  timeZone,
  title = 'Riwayat',
}: {
  readonly s: ShipmentDetail;
  readonly timeZone: string;
  readonly title?: string;
}): JSX.Element {
  return (
    <div className="stack-sm">
      <h3 className="card-title">{title}</h3>
      <ul className="small">
        {s.history.map((h) => (
          <li key={h.id}>
            {formatDateTime(h.occurredAt, timeZone)} —{' '}
            {shipmentStatusLabel(h.toStatus, h.deliveryBasis)} (
            {h.actorType === 'SYSTEM' ? 'otomatis' : 'staf'}){h.reason !== null && ` · ${h.reason}`}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Alamat (DEC-R1A-49)
// ---------------------------------------------------------------------------

/** Tidak pernah dimuat otomatis: setiap pembukaan menulis audit di server (`11` §8.5). */
export function RecipientPanel({
  fulfillmentId,
}: {
  readonly fulfillmentId: string;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  const [recipient, setRecipient] = useState<ShipmentRecipient | null>(null);
  const open = useMutationProcedure<{ fulfillmentId: string }, ShipmentRecipient>(
    SHIPMENT_PROCEDURES.recipient,
    { idempotent: false },
  );
  if (!hasPermission('shipment.book')) return null;
  if (recipient !== null) {
    const r = recipient;
    return (
      <div className="stack-sm">
        <h3 className="card-title">Alamat kirim</h3>
        <address className="small" style={{ fontStyle: 'normal' }}>
          <strong>{r.recipientName}</strong> · {r.phone}
          <br />
          {r.line1}
          {r.line2 !== null && `, ${r.line2}`}
          <br />
          {r.district}, {r.city}, {r.province} {r.postalCode}
          {r.note !== null && (
            <>
              <br />
              Catatan: {r.note}
            </>
          )}
        </address>
        <div className="row">
          <button type="button" className="btn btn-sm" onClick={() => setRecipient(null)}>
            Sembunyikan alamat
          </button>
        </div>
      </div>
    );
  }
  const unavailable = reasonOf(open.error) === 'RECIPIENT_NOT_AVAILABLE';
  return (
    <div className="stack-sm">
      <div className="row">
        <button
          type="button"
          className="btn btn-sm"
          disabled={open.pending}
          onClick={() => {
            void open.run({ fulfillmentId }).then((r) => {
              if (r !== null) setRecipient(r);
            });
          }}
        >
          {open.pending ? <Spinner /> : null}
          Lihat alamat
        </button>
        <span className="small muted">Setiap pembukaan alamat dicatat.</span>
      </div>
      {unavailable ? (
        <p className="small" role="alert">
          Tidak ada alamat kirim: pesanan ini diambil sendiri, atau paketnya sudah selesai.
        </p>
      ) : (
        <FormError error={open.error} fields={[]} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Catat resi
// ---------------------------------------------------------------------------

interface BookInput {
  readonly fulfillmentId: string;
  readonly courierCode: string;
  readonly courierName?: string;
  readonly trackingNumber?: string;
  readonly confirmDuplicate?: boolean;
}

function BookForm({
  fulfillmentId,
  resend,
  onDone,
}: {
  readonly fulfillmentId: string;
  readonly resend: boolean;
  readonly onDone: (r: ShipmentDetail) => void;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  const [courierCode, setCourierCode] = useState('');
  const [courierName, setCourierName] = useState('');
  const [trackingNumber, setTrackingNumber] = useState('');
  const book = useMutationProcedure<BookInput, ShipmentDetail>(SHIPMENT_PROCEDURES.book, {
    idempotent: true,
  });
  if (!hasPermission('shipment.book')) return null;
  const touch = (): void => {
    book.resetKey();
    book.clearError();
  };
  const tracking = trackingNumber.trim();
  const duplicate = reasonOf(book.error) === 'DUPLICATE_TRACKING';
  const numbers = isApiError(book.error) ? book.error.details?.['orderNumbers'] : undefined;
  const ready =
    courierCode !== '' &&
    (tracking !== '' || courierCode === 'SELF') &&
    (courierCode !== 'OTHER' || courierName.trim() !== '');
  const submit = (confirmDuplicate: boolean): void => {
    if (confirmDuplicate) book.resetKey();
    void book
      .run({
        fulfillmentId,
        courierCode,
        ...(courierCode === 'OTHER' ? { courierName: courierName.trim() } : {}),
        ...(tracking === '' ? {} : { trackingNumber: tracking }),
        ...(confirmDuplicate ? { confirmDuplicate } : {}),
      })
      .then((r) => {
        if (r !== null) onDone(r);
      });
  };
  return (
    <form
      className="stack-sm"
      noValidate
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (ready) submit(false);
      }}
    >
      <h3 className="card-title">{resend ? 'Kirim ulang dengan resi baru' : 'Catat resi'}</h3>
      <div className="grid-2">
        <Field id="shp-courierCode" label="Kurir" error={book.error}>
          <select
            id="shp-courierCode"
            className="input"
            value={courierCode}
            onChange={(e) => {
              setCourierCode(e.target.value);
              touch();
            }}
          >
            <option value="">Pilih kurir</option>
            {COURIER_OPTIONS.map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        {courierCode === 'OTHER' && (
          <Field
            id="shp-courierName"
            label="Nama kurir"
            hint="Ditampilkan ke customer."
            error={book.error}
          >
            <input
              id="shp-courierName"
              className="input"
              maxLength={60}
              value={courierName}
              onChange={(e) => {
                setCourierName(e.target.value);
                touch();
              }}
            />
          </Field>
        )}
        <Field
          id="shp-trackingNumber"
          label={courierCode === 'SELF' ? 'Nomor resi (opsional)' : 'Nomor resi'}
          error={book.error}
        >
          <input
            id="shp-trackingNumber"
            className="input mono"
            autoComplete="off"
            maxLength={64}
            value={trackingNumber}
            onChange={(e) => {
              setTrackingNumber(e.target.value);
              touch();
            }}
          />
        </Field>
      </div>
      <p className="small muted">Customer menerima email berisi kurir dan nomor resi.</p>
      {duplicate ? (
        <ConfirmBar
          title="Resi ini sudah dipakai paket lain"
          impact={[
            Array.isArray(numbers) && numbers.length > 0
              ? `Dipakai di pesanan ${numbers.join(', ')}.`
              : 'Dipakai di paket gudang lain.',
            'Lanjutkan hanya bila barangnya memang dikirim dalam satu paket.',
          ]}
          confirmLabel="Tetap simpan"
          pendingLabel="Menyimpan…"
          pending={book.pending}
          error={null}
          onConfirm={() => submit(true)}
          onCancel={touch}
        />
      ) : (
        <>
          <FormError error={book.error} fields={['courierCode', 'courierName', 'trackingNumber']} />
          <div className="row">
            <SubmitButton
              pending={book.pending}
              disabled={!ready}
              label="Simpan resi"
              pendingLabel="Menyimpan…"
            />
          </div>
        </>
      )}
    </form>
  );
}

// ---------------------------------------------------------------------------
// Ubah status
// ---------------------------------------------------------------------------

type Panel = 'delivered' | 'failed' | 'returned' | 'cancel';

function ShipmentActions({
  s,
  timeZone,
  onDone,
}: {
  readonly s: ShipmentDetail;
  readonly timeZone: string;
  readonly onDone: (r: ShipmentDetail) => void;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  const [panel, setPanel] = useState<Panel | null>(null);
  const canMark = hasPermission('shipment.markDelivered');
  const canBook = hasPermission('shipment.book');
  const moving = s.status === 'BOOKED' || s.status === 'IN_TRANSIT';
  const assumed = s.status === 'DELIVERED' && s.deliveryBasis === 'ASSUMED';
  // Paket gagal hanya dapat kembali bila ia resi terakhir yang tidak dibatalkan (DEC-R1A-50).
  const lastFailed =
    s.status === 'FAILED' &&
    !s.others.some((o) => o.status !== 'CANCELLED' && (o.bookedAt ?? '') > (s.bookedAt ?? ''));
  const actions: [Panel, string][] = [
    ...(canMark && moving ? ([['delivered', 'Tandai terkirim']] as [Panel, string][]) : []),
    ...(canMark && (moving || assumed) ? ([['failed', 'Gagal kirim']] as [Panel, string][]) : []),
    ...(canMark && (moving || assumed || lastFailed)
      ? ([['returned', 'Kembali ke pengirim']] as [Panel, string][])
      : []),
    ...(canBook && s.status === 'BOOKED'
      ? ([['cancel', 'Batalkan resi']] as [Panel, string][])
      : []),
  ];
  if (actions.length === 0) return null;
  const close = (): void => setPanel(null);
  if (panel === 'delivered') {
    return <DeliveredPanel s={s} timeZone={timeZone} onDone={onDone} onCancel={close} />;
  }
  if (panel !== null) return <ReasonPanel s={s} kind={panel} onDone={onDone} onCancel={close} />;
  return (
    <div className="row">
      {actions.map(([key, label]) => (
        <button
          key={key}
          type="button"
          className={key === 'delivered' ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
          onClick={() => setPanel(key)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

const base = (s: ShipmentDetail): { shipmentId: string; expectedUpdatedAt: string } => ({
  shipmentId: s.id,
  expectedUpdatedAt: s.updatedAt,
});

function DeliveredPanel({
  s,
  timeZone,
  onDone,
  onCancel,
}: {
  readonly s: ShipmentDetail;
  readonly timeZone: string;
  readonly onDone: (r: ShipmentDetail) => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const today = isoToZonedLocal(new Date().toISOString(), timeZone).slice(0, 10);
  const [deliveredOn, setDeliveredOn] = useState(today);
  const mutation = useMutationProcedure<
    ReturnType<typeof base> & { deliveredOn: string },
    ShipmentDetail
  >(SHIPMENT_PROCEDURES.markDelivered, { idempotent: true });
  return (
    <div className="stack-sm">
      <Field id="shp-deliveredOn" label="Tanggal sampai" error={mutation.error}>
        <input
          id="shp-deliveredOn"
          type="date"
          className="input"
          {...(s.handedOverAt === null
            ? {}
            : { min: isoToZonedLocal(s.handedOverAt, timeZone).slice(0, 10) })}
          max={today}
          value={deliveredOn}
          onChange={(e) => {
            mutation.resetKey();
            setDeliveredOn(e.target.value);
          }}
        />
      </Field>
      <ConfirmBar
        title="Tandai terkirim?"
        impact={[
          'Customer menerima email bahwa paket sudah sampai.',
          'Tidak dapat diubah lagi. Barang yang kembali setelah ini ditangani sebagai retur.',
        ]}
        confirmLabel="Tandai terkirim"
        pendingLabel="Menyimpan…"
        pending={mutation.pending}
        confirmDisabled={deliveredOn === ''}
        error={mutation.error}
        fields={['deliveredOn']}
        onConfirm={() => {
          void mutation.run({ ...base(s), deliveredOn }).then((r) => {
            if (r !== null) onDone(r);
          });
        }}
        onCancel={onCancel}
      />
    </div>
  );
}

const REASON_PANEL: Readonly<
  Record<
    Exclude<Panel, 'delivered'>,
    {
      readonly path: string;
      readonly hint: string;
      readonly title: string;
      readonly impact: readonly string[];
      readonly confirm: string;
    }
  >
> = {
  failed: {
    path: SHIPMENT_PROCEDURES.markFailed,
    hint: '3–500 karakter, mis. penerima tidak di tempat. Jangan menulis data pribadi customer.',
    title: 'Tandai gagal kirim?',
    impact: [
      'Pesanan tidak selesai sampai ada resi baru yang terkirim.',
      'Stok, invoice, dan jurnal tidak berubah.',
    ],
    confirm: 'Tandai gagal',
  },
  returned: {
    path: SHIPMENT_PROCEDURES.markReturned,
    hint: '3–500 karakter, mis. ditolak penerima. Jangan menulis data pribadi customer.',
    title: 'Paket kembali ke pengirim?',
    impact: [
      'Tidak dapat diubah lagi, dan paket ini tidak dapat dikirim ulang.',
      'Hanya statusnya yang dicatat. Stok dan refund menunggu fitur retur.',
    ],
    confirm: 'Tandai kembali',
  },
  cancel: {
    path: SHIPMENT_PROCEDURES.cancel,
    hint: '3–500 karakter, mis. salah ketik resi. Jangan menulis data pribadi customer.',
    title: 'Batalkan resi ini?',
    impact: ['Paket kembali ke antrean "Perlu resi".', 'Customer tidak diberi tahu.'],
    confirm: 'Batalkan resi',
  },
};

function ReasonPanel({
  s,
  kind,
  onDone,
  onCancel,
}: {
  readonly s: ShipmentDetail;
  readonly kind: Exclude<Panel, 'delivered'>;
  readonly onDone: (r: ShipmentDetail) => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const p = REASON_PANEL[kind];
  const [reason, setReason] = useState('');
  const mutation = useMutationProcedure<
    ReturnType<typeof base> & { reason: string },
    ShipmentDetail
  >(p.path, { idempotent: true });
  const length = reason.trim().length;
  return (
    <div className="stack-sm">
      <Field id="shp-reason" label="Alasan" hint={p.hint} error={mutation.error}>
        <textarea
          id="shp-reason"
          className="input"
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(e) => {
            mutation.resetKey();
            setReason(e.target.value);
          }}
        />
      </Field>
      <ConfirmBar
        title={p.title}
        impact={p.impact}
        confirmLabel={p.confirm}
        pendingLabel="Menyimpan…"
        pending={mutation.pending}
        confirmDisabled={length < 3 || length > 500}
        error={mutation.error}
        fields={['reason']}
        tone={kind === 'returned' ? 'danger' : 'primary'}
        onConfirm={() => {
          void mutation.run({ ...base(s), reason: reason.trim() }).then((r) => {
            if (r !== null) onDone(r);
          });
        }}
        onCancel={onCancel}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail pesanan
// ---------------------------------------------------------------------------

/** Paket satu pesanan; tidak tampil untuk pesanan ambil sendiri atau sebelum barang diserahkan. */
export function OrderShipments({
  orderId,
  version,
  timeZone,
}: {
  readonly orderId: string;
  readonly version: string;
  readonly timeZone: string;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  if (!hasPermission('fulfillment.read')) return null;
  return <OrderShipmentList key={version} orderId={orderId} timeZone={timeZone} />;
}

function OrderShipmentList({
  orderId,
  timeZone,
}: {
  readonly orderId: string;
  readonly timeZone: string;
}): JSX.Element | null {
  const [open, setOpen] = useState<string | null>(null);
  const list = useQueryProcedure<ShipmentListResult>(SHIPMENT_PROCEDURES.list, {
    orderId,
    limit: 100,
  });
  const items = list.data?.items ?? [];
  if (list.error === null && items.length === 0) return null;
  return (
    <div className="stack-sm">
      <h3 className="card-title">Paket dan resi</h3>
      <FormError error={list.error} fields={[]} />
      {items.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Fulfillment</th>
                <th scope="col">Kurir dan resi</th>
                <th scope="col">Status</th>
                <th scope="col">Riwayat</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.fulfillmentId}>
                  <td className="mono small">{i.fulfillmentNumber}</td>
                  <td>
                    <Tracking shipment={i.shipment} />
                  </td>
                  <td>
                    <ShipmentBadge shipment={i.shipment} />
                  </td>
                  <td>
                    {i.shipment !== null && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        aria-expanded={open === i.shipment.id}
                        aria-label={`Riwayat pengiriman ${i.fulfillmentNumber}`}
                        onClick={() =>
                          setOpen((x) => (x === i.shipment?.id ? null : (i.shipment?.id ?? null)))
                        }
                      >
                        {open === i.shipment.id ? 'Tutup' : 'Lihat'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open !== null && <OrderShipmentHistory shipmentId={open} timeZone={timeZone} />}
    </div>
  );
}

function OrderShipmentHistory({
  shipmentId,
  timeZone,
}: {
  readonly shipmentId: string;
  readonly timeZone: string;
}): JSX.Element {
  const s = useQueryProcedure<ShipmentDetail>(SHIPMENT_PROCEDURES.get, { shipmentId });
  if (s.data !== null) {
    return (
      <ShipmentHistory
        s={s.data}
        timeZone={timeZone}
        title={`Riwayat paket ${s.data.fulfillmentNumber}`}
      />
    );
  }
  return s.error === null ? (
    <p className="small muted">Memuat…</p>
  ) : (
    <FormError error={s.error} fields={[]} />
  );
}
