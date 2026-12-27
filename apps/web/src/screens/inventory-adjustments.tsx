/**
 * SCR-019 tab "Adjustment" (S3b) — kontrak R1a `05` §2.3, §5; `04` §4.5.
 *
 *  - Daftar, buat/ubah draf, batal, ajukan, setujui/tolak, detail posting + jurnal.
 *  - Akses dihitung server per gudang (P-05): tombol aksi tampil menurut status dan
 *    peran di dokumen (pembuat/pengaju); izin dan maker-checker ditegakkan server,
 *    pesan server ditampilkan apa adanya.
 *  - Isian `fallbackUnitCost` tampil bila `context.me` memegang `inventory.cost.set`
 *    (grant TENANT/COMPANY). Kolom nilai hanya tampil bila server mengirimnya
 *    (`inventory.cost.read`).
 *  - `lines` pada `update` adalah pengganti penuh (kontrak 05 §2.3).
 */
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ADJUSTMENT_REASON_LABEL,
  ADJUSTMENT_STATUS_LABEL,
  INVENTORY_PROCEDURES,
} from '../lib/contracts-inventory.js';
import type {
  Adjustment,
  AdjustmentReason,
  AdjustmentStatus,
  AdjustmentSummary,
  Location,
  Page,
  Warehouse,
} from '../lib/contracts-inventory.js';
import type { Sku } from '../lib/contracts-r1a.js';
import { formatDateTime, formatDocumentDate, formatQuantity, formatRupiah } from '../lib/format.js';
import { parseQuantityInput } from '../lib/format.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { OpeningBalanceWarning } from '../components/opening-notice.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { SkuPicker } from '../components/sku-picker.js';
import { JournalList, ReasonConfirm, WarehouseSelect } from './inventory-doc-parts.js';

const COST_SET = 'inventory.cost.set';
const REASONS = Object.keys(ADJUSTMENT_REASON_LABEL) as AdjustmentReason[];
const STATUSES = Object.keys(ADJUSTMENT_STATUS_LABEL) as AdjustmentStatus[];

const STATUS_TONE: Record<AdjustmentStatus, 'success' | 'warning' | 'danger' | 'neutral'> = {
  DRAFT: 'neutral',
  PENDING_APPROVAL: 'warning',
  POSTED: 'success',
  REJECTED: 'danger',
  CANCELLED: 'neutral',
};

interface Props {
  readonly warehouses: readonly Warehouse[];
  readonly whLabel: (id: string) => string;
  readonly tz: string;
}

type View = { kind: 'list' } | { kind: 'new' } | { kind: 'detail'; id: string };

export function AdjustmentsCard(props: Props): JSX.Element {
  const [view, setView] = useState<View>({ kind: 'list' });
  if (view.kind === 'new') {
    return (
      <AdjustmentForm
        warehouses={props.warehouses}
        initial={null}
        onDone={(a) => setView(a === null ? { kind: 'list' } : { kind: 'detail', id: a.id })}
      />
    );
  }
  if (view.kind === 'detail') {
    return <AdjustmentDetail {...props} id={view.id} onBack={() => setView({ kind: 'list' })} />;
  }
  return (
    <AdjustmentList
      {...props}
      onNew={() => setView({ kind: 'new' })}
      onOpen={(id) => setView({ kind: 'detail', id })}
    />
  );
}

