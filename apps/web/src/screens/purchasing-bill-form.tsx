/** Form draf tagihan kurir (SCR-024, kontrak R1a `13` §6, §9): tempel resi dan jumlah. */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  CHARGE_KIND_LABEL,
  PURCHASING_MAX_LINES,
  PURCHASING_PROCEDURES,
  isZero,
  parsePastedCharges,
  sameAmount,
  sumValues,
} from '../lib/contracts-purchasing.js';
import type {
  BillableShipment,
  ChargeKind,
  MatchedTracking,
  SaveBillDraftResult,
  SupplierBill,
} from '../lib/contracts-purchasing.js';
import { shipmentStatusLabel } from '../lib/contracts-shipments.js';
import { formatRupiah, isoToZonedLocal, parseRupiahInput } from '../lib/format.js';
import { useMutationProcedure } from '../lib/use-procedure.js';
import { Field, FormError, SubmitButton } from '../components/form.js';
import { Banner, Spinner } from '../components/states.js';
import { isStale, useHeadingFocus } from './purchasing-common.js';
import { SupplierPicker } from './purchasing-supplier-picker.js';

interface FormLine {
  readonly key: string;
  readonly trackingNumber: string;
  /** Lebih dari satu bila resi yang sama dipakai beberapa pengiriman. */
  readonly options: readonly BillableShipment[];
  readonly shipmentId: string;
  /** Kosong = pengguna harus memilih (resi ganda). */
  readonly kind: ChargeKind | '';
  readonly amount: string;
}

let lineSeq = 0;
const nextKey = (): string => `b${String((lineSeq += 1))}`;
const asInput = (value: string): string => formatRupiah(value).replace(/^Rp/, '');

