/**
 * SCR-020 tab "Stock opname" (S3b) — kontrak R1a `05` §2.3, §5; `04` §4.6.
 *
 *  - Buat (semua SKU atau scope SKU), mulai hitung, isi hasil per baris, ajukan,
 *    setujui, posting, batal; ringkasan selisih setelah POSTED.
 *  - Selisih = hitungan − on-hand saat barang pertama kali dihitung
 *    (`system_qty_at_count`, DEC-R1A-09). Koreksi hitungan milik orang lain wajib
 *    ditandai "hitung ulang" (acuan diambil lagi dari on-hand saat itu).
 *  - Approver bukan pengaju dan bukan penghitung (DEC-R1A-10), ditegakkan server.
 *  - Barang temuan di luar daftar boleh ditambah (opname parsial: hanya SKU dalam scope).
 *  - Nilai hanya tampil bila server mengirimnya (`inventory.cost.read`).
 */
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { INVENTORY_PROCEDURES, STOCK_COUNT_STATUS_LABEL } from '../lib/contracts-inventory.js';
import type {
  Location,
  Page,
  StockCount,
  StockCountLine,
  StockCountStatus,
  StockCountSummary,
  Warehouse,
} from '../lib/contracts-inventory.js';
import type { Sku } from '../lib/contracts-r1a.js';
import {
  formatDateTime,
  formatDocumentDate,
  formatQuantity,
  formatRupiah,
  parseQuantityInput,
} from '../lib/format.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { OpeningBalanceWarning } from '../components/opening-notice.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { fieldErrorsOf, isApiError } from '../lib/errors.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { SkuPicker } from '../components/sku-picker.js';
import { JournalList, ReasonConfirm, WarehouseSelect } from './inventory-doc-parts.js';

const COST_SET = 'inventory.cost.set';
const STATUSES = Object.keys(STOCK_COUNT_STATUS_LABEL) as StockCountStatus[];
const STATUS_TONE: Record<StockCountStatus, 'success' | 'warning' | 'info' | 'neutral'> = {
  DRAFT: 'neutral',
  COUNTING: 'info',
  SUBMITTED: 'warning',
  APPROVED: 'warning',
  POSTED: 'success',
  CANCELLED: 'neutral',
};

interface Props {
  readonly warehouses: readonly Warehouse[];
  readonly whLabel: (id: string) => string;
  readonly tz: string;
}

type View = { kind: 'list' } | { kind: 'new' } | { kind: 'detail'; id: string };

export function StockCountsCard(props: Props): JSX.Element {
  const [view, setView] = useState<View>({ kind: 'list' });
  if (view.kind === 'new') {
    return (
      <StockCountForm
        warehouses={props.warehouses}
        onDone={(c) => setView(c === null ? { kind: 'list' } : { kind: 'detail', id: c.id })}
      />
    );
  }
  if (view.kind === 'detail') {
    return <StockCountDetail {...props} id={view.id} onBack={() => setView({ kind: 'list' })} />;
  }
  return (
    <StockCountList
      {...props}
      onNew={() => setView({ kind: 'new' })}
      onOpen={(id) => setView({ kind: 'detail', id })}
    />
  );
}