function AdjustmentList({
  warehouses,
  whLabel,
  tz,
  onNew,
  onOpen,
}: Props & { readonly onNew: () => void; readonly onOpen: (id: string) => void }): JSX.Element {
  const [warehouseId, setWarehouseId] = useState('');
  const [status, setStatus] = useState('');
  const pager = useCursorPager(`${warehouseId}|${status}`);
  const list = useQueryProcedure<Page<AdjustmentSummary>>(INVENTORY_PROCEDURES.adjustmentList, {
    warehouseId: warehouseId === '' ? undefined : warehouseId,
    status: status === '' ? undefined : status,
    cursor: pager.cursor,
    limit: 50,
  });
  const items = list.data?.items ?? [];
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Adjustment stok</h2>
        <div className="filter-bar">
          <WarehouseSelect
            id="adj-filter-warehouse"
            warehouses={warehouses}
            value={warehouseId}
            onChange={setWarehouseId}
            allowAll
          />
          <label className="sr-only" htmlFor="adj-filter-status">
            Status
          </label>
          <select
            id="adj-filter-status"
            className="select"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">Semua status</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {ADJUSTMENT_STATUS_LABEL[s]}
              </option>
            ))}
          </select>
          <button type="button" className="btn btn-sm" onClick={list.reload}>
            Muat ulang
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={onNew}>
            Buat adjustment
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={list.loading && list.data === null}
          error={list.error}
          isEmpty={items.length === 0}
          emptyTitle="Belum ada adjustment"
          emptyText="Adjustment mengoreksi stok dengan alasan (rusak, kedaluwarsa, ditemukan) dan persetujuan."
          onRetry={list.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Nomor</th>
                  <th scope="col">Tanggal</th>
                  <th scope="col">Gudang</th>
                  <th scope="col">Alasan</th>
                  <th scope="col">Baris</th>
                  <th scope="col">Status</th>
                  <th scope="col">Diubah</th>
                </tr>
              </thead>
              <tbody>
                {items.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm mono"
                        onClick={() => onOpen(a.id)}
                      >
                        {a.adjustmentNumber}
                      </button>
                    </td>
                    <td>{formatDocumentDate(a.documentDate)}</td>
                    <td className="mono">{whLabel(a.warehouseId)}</td>
                    <td>{ADJUSTMENT_REASON_LABEL[a.reason]}</td>
                    <td className="num">{a.lineCount}</td>
                    <td>
                      <Badge tone={STATUS_TONE[a.status]}>
                        {ADJUSTMENT_STATUS_LABEL[a.status]}
                      </Badge>
                    </td>
                    <td className="small">{formatDateTime(a.updatedAt, tz)}</td>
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
  );
}

interface DraftLine {
  readonly key: string;
  readonly sku: { readonly id: string; readonly label: string } | null;
  readonly locationId: string;
  readonly quantityDelta: string;
  readonly fallbackUnitCost: string;
  readonly note: string;
}

let lineSeq = 0;
const blankLine = (): DraftLine => ({
  key: `l${(lineSeq += 1)}`,
  sku: null,
  locationId: '',
  quantityDelta: '',
  fallbackUnitCost: '',
  note: '',
});

