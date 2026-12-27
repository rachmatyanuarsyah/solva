/** Isian saldo awal (kontrak R1a `14` §3.4, §8): angka, judul kolom, dan galat per baris. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { OPENING_SPECS } from '@solva/shared/opening-balance';
import {
  OPENING_LINE_TYPES,
  OPENING_TYPES,
  isStaleOpening,
  makerPartLabel,
  onlyRowErrors,
  openingAmountCell,
  openingRowErrors,
} from '../src/lib/contracts-opening.js';
import { ApiError } from '../src/lib/errors.js';
import { formatMonth, formatQuantity } from '../src/lib/format.js';

it('setiap kolom CSV punya judul layar, dan kolom angka memang ada', () => {
  for (const t of OPENING_LINE_TYPES) {
    const spec = OPENING_TYPES[t];
    assert.equal(spec.headings.length, OPENING_SPECS[t].columns.length, t);
    for (const c of spec.numeric) assert.ok(OPENING_SPECS[t].columns.includes(c), `${t}.${c}`);
  }
});

it('angka gaya Indonesia menjadi sel yang tidak ambigu bagi server', () => {
  assert.equal(openingAmountCell('80.000.000', true), '80000000');
  assert.equal(openingAmountCell('-1.250.000,5', true), '-1250000.5000');
  // `1.125` di CSV ditolak sebagai ambigu; empat desimal tidak.
  assert.equal(openingAmountCell('1,125', false), '1.1250');
  assert.equal(openingAmountCell('-5', false), null);
  assert.equal(openingAmountCell('1.5', false), null);
  assert.equal(openingAmountCell('', false), null);
  // Nilai tersimpan → isian → sel kembali sama nilainya.
  assert.equal(openingAmountCell(formatQuantity('-1250000.5'), true), '-1250000.5000');
});

const apiError = (code: ApiError['code'], details: Record<string, unknown>): ApiError =>
  new ApiError({ code, message: 'm', correlationId: 'c', details });

it('galat per baris dan dokumen basi dikenali', () => {
  const row = { lineType: 'STOCK', row: 3, column: 'qty', message: 'x' };
  const err = apiError('VALIDATION_FAILED', {
    reason: 'IMPORT_ERRORS',
    errorCount: 7,
    rowErrors: [row],
  });
  assert.deepEqual(openingRowErrors(err), { count: 7, rows: [row] });
  assert.equal(onlyRowErrors(err), true);
  assert.equal(openingRowErrors(new Error('x')), null);
  assert.equal(isStaleOpening(err), false);
  assert.ok(isStaleOpening(apiError('CONFLICT', { reason: 'STALE_OPENING_BALANCE' })));
  assert.ok(isStaleOpening(apiError('INVALID_STATE_TRANSITION', {})));
});

it('label bagian pembuat dan bulan', () => {
  assert.equal(makerPartLabel('CASH_BANK'), 'kas dan bank');
  assert.equal(makerPartLabel('CUT_OVER'), 'tanggal cut-over');
  assert.equal(formatMonth('2026-12-01'), 'Desember 2026');
});
