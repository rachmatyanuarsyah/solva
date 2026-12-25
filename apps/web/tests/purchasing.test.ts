/** Label, hitungan, dan batas pembelian (kontrak R1a 13); web tidak mengimpor paket domain. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import {
  PO_STATUS_LABEL,
  PURCHASING_MAX_LINES,
  PURCHASING_PROCEDURES,
  PURCHASING_STALE_REASONS,
  baseQuantity,
  isZero,
  lineValue,
  overReceiptLimits,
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
