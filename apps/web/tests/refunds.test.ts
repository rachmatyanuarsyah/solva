/** Label dan langkah refund di layar (kontrak R1a 12 §7); web tidak mengimpor paket domain. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import {
  REFUND_STATUS_LABEL,
  refundNextStep,
  refundStatusText,
} from '../src/lib/contracts-refunds.js';

it('setiap status refund di domain punya label dan langkah', () => {
  const source = readFileSync('../../packages/domain/src/payment/refunds.ts', 'utf8');
  const block = /REFUND_STATUSES = \[([^\]]*)\]/.exec(source)?.[1] ?? '';
  const statuses = [...block.matchAll(/'(\w+)'/g)].map((m) => m[1] ?? '');
  assert.equal(statuses.length, 4);
  assert.deepEqual(Object.keys(REFUND_STATUS_LABEL).sort(), [...statuses].sort());
});

it('langkah berikutnya mengikuti status dan rekening', () => {
  const step = (status: 'REQUESTED' | 'APPROVED' | 'PAID' | 'FAILED', hasDestination: boolean) =>
    refundNextStep({ status, hasDestination });
  assert.equal(step('REQUESTED', false), 'Isi rekening customer');
  assert.equal(step('REQUESTED', true), 'Setujui');
  assert.equal(step('PAID', true), null);
  assert.equal(
    refundStatusText({ status: 'PAID', transferredOn: '2026-12-25' }),
    'dibayar 25 Des 2026',
  );
  assert.equal(refundStatusText({ status: 'FAILED', transferredOn: null }), 'transfer gagal');
});
