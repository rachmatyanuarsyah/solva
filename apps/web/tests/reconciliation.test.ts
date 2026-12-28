/** Label, jalan keluar, dan langkah koreksi SCR-022 (kontrak R1a 15 §3, §5.3, §7). */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import {
  CHECK_LABEL,
  RECONCILIATION_PROCEDURES,
  amountText,
  hasLeftoverValue,
  problemSteps,
  purposeLabel,
  remedy,
  sameBalances,
  type RebuildPreview,
  type ReconciliationException,
} from '../src/lib/contracts-reconciliation.js';

const domain = (name: string): string =>
  readFileSync(`../../packages/domain/src/${name}.ts`, 'utf8');

const exception = (over: Partial<ReconciliationException>): ReconciliationException => ({
  position: 1,
  check: 'R-01',
  warehouseId: 'w',
  warehouseName: 'Gudang',
  skuId: 's',
  skuCode: 'KOPI',
  skuName: 'Kopi',
  locationCode: null,
  part: null,
  expected: '10.000000',
  actual: '12.500000',
  amountHidden: false,
  ...over,
});

const state = {
  quantityOnHand: '0.000000',
  quantityReserved: '0.000000',
  inventoryValue: '0.0000',
  averageCost: '0.00000000',
  lastCostLedgerId: null,
  locations: [],
};
const preview = (problem: RebuildPreview['problem']): RebuildPreview => ({
  before: state,
  after: state,
  changed: true,
  problem,
  locationCodes: { l1: 'RAK-A' },
});

it('setiap kode dan purpose server punya penjelasan; procedure ada di router', () => {
  const codes = new Set(domain('inventory/projection').match(/'R-\d\d'(?=: `)/g));
  assert.equal(codes.size, 9);
  assert.deepEqual(
    Object.keys(CHECK_LABEL).sort(),
    [...codes]
      .map((c) => c.slice(1, -1))
      .concat('R-11')
      .sort(),
  );
  const purposes = [
    ...domain('reconciliation/checks').matchAll(/\['([A-Z_]+)', (?:await|payment|')/g),
  ].map((m) => m[1] ?? '');
  assert.equal(purposes.length, 6);
  for (const p of purposes) assert.notEqual(purposeLabel(p), p, p);
  const router = readFileSync('../server/src/trpc/routers/inventory.ts', 'utf8');
  for (const path of Object.values(RECONCILIATION_PROCEDURES)) {
    const [, group = '', leaf = ''] = path.split('.');
    const body = router.slice(router.indexOf(`  ${group}: router({`));
    assert.match(body.slice(0, body.indexOf('\n  }),')), new RegExp(`\\b${leaf}: `), path);
  }
});

it('angka: qty, uang, tersembunyi, dan rujukan riwayat', () => {
  const e = exception({});
  assert.equal(amountText(e, e.actual), '12,5');
  assert.equal(amountText(exception({ check: 'R-05' }), '1000.5000'), 'Rp1.000,5');
  assert.equal(amountText(exception({ check: 'R-11', part: 'GRNI' }), '10.0000'), 'Rp10');
  assert.equal(amountText(exception({ amountHidden: true }), null), 'Disembunyikan');
  const history = exception({ check: 'R-08', part: 'COST_HISTORY' });
  assert.deepEqual(
    [amountText(history, '0'), amountText(history, '42')],
    ['Tidak ada', 'Baris 42'],
  );
});

it('jalan keluar: hitung ulang hanya untuk selisih saldo', () => {
  assert.equal(remedy(exception({})), 'REBUILD');
  assert.equal(remedy(exception({ check: 'R-06', part: 'RUNNING_VALUE' })), 'REBUILD');
  assert.equal(remedy(exception({ check: 'R-06', part: 'ROW' })), 'SUPPORT');
  assert.equal(remedy(exception({ check: 'R-07' })), 'SUPPORT');
  assert.equal(remedy(exception({ check: 'R-09', part: 'QUANTITY' })), 'SUPPORT');
  assert.equal(
    remedy(exception({ check: 'R-11', part: 'GRNI', warehouseId: null, skuId: null })),
    'SUPPORT',
  );
});

it('langkah koreksi §5.3', () => {
  const zero = { quantityShort: '0.000000', locations: [], valueShort: '0.0000' };
  assert.deepEqual(problemSteps(preview(null)), []);
  assert.equal(problemSteps(preview({ code: 'LEDGER_INCONSISTENT' })), null);
  const location = problemSteps(
    preview({
      ...zero,
      code: 'REBUILD_BELOW_ZERO',
      quantityShort: '2.000000',
      locations: [{ locationId: 'l1', quantityShort: '2.000000' }],
      quantityForValue: null,
    }),
  );
  assert.match(location?.[0] ?? '', /masuk 2 di lokasi RAK-A/);
  const value = problemSteps(
    preview({
      ...zero,
      code: 'REBUILD_BELOW_ZERO',
      valueShort: '800.0000',
      quantityForValue: '4.000000',
    }),
  );
  assert.equal(value?.length, 3);
  assert.match(value?.[0] ?? '', /masuk 4 .*Rp800/);
  assert.match(value?.[2] ?? '', /keluar 4/);
  assert.equal(
    problemSteps(preview({ ...zero, code: 'REBUILD_BELOW_ZERO', quantityForValue: null })),
    null,
    'tanpa average: hubungi dukungan',
  );
  assert.match(
    problemSteps(preview({ code: 'REBUILD_BELOW_RESERVED', quantityShort: '3.000000' }))?.[0] ?? '',
    /adjustment masuk 3/,
  );
  assert.equal(hasLeftoverValue({ ...state, inventoryValue: '5.0000' }), true);
  assert.equal(hasLeftoverValue(state), false);
  assert.equal(sameBalances(state, { ...state, lastCostLedgerId: '7' }), true);
  assert.equal(sameBalances(state, { ...state, quantityReserved: '1.000000' }), false);
});