function StockCountList({
  warehouses,
  whLabel,
  tz,
  onNew,
  onOpen,
}: Props & { readonly onNew: () => void; readonly onOpen: (id: string) => void }): JSX.Element {
  const [warehouseId, setWarehouseId] = useState('');
  const [status, setStatus] = useState('');
  const pager = useCursorPager(`${warehouseId}|${status}`);
  const list = useQueryProcedure<Page<StockCountSummary>>(INVENTORY_PROCEDURES.stockCountList, {
    warehouseId: warehouseId === '' ? undefined : warehouseId,
    status: status === '' ? undefined : status,
    cursor: pager.cursor,
    limit: 50,
  });
  const items = list.data?.items ?? [];
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Stock opname</h2>
        <div className="filter-bar">
          <WarehouseSelect
            id="cnt-filter-warehouse"
            warehouses={warehouses}
            value={warehouseId}
            onChange={setWarehouseId}
            allowAll
          />
          <label className="sr-only" htmlFor="cnt-filter-status">
            Status
          </label>
          <select
            id="cnt-filter-status"
            className="select"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">Semua status</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {STOCK_COUNT_STATUS_LABEL[s]}
              </option>
            ))}
          </select>
          <button type="button" className="btn btn-sm" onClick={list.reload}>
            Muat ulang
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={onNew}>
            Buat opname
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={list.loading && list.data === null}
          error={list.error}
          isEmpty={items.length === 0}
          emptyTitle="Belum ada stock opname"
          emptyText="Opname mencocokkan stok fisik dengan sistem; selisihnya diposting setelah disetujui."
          onRetry={list.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Nomor</th>
                  <th scope="col">Tanggal</th>
                  <th scope="col">Gudang</th>
                  <th scope="col">Cakupan</th>
                  <th scope="col" className="num">
                    Dihitung
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">Diubah</th>
                </tr>
              </thead>
              <tbody>
                {items.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm mono"
                        onClick={() => onOpen(c.id)}
                      >
                        {c.countNumber}
                      </button>
                    </td>
                    <td>{formatDocumentDate(c.documentDate)}</td>
                    <td className="mono">{whLabel(c.warehouseId)}</td>
                    <td>{c.scopeSkuIds === null ? 'Semua SKU' : `${c.scopeSkuIds.length} SKU`}</td>
                    <td className="num">
                      {c.status === 'DRAFT' ? '—' : `${c.countedLineCount}/${c.lineCount}`}
                    </td>
                    <td>
                      <Badge tone={STATUS_TONE[c.status]}>
                        {STOCK_COUNT_STATUS_LABEL[c.status]}
                      </Badge>
                    </td>
                    <td className="small">{formatDateTime(c.updatedAt, tz)}</td>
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

function StockCountForm({
  warehouses,
  onDone,
}: {
  readonly warehouses: readonly Warehouse[];
  readonly onDone: (saved: StockCount | null) => void;
}): JSX.Element {
  const [warehouseId, setWarehouseId] = useState('');
  const [documentDate, setDocumentDate] = useState('');
  const [note, setNote] = useState('');
  const [partial, setPartial] = useState(false);
  const [skus, setSkus] = useState<{ id: string; label: string }[]>([]);
  const create = useMutationProcedure<Record<string, unknown>, StockCount>(
    INVENTORY_PROCEDURES.stockCountCreate,
    { idempotent: true },
  );
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const saved = await create.run({
      warehouseId,
      documentDate: documentDate === '' ? null : documentDate,
      note: note.trim() === '' ? null : note.trim(),
      skuIds: partial ? skus.map((s) => s.id) : null,
    });
    if (saved !== null) onDone(saved);
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Stock opname baru</h2>
      </div>
      <form className="card-body stack" onSubmit={(e) => void submit(e)}>
        <WarehouseSelect
          id="cnt-warehouseId"
          warehouses={warehouses}
          value={warehouseId}
          onChange={setWarehouseId}
          error={create.error}
        />
        <Field
          id="cnt-documentDate"
          label="Tanggal dokumen"
          hint="Kosong = hari ini (zona waktu company)."
          error={create.error}
        >
          <input
            id="cnt-documentDate"
            type="date"
            className="input"
            value={documentDate}
            onChange={(e) => setDocumentDate(e.target.value)}
          />
        </Field>
        <Field id="cnt-note" label="Catatan" error={create.error}>
          <input
            id="cnt-note"
            className="input"
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
        <fieldset className="stack-sm doc-line">
          <legend className="small">Cakupan</legend>
          <label className="row small">
            <input
              type="radio"
              name="cnt-scope"
              checked={!partial}
              onChange={() => setPartial(false)}
            />
            Semua SKU bersaldo di gudang
          </label>
          <label className="row small">
            <input
              type="radio"
              name="cnt-scope"
              checked={partial}
              onChange={() => setPartial(true)}
            />
            SKU tertentu (opname parsial)
          </label>
          {partial && (
            <>
              <SkuPicker
                idPrefix="cnt-scope"
                value={null}
                onChange={(sku: Sku | null) => {
                  if (sku !== null && !skus.some((s) => s.id === sku.id)) {
                    setSkus((all) => [
                      ...all,
                      { id: sku.id, label: `${sku.skuCode} — ${sku.name}` },
                    ]);
                  }
                }}
              />
              {skus.length === 0 ? (
                <p className="small muted">Belum ada SKU dipilih.</p>
              ) : (
                <ul className="plain-list small">
                  {skus.map((s) => (
                    <li key={s.id} className="row">
                      <span className="mono">{s.label}</span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setSkus((all) => all.filter((x) => x.id !== s.id))}
                      >
                        Hapus
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </fieldset>
        <FormError error={create.error} fields={['warehouseId', 'documentDate', 'note']} />
        <div className="row">
          <SubmitButton
            pending={create.pending}
            disabled={warehouseId === '' || (partial && skus.length === 0)}
            label="Simpan draf"
            pendingLabel="Menyimpan…"
          />
          <button type="button" className="btn" onClick={() => onDone(null)}>
            Batal
          </button>
        </div>
      </form>
    </section>
  );
}

interface CountDraft {
  readonly countedQty: string;
  readonly recount: boolean;
  readonly fallbackUnitCost: string;
}

const lineLabel = (l: StockCountLine): string =>
  `${l.skuCode ?? l.skuId.slice(0, 8)} @ ${l.locationCode ?? '—'}`;

const lineKey = (l: { skuId: string; locationId: string }): string => `${l.skuId}|${l.locationId}`;

const NO_FOUND = { sku: null, locationId: '', qty: '', cost: '' } as const;

type Pending = 'start' | 'submit' | 'approve' | 'post' | 'cancel' | null;

function StockCountDetail({
  id,
  whLabel,
  tz,
  onBack,
}: Props & { readonly id: string; readonly onBack: () => void }): JSX.Element {
  const { me, hasPermission } = useSession();
  const canCost = hasPermission(COST_SET);
  const myId = me?.user.id ?? null;
  const doc = useQueryProcedure<StockCount>(INVENTORY_PROCEDURES.stockCountGet, {
    stockCountId: id,
  });
  const c = doc.data;
  const [drafts, setDrafts] = useState<Record<string, CountDraft>>({});
  const [found, setFound] = useState<{
    sku: { id: string; label: string } | null;
    locationId: string;
    qty: string;
    cost: string;
  }>(NO_FOUND);
  /** Label baris per indeks payload `counts[]` terakhir (pesan error server per baris). */
  const [sentLabels, setSentLabels] = useState<readonly string[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending>(null);
  const locations = useQueryProcedure<Location[]>(
    INVENTORY_PROCEDURES.locationList,
    { warehouseId: c?.warehouseId ?? '', includeInactive: false },
    c !== null && c.status === 'COUNTING',
  );
  const record = useMutationProcedure<Record<string, unknown>, StockCount>(
    INVENTORY_PROCEDURES.stockCountRecord,
    { idempotent: true },
  );
  const startM = useMutationProcedure<Record<string, unknown>, StockCount>(
    INVENTORY_PROCEDURES.stockCountStart,
    { idempotent: true },
  );
  const submitM = useMutationProcedure<Record<string, unknown>, StockCount>(
    INVENTORY_PROCEDURES.stockCountSubmit,
    { idempotent: true },
  );
  const approveM = useMutationProcedure<Record<string, unknown>, StockCount>(
    INVENTORY_PROCEDURES.stockCountApprove,
    { idempotent: true },
  );
  const postM = useMutationProcedure<Record<string, unknown>, StockCount>(
    INVENTORY_PROCEDURES.stockCountPost,
    { idempotent: true },
  );
  const cancelM = useMutationProcedure<Record<string, unknown>, StockCount>(
    INVENTORY_PROCEDURES.stockCountCancel,
    { idempotent: true },
  );
  useEffect(() => {
    for (const m of [startM, submitM, approveM, postM, cancelM]) {
      m.clearError();
      m.resetKey();
    }
    // Hanya saat aksi berganti: kunci idempotency dan error aksi sebelumnya dibuang.
  }, [pending]);

  const act = async (m: typeof startM, extra: Record<string, unknown> = {}): Promise<void> => {
    if (c === null) return;
    const done = await m.run({ stockCountId: c.id, expectedUpdatedAt: c.updatedAt, ...extra });
    if (done !== null) {
      setPending(null);
      doc.reload();
    }
  };

  // Penghitung lain menyimpan lebih dulu (CONFLICT): muat versi terbaru, isian tetap ada.
  const recordError = record.error;
  const reloadDoc = doc.reload;
  useEffect(() => {
    if (isApiError(recordError) && recordError.code === 'CONFLICT') reloadDoc();
  }, [recordError, reloadDoc]);

  const dirty = Object.keys(drafts).length > 0 || found.sku !== null;

  const saveCounts = async (): Promise<void> => {
    if (c === null) return;
    setLocalError(null);
    const counts: Record<string, unknown>[] = [];
    const labels: string[] = [];
    for (const l of c.lines) {
      const d = drafts[lineKey(l)];
      if (d === undefined) continue;
      const qty = parseQuantityInput(d.countedQty);
      if (qty === null || Number(qty) < 0) {
        return setLocalError(
          `${l.skuCode ?? l.skuId.slice(0, 8)}: hasil hitung wajib angka ≥ 0. Titik = ribuan, koma = desimal.`,
        );
      }
      const entry: Record<string, unknown> = {
        skuId: l.skuId,
        locationId: l.locationId,
        countedQty: qty,
        // Baris yang sudah dihitung orang lain (mis. sejak draf dibuat) wajib hitung ulang.
        recount: d.recount || (l.countedBy !== null && l.countedBy !== myId),
      };
      if (canCost && d.fallbackUnitCost.trim() !== '') {
        const cost = parseQuantityInput(d.fallbackUnitCost, { maxFraction: 8 });
        if (cost === null)
          return setLocalError('Biaya satuan tidak valid. Titik = ribuan, koma = desimal.');
        entry.fallbackUnitCost = cost;
      }
      counts.push(entry);
      labels.push(lineLabel(l));
    }
    if (found.sku !== null) {
      const qty = parseQuantityInput(found.qty);
      if (found.locationId === '') return setLocalError('Barang temuan: pilih lokasi.');
      if (qty === null || Number(qty) < 0)
        return setLocalError(
          'Barang temuan: hasil hitung wajib angka ≥ 0. Titik = ribuan, koma = desimal.',
        );
      const entry: Record<string, unknown> = {
        skuId: found.sku.id,
        locationId: found.locationId,
        countedQty: qty,
      };
      if (canCost && found.cost.trim() !== '') {
        const cost = parseQuantityInput(found.cost, { maxFraction: 8 });
        if (cost === null)
          return setLocalError(
            'Barang temuan: biaya satuan tidak valid. Titik = ribuan, koma = desimal.',
          );
        entry.fallbackUnitCost = cost;
      }
      counts.push(entry);
      labels.push(`${found.sku.label} (temuan)`);
    }
    if (counts.length === 0) return;
    setSentLabels(labels);
    const saved = await record.run({ stockCountId: c.id, expectedUpdatedAt: c.updatedAt, counts });
    if (saved === null) return;
    setDrafts({});
    setFound(NO_FOUND);
    doc.reload();
  };

  const summary = useMemo(() => {
    if (c === null) return null;
    let plus = 0;
    let minus = 0;
    for (const l of c.lines) {
      const v = l.varianceQty === null ? 0 : Number(l.varianceQty);
      if (v > 0) plus += 1;
      if (v < 0) minus += 1;
    }
    return { plus, minus, uncounted: c.lines.filter((l) => l.countedQty === null).length };
  }, [c]);

  const isMaker =
    c !== null && (c.submittedBy === myId || c.lines.some((l) => l.countedBy === myId));
  const counting = c !== null && c.status === 'COUNTING';
  const hasValues =
    c !== null && c.postingId !== null && c.lines.some((l) => l.valueDelta !== undefined);
  const locs = locations.data ?? [];

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">
          Stock opname {c === null ? '' : <span className="mono">{c.countNumber}</span>}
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
          {c !== null && summary !== null && (
            <>
              <dl className="doc-meta">
                <dt>Status</dt>
                <dd>
                  <Badge tone={STATUS_TONE[c.status]}>{STOCK_COUNT_STATUS_LABEL[c.status]}</Badge>{' '}
                  {c.selfApproved && (
                    <Badge tone="warning">Disetujui sendiri (satu-satunya approver)</Badge>
                  )}
                </dd>
                <dt>Gudang</dt>
                <dd className="mono">{whLabel(c.warehouseId)}</dd>
                <dt>Tanggal dokumen</dt>
                <dd>{formatDocumentDate(c.documentDate)}</dd>
                <dt>Cakupan</dt>
                <dd>{c.scopeSkuIds === null ? 'Semua SKU' : `${c.scopeSkuIds.length} SKU`}</dd>
                {c.note !== null && (
                  <>
                    <dt>Catatan</dt>
                    <dd>{c.note}</dd>
                  </>
                )}
                {c.countingStartedAt !== null && (
                  <>
                    <dt>Mulai dihitung</dt>
                    <dd>{formatDateTime(c.countingStartedAt, tz)}</dd>
                  </>
                )}
                {c.postedAt !== null && (
                  <>
                    <dt>Diposting</dt>
                    <dd>{formatDateTime(c.postedAt, tz)}</dd>
                  </>
                )}
                {c.cancelReason !== null && (
                  <>
                    <dt>Alasan batal</dt>
                    <dd>{c.cancelReason}</dd>
                  </>
                )}
              </dl>

              {c.status === 'POSTED' && (
                <p className="small">
                  Ringkasan selisih: {summary.plus} baris lebih, {summary.minus} baris kurang,{' '}
                  {c.lines.length - summary.plus - summary.minus} baris sesuai.
                </p>
              )}
              {c.status === 'DRAFT' && (
                <p className="small muted">
                  Baris dibuat saat hitung dimulai, dari saldo gudang pada saat itu.
                </p>
              )}

              {c.lines.length > 0 && (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th scope="col">SKU</th>
                        <th scope="col">Lokasi</th>
                        <th scope="col" className="num">
                          Saldo saat mulai
                        </th>
                        <th scope="col" className="num">
                          Saldo saat dihitung
                        </th>
                        <th scope="col" className="num">
                          Hasil hitung
                        </th>
                        <th scope="col" className="num">
                          Selisih
                        </th>
                        {hasValues && (
                          <th scope="col" className="num">
                            Nilai diposting
                          </th>
                        )}
                        {counting && <th scope="col">Isi hitungan</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {c.lines.map((l) => (
                        <CountRow
                          key={l.id}
                          line={l}
                          tz={tz}
                          myId={myId}
                          counting={counting}
                          canCost={canCost}
                          hasValues={hasValues}
                          draft={drafts[lineKey(l)]}
                          onDraft={(d) =>
                            setDrafts((all) => {
                              const next = { ...all };
                              if (d === null) delete next[lineKey(l)];
                              else next[lineKey(l)] = d;
                              return next;
                            })
                          }
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {counting && (
                <fieldset className="stack-sm doc-line">
                  <legend className="small">Barang temuan (tidak ada di daftar)</legend>
                  {found.sku === null ? (
                    <SkuPicker
                      idPrefix="cnt-found"
                      value={null}
                      onChange={(sku: Sku | null) =>
                        sku !== null &&
                        setFound((f) => ({
                          ...f,
                          sku: { id: sku.id, label: `${sku.skuCode} — ${sku.name}` },
                        }))
                      }
                    />
                  ) : (
                    <div className="row">
                      <span className="mono">{found.sku.label}</span>
                      <label className="sr-only" htmlFor="cnt-found-location">
                        Lokasi barang temuan
                      </label>
                      <select
                        id="cnt-found-location"
                        className="select"
                        value={found.locationId}
                        onChange={(e) => setFound((f) => ({ ...f, locationId: e.target.value }))}
                      >
                        <option value="">— pilih lokasi —</option>
                        {locs.map((loc) => (
                          <option key={loc.id} value={loc.id}>
                            {loc.code} — {loc.name}
                          </option>
                        ))}
                      </select>
                      <input
                        aria-label="Hasil hitung barang temuan"
                        className="input"
                        inputMode="decimal"
                        placeholder="Hasil hitung"
                        value={found.qty}
                        onChange={(e) => setFound((f) => ({ ...f, qty: e.target.value }))}
                      />
                      {canCost && (
                        <input
                          aria-label="Biaya satuan cadangan barang temuan"
                          className="input"
                          inputMode="decimal"
                          placeholder="Biaya cadangan"
                          value={found.cost}
                          onChange={(e) => setFound((f) => ({ ...f, cost: e.target.value }))}
                        />
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setFound(NO_FOUND)}
                      >
                        Hapus
                      </button>
                    </div>
                  )}
                </fieldset>
              )}

              {counting && (
                <div className="stack-sm">
                  {localError !== null && <p className="field-error">{localError}</p>}
                  <RowErrors error={record.error} prefix="counts" labels={sentLabels} />
                  {isApiError(record.error) && record.error.code === 'CONFLICT' && (
                    <p className="small">
                      Data opname sudah dimuat ulang karena ada simpanan lain. Isian Anda masih ada;
                      tekan Simpan lagi.
                    </p>
                  )}
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!dirty || record.pending}
                      onClick={() => void saveCounts()}
                    >
                      {record.pending ? 'Menyimpan…' : 'Simpan hasil hitung'}
                    </button>
                    {dirty && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          setDrafts({});
                          setFound(NO_FOUND);
                        }}
                      >
                        Buang perubahan
                      </button>
                    )}
                  </div>
                </div>
              )}

              <JournalList journals={c.journals} />

              {pending === null && !dirty && (
                <div className="row">
                  {c.status === 'DRAFT' && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => setPending('start')}
                    >
                      Mulai hitung
                    </button>
                  )}
                  {c.status === 'COUNTING' && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={summary.uncounted > 0}
                      onClick={() => setPending('submit')}
                    >
                      Ajukan
                    </button>
                  )}
                  {c.status === 'SUBMITTED' && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => setPending('approve')}
                    >
                      Setujui
                    </button>
                  )}
                  {c.status === 'APPROVED' && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => setPending('post')}
                    >
                      Posting selisih
                    </button>
                  )}
                  {(c.status === 'DRAFT' ||
                    c.status === 'COUNTING' ||
                    c.status === 'SUBMITTED' ||
                    c.status === 'APPROVED') && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => setPending('cancel')}
                    >
                      Batalkan
                    </button>
                  )}
                </div>
              )}
              {counting && summary.uncounted > 0 && pending === null && (
                <p className="small muted">
                  {summary.uncounted} baris belum dihitung; semua baris wajib dihitung sebelum
                  diajukan.
                </p>
              )}
              {c.status === 'SUBMITTED' && isMaker && pending === null && (
                <p className="small muted">
                  Anda pengaju atau penghitung opname ini. Persetujuan oleh Anda hanya diterima bila
                  tidak ada approver lain untuk gudang ini.
                </p>
              )}

              {pending === 'start' && (
                <ConfirmBar
                  title="Mulai hitung?"
                  impact={[
                    'Baris dibuat dari saldo gudang sekarang. Penjualan tetap berjalan selama opname.',
                  ]}
                  confirmLabel="Mulai"
                  pendingLabel="Memulai…"
                  pending={startM.pending}
                  error={startM.error}
                  onConfirm={() => void act(startM)}
                  onCancel={() => setPending(null)}
                />
              )}
              {pending === 'submit' && (
                <RowErrors
                  error={submitM.error}
                  prefix="lines"
                  labels={c.lines.map(lineLabel)}
                  only
                />
              )}
              {pending === 'submit' && (
                <ConfirmBar
                  title="Ajukan hasil hitung?"
                  impact={['Hasil hitung terkunci dan menunggu persetujuan orang lain.']}
                  confirmLabel="Ajukan"
                  pendingLabel="Mengajukan…"
                  pending={submitM.pending}
                  error={hasRowErrors(submitM.error, 'lines') ? null : submitM.error}
                  onConfirm={() => void act(submitM)}
                  onCancel={() => setPending(null)}
                />
              )}
              {pending === 'approve' && (
                <ConfirmBar
                  title="Setujui opname?"
                  impact={[
                    `${summary.plus + summary.minus} baris berselisih akan diposting setelah tombol posting.`,
                  ]}
                  confirmLabel="Setujui"
                  pendingLabel="Menyetujui…"
                  pending={approveM.pending}
                  error={approveM.error}
                  onConfirm={() => void act(approveM)}
                  onCancel={() => setPending(null)}
                />
              )}
              {pending === 'post' && (
                <div className="stack-sm">
                  <OpeningBalanceWarning />
                  <ConfirmBar
                    title="Posting selisih?"
                    impact={[
                      'Selisih diposting sebagai delta terhadap stok terkini; jurnal sistem P-12/P-13 dibuat di periode berjalan.',
                      'Tidak dapat dibatalkan; koreksi lewat adjustment.',
                    ]}
                    confirmLabel="Posting"
                    pendingLabel="Memposting…"
                    pending={postM.pending}
                    error={postM.error}
                    onConfirm={() => void act(postM)}
                    onCancel={() => setPending(null)}
                  />
                </div>
              )}
              {pending === 'cancel' && (
                <ReasonConfirm
                  idPrefix="cnt-cancel"
                  title="Batalkan opname?"
                  impact={['Opname menjadi Dibatalkan; stok tidak berubah.']}
                  confirmLabel="Batalkan opname"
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

function CountRow({
  line: l,
  tz,
  myId,
  counting,
  canCost,
  hasValues,
  draft,
  onDraft,
}: {
  readonly line: StockCountLine;
  readonly tz: string;
  readonly myId: string | null;
  readonly counting: boolean;
  readonly canCost: boolean;
  readonly hasValues: boolean;
  readonly draft: CountDraft | undefined;
  readonly onDraft: (d: CountDraft | null) => void;
}): JSX.Element {
  // Koreksi hitungan milik orang lain wajib "hitung ulang" (kontrak 04 §4.6).
  const othersCount = l.countedBy !== null && l.countedBy !== myId;
  const base: CountDraft = draft ?? {
    countedQty: l.countedQty === null ? '' : formatQuantity(l.countedQty),
    recount: othersCount,
    fallbackUnitCost: '',
  };
  const update = (next: Partial<CountDraft>): void => onDraft({ ...base, ...next });
  const variance = l.varianceQty === null ? null : Number(l.varianceQty);
  return (
    <tr>
      <td>
        <span className="mono">{l.skuCode ?? l.skuId.slice(0, 8)}</span> {l.skuName}
      </td>
      <td className="mono">{l.locationCode ?? '—'}</td>
      <td className="num">{formatQuantity(l.snapshotQty)}</td>
      <td className="num">
        {l.systemQtyAtCount === null ? '—' : formatQuantity(l.systemQtyAtCount)}
      </td>
      <td className="num">
        {l.countedQty === null ? '—' : formatQuantity(l.countedQty)}
        {l.countedAt !== null && (
          <span className="small muted"> · {formatDateTime(l.countedAt, tz)}</span>
        )}
      </td>
      <td className="num">
        {variance === null ? (
          '—'
        ) : (
          <Badge tone={variance === 0 ? 'neutral' : variance > 0 ? 'info' : 'warning'}>
            {variance > 0 ? '+' : ''}
            {formatQuantity(l.varianceQty)}
          </Badge>
        )}
      </td>
      {hasValues && (
        <td className="num">
          {(l.valueDelta ?? null) === null ? '—' : formatRupiah(l.valueDelta)}
        </td>
      )}
      {counting && (
        <td>
          <div className="row">
            <input
              aria-label={`Hasil hitung ${lineLabel(l)}`}
              className="input"
              inputMode="decimal"
              value={base.countedQty}
              onChange={(e) => update({ countedQty: e.target.value })}
            />
            {l.countedQty !== null && (
              <label
                className="row small"
                title="Ambil ulang saldo sistem saat ini sebagai acuan selisih"
              >
                <input
                  type="checkbox"
                  checked={base.recount || othersCount}
                  disabled={othersCount}
                  onChange={(e) => update({ recount: e.target.checked })}
                />
                Hitung ulang
              </label>
            )}
            {canCost && (
              <input
                aria-label={`Biaya satuan cadangan ${lineLabel(l)}`}
                className="input"
                inputMode="decimal"
                placeholder="Biaya cadangan"
                value={base.fallbackUnitCost}
                onChange={(e) => update({ fallbackUnitCost: e.target.value })}
              />
            )}
            {draft !== undefined && (
              <button type="button" className="btn btn-sm" onClick={() => onDraft(null)}>
                Urungkan
              </button>
            )}
          </div>
        </td>
      )}
    </tr>
  );
}

function hasRowErrors(error: unknown, prefix: string): boolean {
  return Object.keys(fieldErrorsOf(error)).some((k) => k.startsWith(`${prefix}.`));
}

/**
 * Error per baris dari server (`counts.N.*` / `lines.N.*`) ditampilkan dengan label
 * SKU @ lokasi, bukan indeks mentah. `only` = tampilkan hanya bila ada error baris.
 */
function RowErrors({
  error,
  prefix,
  labels,
  only = false,
}: {
  readonly error: unknown;
  readonly prefix: string;
  readonly labels: readonly string[];
  readonly only?: boolean;
}): JSX.Element | null {
  if (error === null || error === undefined) return null;
  if (!hasRowErrors(error, prefix)) {
    return only ? null : <FormError error={error} fields={[]} />;
  }
  const rows = Object.entries(fieldErrorsOf(error)).map(([key, messages]) => {
    const m = new RegExp(`^${prefix}\\.(\\d+)\\.?(.*)$`).exec(key);
    const label = m === null ? key : (labels[Number(m[1])] ?? `baris ${Number(m[1]) + 1}`);
    return { key, label, messages };
  });
  return (
    <Banner tone="danger" title="Ada baris yang perlu diperbaiki">
      <ul>
        {rows.map((r) => (
          <li key={r.key}>
            <span className="mono">{r.label}</span>: {r.messages.join(', ')}
          </li>
        ))}
      </ul>
    </Banner>
  );
}