function AdjustmentForm({
  warehouses,
  initial,
  onDone,
}: {
  readonly warehouses: readonly Warehouse[];
  /** null = buat baru; selain itu ubah draf (pengganti penuh baris). */
  readonly initial: Adjustment | null;
  readonly onDone: (saved: Adjustment | null) => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const canCost = hasPermission(COST_SET);
  const [warehouseId, setWarehouseId] = useState(initial?.warehouseId ?? '');
  const [reason, setReason] = useState<AdjustmentReason>(initial?.reason ?? 'DAMAGE');
  const [documentDate, setDocumentDate] = useState(initial?.documentDate ?? '');
  const [note, setNote] = useState(initial?.note ?? '');
  const [lines, setLines] = useState<DraftLine[]>(() =>
    initial === null
      ? [blankLine()]
      : initial.lines.map((l) => ({
          key: `l${(lineSeq += 1)}`,
          sku: { id: l.skuId, label: `${l.skuCode ?? l.skuId.slice(0, 8)} — ${l.skuName ?? ''}` },
          locationId: l.locationId,
          quantityDelta: formatQuantity(l.quantityDelta),
          fallbackUnitCost:
            (l.fallbackUnitCost ?? null) === null ? '' : formatQuantity(l.fallbackUnitCost),
          note: l.note ?? '',
        })),
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const locations = useQueryProcedure<Location[]>(
    INVENTORY_PROCEDURES.locationList,
    { warehouseId, includeInactive: false },
    warehouseId !== '',
  );
  const create = useMutationProcedure<Record<string, unknown>, Adjustment>(
    INVENTORY_PROCEDURES.adjustmentCreate,
    { idempotent: true },
  );
  const update = useMutationProcedure<Record<string, unknown>, Adjustment>(
    INVENTORY_PROCEDURES.adjustmentUpdate,
    { idempotent: true },
  );
  const mutation = initial === null ? create : update;
  // Biaya lama hilang saat menyimpan bila pengguna tidak dapat mengirimnya kembali:
  // tanpa `cost.set`, atau biaya tidak terbaca (tanpa `cost.read`, field tidak dikirim).
  const hiddenCost =
    initial !== null &&
    ((!canCost && initial.lines.some((l) => (l.fallbackUnitCost ?? null) !== null)) ||
      (canCost && initial.lines.some((l) => l.fallbackUnitCost === undefined)));

  const patch = (key: string, next: Partial<DraftLine>): void =>
    setLines((all) => all.map((l) => (l.key === key ? { ...l, ...next } : l)));

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setLocalError(null);
    const payloadLines: Record<string, unknown>[] = [];
    for (const [i, l] of lines.entries()) {
      if (l.sku === null) return setLocalError(`Baris ${i + 1}: pilih SKU.`);
      const qty = parseQuantityInput(l.quantityDelta, { signed: true });
      if (qty === null || Number(qty) === 0) {
        return setLocalError(
          `Baris ${i + 1}: delta wajib angka bukan nol (negatif = keluar). Titik = ribuan, koma = desimal.`,
        );
      }
      const line: Record<string, unknown> = {
        skuId: l.sku.id,
        quantityDelta: qty,
        locationId: l.locationId === '' ? null : l.locationId,
        note: l.note.trim() === '' ? null : l.note.trim(),
      };
      if (canCost && l.fallbackUnitCost.trim() !== '') {
        const cost = parseQuantityInput(l.fallbackUnitCost, { maxFraction: 8 });
        if (cost === null)
          return setLocalError(
            `Baris ${i + 1}: biaya satuan tidak valid. Titik = ribuan, koma = desimal.`,
          );
        line.fallbackUnitCost = cost;
      }
      payloadLines.push(line);
    }
    const common = {
      reason,
      note: note.trim() === '' ? null : note.trim(),
      documentDate: documentDate === '' ? null : documentDate,
      lines: payloadLines,
    };
    const saved =
      initial === null
        ? await create.run({ warehouseId, ...common })
        : await update.run({
            adjustmentId: initial.id,
            expectedUpdatedAt: initial.updatedAt,
            ...common,
          });
    if (saved !== null) onDone(saved);
  };

  const locs = locations.data ?? [];
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">
          {initial === null ? 'Adjustment baru' : `Ubah draf ${initial.adjustmentNumber}`}
        </h2>
      </div>
      <form className="card-body stack" onSubmit={(e) => void submit(e)}>
        {initial === null ? (
          <WarehouseSelect
            id="adj-warehouseId"
            warehouses={warehouses}
            value={warehouseId}
            onChange={(v) => {
              setWarehouseId(v);
              setLines((all) => all.map((l) => ({ ...l, locationId: '' })));
            }}
            error={mutation.error}
          />
        ) : (
          <p className="small">
            Gudang tidak dapat diubah pada draf. Batalkan dan buat baru bila salah gudang.
          </p>
        )}
        <div className="row">
          <Field id="adj-reason" label="Alasan" error={mutation.error}>
            <select
              id="adj-reason"
              className="select"
              value={reason}
              onChange={(e) => setReason(e.target.value as AdjustmentReason)}
            >
              {REASONS.map((r) => (
                <option key={r} value={r}>
                  {ADJUSTMENT_REASON_LABEL[r]}
                </option>
              ))}
            </select>
          </Field>
          <Field
            id="adj-documentDate"
            label="Tanggal dokumen"
            hint="Kosong = hari ini (zona waktu company). Tidak boleh di masa depan."
            error={mutation.error}
          >
            <input
              id="adj-documentDate"
              type="date"
              className="input"
              value={documentDate}
              onChange={(e) => setDocumentDate(e.target.value)}
            />
          </Field>
        </div>
        <Field id="adj-note" label="Catatan" error={mutation.error}>
          <input
            id="adj-note"
            className="input"
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>

        <h3 className="card-title">Baris</h3>
        {hiddenCost && (
          <Banner tone="warning" title="Biaya satuan akan terhapus">
            <p>
              Biaya satuan cadangan di draf ini tidak dapat Anda lihat atau kirim ulang. Menyimpan
              perubahan mengganti semua baris tanpa biaya itu; pengajuan akan meminta biaya lagi.
            </p>
          </Banner>
        )}
        {lines.map((l, i) => (
          <fieldset key={l.key} className="stack-sm doc-line">
            <legend className="small">Baris {i + 1}</legend>
            {l.sku === null ? (
              <SkuPicker
                idPrefix={`adj-line-${l.key}`}
                value={null}
                onChange={(sku: Sku | null) =>
                  sku !== null &&
                  patch(l.key, { sku: { id: sku.id, label: `${sku.skuCode} — ${sku.name}` } })
                }
              />
            ) : (
              <p className="row">
                <span className="mono">{l.sku.label}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => patch(l.key, { sku: null })}
                >
                  Ganti SKU
                </button>
              </p>
            )}
            <div className="row">
              <Field
                id={`adj-line-${l.key}-location`}
                label="Lokasi"
                name={`lines.${i}.locationId`}
                error={mutation.error}
              >
                <select
                  id={`adj-line-${l.key}-location`}
                  className="select"
                  value={l.locationId}
                  onChange={(e) => patch(l.key, { locationId: e.target.value })}
                >
                  <option value="">Lokasi default gudang</option>
                  {locs.map((loc) => (
                    <option key={loc.id} value={loc.id}>
                      {loc.code} — {loc.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                id={`adj-line-${l.key}-qty`}
                label="Delta qty"
                hint="Positif = masuk, negatif = keluar. Mis. 1.000 atau -1,5"
                name={`lines.${i}.quantityDelta`}
                error={mutation.error}
              >
                <input
                  id={`adj-line-${l.key}-qty`}
                  className="input"
                  inputMode="decimal"
                  value={l.quantityDelta}
                  onChange={(e) => patch(l.key, { quantityDelta: e.target.value })}
                />
              </Field>
              {canCost && (
                <Field
                  id={`adj-line-${l.key}-cost`}
                  label="Biaya satuan (cadangan)"
                  hint="Hanya untuk delta positif ke SKU yang belum punya riwayat biaya"
                  name={`lines.${i}.fallbackUnitCost`}
                  error={mutation.error}
                >
                  <input
                    id={`adj-line-${l.key}-cost`}
                    className="input"
                    inputMode="decimal"
                    value={l.fallbackUnitCost}
                    onChange={(e) => patch(l.key, { fallbackUnitCost: e.target.value })}
                  />
                </Field>
              )}
            </div>
            <div className="row">
              <input
                aria-label={`Catatan baris ${i + 1}`}
                className="input"
                placeholder="Catatan baris (opsional)"
                maxLength={500}
                value={l.note}
                onChange={(e) => patch(l.key, { note: e.target.value })}
              />
              {lines.length > 1 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setLines((all) => all.filter((x) => x.key !== l.key))}
                >
                  Hapus baris
                </button>
              )}
            </div>
          </fieldset>
        ))}
        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            disabled={lines.length >= 200}
            onClick={() => setLines((all) => [...all, blankLine()])}
          >
            Tambah baris
          </button>
        </div>
        {localError !== null && <p className="field-error">{localError}</p>}
        <FormError
          error={mutation.error}
          fields={[
            'warehouseId',
            'reason',
            'documentDate',
            'note',
            ...lines.flatMap((_, i) => [
              `lines.${i}.locationId`,
              `lines.${i}.quantityDelta`,
              `lines.${i}.fallbackUnitCost`,
            ]),
          ]}
        />
        <div className="row">
          <SubmitButton
            pending={mutation.pending}
            disabled={initial === null && warehouseId === ''}
            label={initial === null ? 'Simpan draf' : 'Simpan perubahan'}
            pendingLabel="Menyimpan…"
          />
          <button type="button" className="btn" onClick={() => onDone(initial)}>
            Batal
          </button>
        </div>
      </form>
    </section>
  );
}

type Pending = 'submit' | 'approve' | 'reject' | 'cancel' | null;

function AdjustmentDetail({
  id,
  whLabel,
  tz,
  warehouses,
  onBack,
}: Props & { readonly id: string; readonly onBack: () => void }): JSX.Element {
  const { me } = useSession();
  const myId = me?.user.id ?? null;
  const doc = useQueryProcedure<Adjustment>(INVENTORY_PROCEDURES.adjustmentGet, {
    adjustmentId: id,
  });
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const submitM = useMutationProcedure<Record<string, unknown>, Adjustment>(
    INVENTORY_PROCEDURES.adjustmentSubmit,
    { idempotent: true },
  );
  const approveM = useMutationProcedure<Record<string, unknown>, Adjustment>(
    INVENTORY_PROCEDURES.adjustmentApprove,
    { idempotent: true },
  );
  const rejectM = useMutationProcedure<Record<string, unknown>, Adjustment>(
    INVENTORY_PROCEDURES.adjustmentReject,
    { idempotent: true },
  );
  const cancelM = useMutationProcedure<Record<string, unknown>, Adjustment>(
    INVENTORY_PROCEDURES.adjustmentCancel,
    { idempotent: true },
  );
  useEffect(() => {
    for (const m of [submitM, approveM, rejectM, cancelM]) {
      m.clearError();
      m.resetKey();
    }
    // Hanya saat aksi berganti: kunci idempotency dan error aksi sebelumnya dibuang.
  }, [pending]);

  const a = doc.data;
  if (editing && a !== null) {
    return (
      <AdjustmentForm
        warehouses={warehouses}
        initial={a}
        onDone={() => {
          setEditing(false);
          doc.reload();
        }}
      />
    );
  }

  const act = async (m: typeof submitM, extra: Record<string, unknown> = {}): Promise<void> => {
    if (a === null) return;
    const done = await m.run({ adjustmentId: a.id, expectedUpdatedAt: a.updatedAt, ...extra });
    if (done !== null) {
      setPending(null);
      doc.reload();
    }
  };

  const isCreator = a !== null && a.createdBy === myId;
  const isSubmitter = a !== null && a.submittedBy === myId;
  const hasValues = a !== null && a.lines.some((l) => l.valueDelta !== undefined);

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">
          Adjustment {a === null ? '' : <span className="mono">{a.adjustmentNumber}</span>}
        </h2>
        <div className="filter-bar">
          <button type="button" className="btn btn-sm" onClick={doc.reload}>
            Muat ulang
          </button>
          <button type="button" className="btn btn-sm" onClick={onBack}>
            Kembali ke daftar
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={doc.loading && doc.data === null}
          error={doc.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={doc.reload}
        >
          {a !== null && (
            <>
              <dl className="doc-meta">
                <dt>Status</dt>
                <dd>
                  <Badge tone={STATUS_TONE[a.status]}>{ADJUSTMENT_STATUS_LABEL[a.status]}</Badge>{' '}
                  {a.selfApproved && (
                    <Badge tone="warning">Diputus sendiri (satu-satunya approver)</Badge>
                  )}
                </dd>
                <dt>Gudang</dt>
                <dd className="mono">{whLabel(a.warehouseId)}</dd>
                <dt>Alasan</dt>
                <dd>{ADJUSTMENT_REASON_LABEL[a.reason]}</dd>
                <dt>Tanggal dokumen</dt>
                <dd>{formatDocumentDate(a.documentDate)}</dd>
                {a.note !== null && (
                  <>
                    <dt>Catatan</dt>
                    <dd>{a.note}</dd>
                  </>
                )}
                {a.submittedAt !== null && (
                  <>
                    <dt>Diajukan</dt>
                    <dd>
                      {formatDateTime(a.submittedAt, tz)}
                      {isSubmitter && ' (oleh Anda)'}
                    </dd>
                  </>
                )}
                {a.decidedAt !== null && (
                  <>
                    <dt>Diputuskan</dt>
                    <dd>
                      {formatDateTime(a.decidedAt, tz)}
                      {a.decisionReason !== null && ` — ${a.decisionReason}`}
                    </dd>
                  </>
                )}
              </dl>

              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">SKU</th>
                      <th scope="col">Lokasi</th>
                      <th scope="col" className="num">
                        Delta qty
                      </th>
                      {hasValues && (
                        <>
                          <th scope="col" className="num">
                            Biaya cadangan
                          </th>
                          <th scope="col" className="num">
                            Nilai diposting
                          </th>
                        </>
                      )}
                      <th scope="col">Catatan</th>
                    </tr>
                  </thead>
                  <tbody>
                    {a.lines.map((l) => (
                      <tr key={l.id}>
                        <td>
                          <span className="mono">{l.skuCode ?? l.skuId.slice(0, 8)}</span>{' '}
                          {l.skuName}
                        </td>
                        <td className="mono">{l.locationCode ?? '—'}</td>
                        <td className="num">{formatQuantity(l.quantityDelta)}</td>
                        {hasValues && (
                          <>
                            <td className="num">
                              {(l.fallbackUnitCost ?? null) === null
                                ? '—'
                                : formatRupiah(l.fallbackUnitCost)}
                            </td>
                            <td className="num">
                              {(l.valueDelta ?? null) === null ? '—' : formatRupiah(l.valueDelta)}
                            </td>
                          </>
                        )}
                        <td>{l.note ?? ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <JournalList journals={a.journals} />

              {pending === null && (
                <div className="row">
                  {a.status === 'DRAFT' && isCreator && (
                    <>
                      <button type="button" className="btn" onClick={() => setEditing(true)}>
                        Ubah draf
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => setPending('submit')}
                      >
                        Ajukan
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => setPending('cancel')}
                      >
                        Batalkan draf
                      </button>
                    </>
                  )}
                  {a.status === 'PENDING_APPROVAL' && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => setPending('approve')}
                      >
                        Setujui dan posting
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => setPending('reject')}
                      >
                        Tolak
                      </button>
                    </>
                  )}
                </div>
              )}
              {a.status === 'PENDING_APPROVAL' && isSubmitter && pending === null && (
                <p className="small muted">
                  Anda pengaju dokumen ini. Persetujuan oleh Anda hanya diterima bila tidak ada
                  approver lain untuk gudang ini (ditandai "diputus sendiri").
                </p>
              )}

              {pending === 'submit' && (
                <div className="stack-sm">
                  <OpeningBalanceWarning />
                  <ConfirmBar
                    title="Ajukan adjustment?"
                    impact={[
                      'Draf terkunci; perubahan berikutnya hanya lewat tolak lalu buat baru.',
                      'Bila persetujuan tidak diwajibkan untuk company, stok dan jurnal langsung diposting.',
                    ]}
                    confirmLabel="Ajukan"
                    pendingLabel="Mengajukan…"
                    pending={submitM.pending}
                    error={submitM.error}
                    onConfirm={() => void act(submitM)}
                    onCancel={() => setPending(null)}
                  />
                </div>
              )}
              {pending === 'approve' && (
                <div className="stack-sm">
                  <OpeningBalanceWarning />
                  <ConfirmBar
                    title="Setujui dan posting?"
                    impact={[
                      `Stok berubah di gudang ${whLabel(a.warehouseId)} untuk ${a.lines.length} baris.`,
                      'Jurnal sistem P-12/P-13 dibuat di periode berjalan. Koreksi hanya lewat adjustment baru.',
                    ]}
                    confirmLabel="Setujui"
                    pendingLabel="Memposting…"
                    pending={approveM.pending}
                    error={approveM.error}
                    onConfirm={() => void act(approveM)}
                    onCancel={() => setPending(null)}
                  />
                </div>
              )}
              {pending === 'reject' && (
                <ReasonConfirm
                  idPrefix="adj-reject"
                  title="Tolak adjustment?"
                  impact={['Dokumen menjadi Ditolak dan tidak dapat diubah. Stok tidak berubah.']}
                  confirmLabel="Tolak"
                  pendingLabel="Menolak…"
                  pending={rejectM.pending}
                  error={rejectM.error}
                  onConfirm={(reason) => void act(rejectM, { reason })}
                  onCancel={() => setPending(null)}
                />
              )}
              {pending === 'cancel' && (
                <ReasonConfirm
                  idPrefix="adj-cancel"
                  title="Batalkan draf?"
                  impact={['Draf menjadi Dibatalkan. Nomor dokumen tidak dipakai ulang.']}
                  confirmLabel="Batalkan draf"
                  pendingLabel="Membatalkan…"
                  pending={cancelM.pending}
                  error={cancelM.error}
                  onConfirm={(reason) => void act(cancelM, { reason })}
                  onCancel={() => setPending(null)}
                />
              )}
            </>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}
