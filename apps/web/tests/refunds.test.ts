/** Label, langkah, dan teks refund (kontrak R1a 12 §7); web tidak mengimpor paket domain. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import {
  APPROVE_REFUSAL,
  REFUND_PROOF_LIMIT,
  REFUND_STALE_REASONS,
  REFUND_STATUS_LABEL,
  refundNextStep,
  refundStatusText,
} from '../src/lib/contracts-refunds.js';
import type { RefundStatus } from '../src/lib/contracts-refunds.js';

const domain = readFileSync('../../packages/domain/src/payment/refunds.ts', 'utf8');
const words = (text: string): string[] => [...text.matchAll(/'(\w+)'/g)].map((m) => m[1] ?? '');

it('setiap status refund di domain punya label dan langkah berikutnya', () => {
  const statuses = words(/REFUND_STATUSES = \[([^\]]*)\]/.exec(domain)?.[1] ?? '');
  assert.equal(statuses.length, 4);
  assert.deepEqual(Object.keys(REFUND_STATUS_LABEL).sort(), [...statuses].sort());
  const step = (status: RefundStatus, hasDestination = true): string | null =>
    refundNextStep({ status, hasDestination });
  assert.equal(step('REQUESTED', false), 'Isi rekening customer');
  assert.equal(step('REQUESTED'), 'Setujui');
  assert.equal(step('APPROVED'), 'Transfer dan tandai dibayar');
  assert.equal(step('FAILED'), 'Periksa rekening, setujui ulang');
  assert.equal(step('PAID'), null);
});

it('setiap alasan aksi ditolak di domain punya teks; alasan basi dikenal domain', () => {
  const union = /interface RefundActionState \{([\s\S]*?)\n\}/.exec(domain)?.[1] ?? '';
  const reasons = words(union).filter((r) => r !== 'STATE');
  assert.equal(reasons.length, 4);
  assert.deepEqual(Object.keys(APPROVE_REFUSAL).sort(), reasons.sort());
  assert.equal(REFUND_STALE_REASONS.size, 3);
  for (const r of REFUND_STALE_REASONS) assert.ok(domain.includes(`reason: '${String(r)}'`));
});

it('batas bukti sama dengan database', () => {
  const sql = readFileSync('../../packages/db/migrations/0024_refunds.sql', 'utf8');
  assert.ok(sql.includes(`IF n >= ${String(REFUND_PROOF_LIMIT)} THEN`));
});

it('teks status di detail pesanan', () => {
  assert.equal(
    refundStatusText({ status: 'PAID', transferredOn: '2026-12-25' }),
    'dibayar 25 Des 2026',
  );
  assert.equal(refundStatusText({ status: 'FAILED', transferredOn: null }), 'transfer gagal');
});