export function BillForm({
  bill,
  timeZone,
  onSaved,
  onStale,
  onCancel,
}: {
  /** `null` = tagihan baru. */
  readonly bill: SupplierBill | null;
  readonly timeZone: string;
  readonly onSaved: (result: SaveBillDraftResult, message: string) => void;
  readonly onStale: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const heading = useHeadingFocus();
  const today = isoToZonedLocal(new Date().toISOString(), timeZone).slice(0, 10);
  const [supplier, setSupplier] = useState(
    bill === null ? null : { id: bill.supplierId, name: bill.supplierName },
  );
  const [billNumber, setBillNumber] = useState(bill?.billNumber ?? '');
  const [billDate, setBillDate] = useState(bill?.billDate ?? today);
  const [dueDate, setDueDate] = useState(bill?.dueDate ?? '');
  const [total, setTotal] = useState(bill === null ? '' : asInput(bill.total));
  const [lines, setLines] = useState<readonly FormLine[]>(() =>
    (bill?.lines ?? []).map((l) => ({
      key: nextKey(),
      trackingNumber: l.trackingNumber ?? '',
      options: [
        {
          shipmentId: l.shipmentId,
          orderId: '',
          orderNumber: l.orderNumber,
          trackingNumber: l.trackingNumber,
          courierName: l.courierName,
          status: '',
          billedIn: null,
        },
      ],
      shipmentId: l.shipmentId,
      kind: l.chargeKind,
      amount: asInput(l.amount),
    })),
  );
  const [pasted, setPasted] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const table = useRef<HTMLHeadingElement>(null);
  const save = useMutationProcedure<Record<string, unknown>, SaveBillDraftResult>(
    PURCHASING_PROCEDURES.billSaveDraft,
    { idempotent: true },
  );
  const { resetKey, clearError } = save;
  // Isian berubah = niat baru: kunci idempotency lama tidak boleh dipakai ulang.
  useEffect(resetKey, [resetKey, supplier, billNumber, billDate, dueDate, total, lines]);
  /** Jatuh tempo tersimpan dihitung dari tanggal dan termin lama; yang diketik sendiri tetap. */
  const forgetDueDate = (): void => setDueDate((d) => (d === bill?.dueDate ? '' : d));
  const patch = (key: string, next: Partial<FormLine>): void =>
    setLines((all) => all.map((l) => (l.key === key ? { ...l, ...next } : l)));

  const amounts = lines.map((l) => parseRupiahInput(l.amount));
  const lineTotal = sumValues(amounts.filter((a): a is string => a !== null));
  const parsedTotal = parseRupiahInput(total);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setLocalError(null);
    if (supplier === null) return setLocalError('Pilih kurir.');
    if (billNumber.trim() === '') return setLocalError('Isi nomor tagihan.');
    if (parsedTotal === null || isZero(parsedTotal))
      return setLocalError('Total wajib angka lebih dari 0. Titik = ribuan, koma = desimal.');
    if (pasted.trim() !== '')
      return setLocalError(
        'Kotak tempel masih berisi resi yang belum masuk. Cocokkan, atau kosongkan kotaknya, lalu simpan.',
      );
    if (lines.length === 0) return setLocalError('Tempel resi dan cocokkan dulu.');
    for (const [i, l] of lines.entries()) {
      const at = `Baris ${String(i + 1)} (${l.trackingNumber}): `;
      const a = amounts[i] ?? null;
      if (l.shipmentId === '') return setLocalError(`${at}pilih pengirimannya.`);
      if (l.kind === '') return setLocalError(`${at}pilih jenis biayanya.`);
      if (a === null || isZero(a)) return setLocalError(`${at}jumlah wajib lebih dari 0.`);
    }
    const r = await save.run({
      supplierId: supplier.id,
      billNumber,
      billDate,
      dueDate: dueDate === '' ? null : dueDate,
      total: parsedTotal,
      lines: lines.map((l, i) => ({
        shipmentId: l.shipmentId,
        chargeKind: l.kind,
        amount: amounts[i],
      })),
      ...(bill === null ? {} : { supplierBillId: bill.id, expectedUpdatedAt: bill.updatedAt }),
    });
    if (r === null) return;
    const others = [...new Set(r.alsoInDrafts.map((d) => d.billNumber))];
    onSaved(
      r,
      others.length === 0
        ? 'Draf tersimpan.'
        : `Draf tersimpan. Sebagian resinya juga ada di draf ${others.join(', ')}.`,
    );
  };

  return (
    <section className="card" aria-label="Form tagihan">
      <div className="card-head">
        <h2 className="card-title" ref={heading} tabIndex={-1}>
          {bill === null ? 'Tagihan kurir baru' : `Ubah draf ${bill.billNumber}`}
        </h2>
      </div>
      <form className="card-body" onSubmit={(e) => void submit(e)}>
        <fieldset
          className="stack"
          disabled={save.pending}
          style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
        >
          <SupplierPicker
            idPrefix="bill"
            supplierType="COURIER"
            value={supplier}
            onChange={(s) => {
              setSupplier(s);
              forgetDueDate();
            }}
            error={save.error}
          />
          <div className="grid-2">
            <Field id="bill-billNumber" label="Nomor tagihan" error={save.error}>
              <input
                id="bill-billNumber"
                className="input"
                maxLength={60}
                value={billNumber}
                onChange={(e) => setBillNumber(e.target.value)}
              />
            </Field>
            <Field
              id="bill-total"
              label="Total di tagihan"
              hint="Yang benar-benar ditagih, termasuk PPN bila ada."
              error={save.error}
            >
              <input
                id="bill-total"
                className="input"
                inputMode="decimal"
                value={total}
                onChange={(e) => setTotal(e.target.value)}
              />
            </Field>
            <Field id="bill-billDate" label="Tanggal tagihan" error={save.error}>
              <input
                id="bill-billDate"
                type="date"
                className="input"
                required
                max={today}
                value={billDate}
                onChange={(e) => {
                  setBillDate(e.target.value);
                  forgetDueDate();
                }}
              />
            </Field>
            <Field
              id="bill-dueDate"
              label="Jatuh tempo"
              hint="Kosong = tanggal tagihan ditambah termin kurir."
              error={save.error}
            >
              <input
                id="bill-dueDate"
                type="date"
                className="input"
                min={billDate}
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </Field>
          </div>
          <PasteBox
            text={pasted}
            onText={setPasted}
            room={PURCHASING_MAX_LINES - lines.length}
            taken={new Set(lines.filter((l) => l.kind === 'MAIN').map((l) => l.shipmentId))}
            onAdd={(added) => {
              setLines((all) => [...all, ...added]);
              table.current?.focus();
            }}
          />
          <h3 className="card-title" ref={table} tabIndex={-1}>
            Baris ({lines.length})
          </h3>
          {lines.length > 0 && (
            <LinesEditor
              lines={lines}
              error={save.error}
              onPatch={patch}
              onRemove={(key) => {
                setLines((all) => all.filter((l) => l.key !== key));
                // Galat server memakai nomor baris, yang kini bergeser.
                clearError();
                setLocalError(null);
                table.current?.focus();
              }}
            />
          )}
          <p>
            Jumlah baris <strong>{formatRupiah(lineTotal)}</strong>
            {parsedTotal !== null && lines.length > 0 && (
              <span className="small muted">
                {sameAmount(lineTotal, parsedTotal)
                  ? ' sama dengan total tagihan'
                  : ` belum sama dengan total ${formatRupiah(parsedTotal)}; draf tetap dapat disimpan`}
              </span>
            )}
          </p>
          {localError !== null && (
            <p className="field-error" role="alert">
              {localError}
            </p>
          )}
          <FormError
            error={save.error}
            fields={[
              'supplierId',
              'billNumber',
              'billDate',
              'dueDate',
              'total',
              ...lines.flatMap((_, i) =>
                ['shipmentId', 'chargeKind', 'amount'].map((f) => `lines.${String(i)}.${f}`),
              ),
            ]}
          />
          {bill !== null && isStale(save.error) && (
            <Banner tone="warning" title="Draf ini sudah berubah">
              <p>Isian Anda belum tersimpan. Memuat versi terbaru akan membuangnya.</p>
              <button type="button" className="btn btn-sm" onClick={onStale}>
                Muat versi terbaru
              </button>
            </Banner>
          )}
          <div className="row">
            <SubmitButton
              pending={save.pending}
              label={bill === null ? 'Simpan draf' : 'Simpan perubahan'}
              pendingLabel="Menyimpan…"
            />
            <button type="button" className="btn" disabled={save.pending} onClick={onCancel}>
              Batal
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Tempel resi
// ---------------------------------------------------------------------------

function PasteBox({
  text,
  onText,
  room,
  taken,
  onAdd,
}: {
  readonly text: string;
  readonly onText: (text: string) => void;
  readonly room: number;
  /** Pengiriman yang sudah punya baris ongkir utama di form. */
  readonly taken: ReadonlySet<string>;
  readonly onAdd: (lines: readonly FormLine[]) => void;
}): JSX.Element {
  const [localError, setLocalError] = useState<string | null>(null);
  const [unknown, setUnknown] = useState(0);
  const match = useMutationProcedure<
    Record<string, unknown>,
    { readonly items: readonly MatchedTracking[] }
  >(PURCHASING_PROCEDURES.billMatchShipments, { idempotent: false });
  const run = async (): Promise<void> => {
    setLocalError(null);
    setUnknown(0);
    const rows = parsePastedCharges(text);
    const bad = rows.findIndex((r) => r.amount === null);
    if (rows.length === 0) return setLocalError('Tempel minimal satu baris.');
    if (bad >= 0)
      return setLocalError(
        `Baris ${String(bad + 1)} tidak terbaca: "${rows[bad]?.raw ?? ''}". Tulis hanya resi dan jumlah (seperti 9.000 atau 9000), tanpa kolom lain seperti berat.`,
      );
    if (rows.length > room)
      return setLocalError(
        `Maksimal ${String(PURCHASING_MAX_LINES)} baris per tagihan; masih muat ${String(room)}. Pecah tagihan dengan akhiran nomor.`,
      );
    const r = await match.run({ trackingNumbers: rows.map((x) => x.trackingNumber) });
    if (r === null) return;
    const used = new Set(taken);
    const added: FormLine[] = [];
    const left: string[] = [];
    r.items.forEach((item, i) => {
      const row = rows[i];
      if (row === undefined) return;
      if (item.result === 'UNKNOWN') {
        left.push(row.raw);
        return;
      }
      const only = item.shipments.length === 1 ? item.shipments[0] : undefined;
      const again = item.repeated || (only !== undefined && used.has(only.shipmentId));
      if (only !== undefined) used.add(only.shipmentId);
      added.push({
        key: nextKey(),
        trackingNumber: item.trackingNumber,
        options: item.shipments,
        shipmentId: only?.shipmentId ?? '',
        // Resi yang sudah tertagih atau berulang: koreksi atau retur tidak ditebak.
        kind: again || (only?.billedIn ?? null) !== null ? '' : 'MAIN',
        amount: asInput(row.amount ?? ''),
      });
    });
    onText(left.join('\n'));
    setUnknown(left.length);
    if (added.length > 0) onAdd(added);
  };
  return (
    <div className="stack-sm">
      <Field
        id="bill-paste"
        label="Tempel resi dan jumlah"
        hint="Satu pengiriman per baris, misalnya JNE0012345 9.000. Dapat disalin langsung dari dua kolom Excel yang bersebelahan."
      >
        <textarea
          id="bill-paste"
          className="input mono"
          rows={5}
          disabled={match.pending}
          value={text}
          onChange={(e) => onText(e.target.value)}
        />
      </Field>
      {localError !== null && (
        <p className="field-error" role="alert">
          {localError}
        </p>
      )}
      <FormError error={match.error} fields={[]} />
      {unknown > 0 && (
        <Banner tone="warning" title={`${String(unknown)} resi tidak ditemukan`}>
          <p>
            Barisnya masih ada di kotak di atas. Periksa salah ketik, atau tanyakan ke kurir bila
            resi itu bukan milik toko Anda.
          </p>
        </Banner>
      )}
      <div className="row">
        <button
          type="button"
          className="btn"
          disabled={match.pending || text.trim() === ''}
          onClick={() => void run()}
        >
          {match.pending ? <Spinner /> : null}
          {match.pending ? 'Mencocokkan…' : 'Cocokkan resi'}
        </button>
      </div>
    </div>
  );
}

function LinesEditor({
  lines,
  error,
  onPatch,
  onRemove,
}: {
  readonly lines: readonly FormLine[];
  readonly error: unknown;
  readonly onPatch: (key: string, next: Partial<FormLine>) => void;
  readonly onRemove: (key: string) => void;
}): JSX.Element {
  return (
    <div className="stack-sm">
      {lines.map((l, i) => {
        const s = l.options.find((o) => o.shipmentId === l.shipmentId);
        const name = (f: string): string => `lines.${String(i)}.${f}`;
        const billed = s?.billedIn ?? null;
        return (
          <fieldset key={l.key} className="stack-sm doc-line">
            <legend className="small">
              Baris {i + 1}: <span className="mono">{l.trackingNumber}</span>
              {s !== undefined && ` · ${s.courierName} · ${s.orderNumber}`}
            </legend>
            {s?.status === 'CANCELLED' && (
              <p className="small">
                Pengiriman ini sudah dibatalkan. Bila tetap ditagih kurir, seluruhnya menjadi beban
                penjual.
              </p>
            )}
            {billed !== null && (
              <p className="small">
                Ongkir utamanya sudah ditagih di {billed}. Pilih koreksi atau retur, atau hapus.
              </p>
            )}
            <div className="grid-2">
              {l.options.length > 1 && (
                <Field
                  id={`bl-${l.key}-shipmentId`}
                  label="Pengiriman"
                  hint="Resi ini dipakai lebih dari satu pengiriman."
                  name={name('shipmentId')}
                  error={error}
                >
                  <select
                    id={`bl-${l.key}-shipmentId`}
                    className="select"
                    value={l.shipmentId}
                    onChange={(e) => onPatch(l.key, { shipmentId: e.target.value })}
                  >
                    <option value="">— pilih pengiriman —</option>
                    {l.options.map((o) => (
                      <option key={o.shipmentId} value={o.shipmentId}>
                        {o.orderNumber} · {o.courierName} · {shipmentStatusLabel(o.status, null)}
                        {o.billedIn === null ? '' : ` · ditagih di ${o.billedIn}`}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              <Field
                id={`bl-${l.key}-kind`}
                label="Jenis biaya"
                name={l.options.length > 1 ? name('chargeKind') : name('shipmentId')}
                error={error}
              >
                <select
                  id={`bl-${l.key}-kind`}
                  className="select"
                  value={l.kind}
                  onChange={(e) => onPatch(l.key, { kind: e.target.value as ChargeKind | '' })}
                >
                  <option value="">— pilih jenis —</option>
                  {Object.entries(CHARGE_KIND_LABEL).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </Field>
              <Field id={`bl-${l.key}-amount`} label="Jumlah" name={name('amount')} error={error}>
                <input
                  id={`bl-${l.key}-amount`}
                  className="input"
                  inputMode="decimal"
                  value={l.amount}
                  onChange={(e) => onPatch(l.key, { amount: e.target.value })}
                />
              </Field>
            </div>
            <div className="row">
              <button type="button" className="btn btn-sm" onClick={() => onRemove(l.key)}>
                Hapus baris {i + 1}
              </button>
            </div>
          </fieldset>
        );
      })}
    </div>
  );
}
