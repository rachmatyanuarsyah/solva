/** Label, hitungan, dan batas pembelian (kontrak R1a 13); web tidak mengimpor paket domain. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import {
  BILL_STATUS_LABEL,
  CHARGE_KIND_LABEL,
  CHARGE_PROBLEM_LABEL,
  PASS_THROUGH_WAIT_LABEL,
  PO_STATUS_LABEL,
  PURCHASING_MAX_LINES,
  PURCHASING_PROCEDURES,
  PURCHASING_STALE_REASONS,
  baseQuantity,
  isZero,
  lineValue,
  otherCouriers,
  overReceiptLimits,
  parsePastedCharges,
  remainingAmount,
  remainingQuantity,
  sumValues,
} from '../src/lib/contracts-purchasing.js';

const src = (name: string): string =>
  readFileSync(`../../packages/domain/src/purchasing/${name}.ts`, 'utf8');

it('status, alasan versi, batas baris, dan procedure sama dengan server', () => {
  const list = /PURCHASE_ORDER_STATUSES = \[([^\]]*)\]/.exec(src('orders'))?.[1] ?? '';
  const statuses = [...list.matchAll(/'(\w+)'/g)].map((m) => m[1]);
  assert.equal(statuses.length, 6);
  assert.deepEqual(Object.keys(PO_STATUS_LABEL).sort(), [...statuses].sort());
  const stale = new Set(src('common').match(/STALE_\w+/g));
  assert.deepEqual([...PURCHASING_STALE_REASONS].sort(), [...stale].sort());
  assert.match(src('common'), new RegExp(`MAX_LINES = ${String(PURCHASING_MAX_LINES)};`));
  const router = readFileSync('../server/src/trpc/routers/purchasing.ts', 'utf8');
  for (const path of Object.values(PURCHASING_PROCEDURES)) {
    const [, group = '', leaf = ''] = path.split('.');
    const body = router.slice(router.indexOf(`  ${group}: router({`));
    assert.match(body.slice(0, body.indexOf('\n  }),')), new RegExp(`\\b${leaf}: p\\.`), path);
  }
});

it('hitungan pratinjau sama dengan rumus server', () => {
  assert.equal(baseQuantity('3', '24'), '72.000000');
  assert.equal(baseQuantity('0.1', '0.333333'), null);
  assert.equal(lineValue('2.5', '333.3333'), '833.3333');
  assert.equal(lineValue('0.5', '0.0001'), '0.0001');
  assert.equal(lineValue('0.4', '0.0001'), '0.0000');
  assert.equal(lineValue('x', '1'), null);
  assert.equal(sumValues(['9007199254740993.0001', '0.0001']), '9007199254740993.0002');
  assert.equal(sumValues([]), '0.0000');
  assert.equal(remainingQuantity('10', '4.5'), '5.500000');
  assert.equal(remainingQuantity('10', '11'), '0.000000');
  assert.ok(isZero('0.000000'));
  assert.ok(!isZero('0.000001'));
});

it('batas OVER_RECEIPT dibaca per baris; bentuk lain diabaikan', () => {
  assert.deepEqual(
    [...overReceiptLimits({ lines: [{ purchaseOrderLineId: 'a', maximum: '2' }, null, {}] })],
    [['a', '2']],
  );
  assert.equal(overReceiptLimits(undefined).size, 0);
});

it('label tagihan dan titipan mencakup semua kode server', () => {
  const file = (path: string): string =>
    readFileSync(`../../packages/domain/src/${path}.ts`, 'utf8');
  const codes = (text: string, from: RegExp): string[] =>
    [...(from.exec(text)?.[1] ?? '').matchAll(/'([A-Z_]+)'/g)].map((m) => m[1] ?? '').sort();
  const billing = file('order/courier-billing');
  const pairs: readonly (readonly [object, string[]])[] = [
    [BILL_STATUS_LABEL, codes(file('purchasing/bills'), /SUPPLIER_BILL_STATUSES = \[([^\]]*)\]/)],
    [CHARGE_KIND_LABEL, codes(file('fulfillment/shipment-billing'), /CHARGE_KINDS = \[([^\]]*)\]/)],
    [CHARGE_PROBLEM_LABEL, codes(billing, /type ChargeProblem =([^;]*);/)],
    [
      PASS_THROUGH_WAIT_LABEL,
      [
        ...codes(billing, /type BillingWait =([^;]*);/),
        ...codes(billing, /waitingFor: readonly \(BillingWait([^)]*)\)/),
      ].sort(),
    ],
  ];
  for (const [label, expected] of pairs) {
    assert.ok(expected.length > 2, JSON.stringify(expected));
    assert.deepEqual(Object.keys(label).sort(), expected);
  }
});

it('tempelan resi: tab, spasi, titik koma, Rp; jumlah yang ragu ditolak', () => {
  assert.deepEqual(
    parsePastedCharges(
      'JNE1\t9.000\r\n\n  JP-2/A  Rp 12.500,5 \nX3; 700\nX4 9000.00\nX5\nX6 0\nX7 1,000\nX8\t\t9.000\nX9\t1\t9.000\nX10 9000 1\nX11 1, 000\nX12\u00a08.000',
    ).map((r) => [r.trackingNumber, r.amount]),
    [
      ['JNE1', '9000'],
      ['JP-2/A', '12500.5'],
      ['X3', '700'],
      ['X4', null],
      ['X5', null],
      ['X6', null],
      ['X7', null],
      ['X8', '9000'],
      ['X9', null],
      ['X10', null],
      ['X11', null],
      ['X12', '8000'],
    ],
  );
});

it('sisa tagihan dan peringatan kurir berbeda', () => {
  assert.equal(remainingAmount('18000.0000', '5000.5'), '12999.5000');
  assert.equal(remainingAmount('1', '2'), '0.0000');
  assert.deepEqual(otherCouriers('PT JNE Bandung', ['JNE', 'SiCepat', 'SiCepat']), ['SiCepat']);
  for (const [supplier, courier] of [
    ['J&T', 'J&T Express'],
    ['PT JNT Logistik', 'J&T Express'],
    ['Si Cepat', 'SiCepat'],
    ['Grab', 'GrabExpress'],
    ['PT Pos Indonesia', 'POS Indonesia'],
  ] as const)
    assert.deepEqual(otherCouriers(supplier, [courier]), [], supplier);
  for (const [supplier, courier] of [
    ['PT JNE Bandung', 'PT Cepat'],
    ['PT Lidia', 'ID Express'],
  ] as const)
    assert.deepEqual(otherCouriers(supplier, [courier]), [courier], supplier);
});
