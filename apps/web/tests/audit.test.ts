/** SCR-033 — rentang bawaan, laporan bulanan, dan keterangan rincian (kontrak R1a `16` §3, §6). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  detailNote,
  lastWeek,
  previousMonth,
  rangeError,
  sentence,
  type AuditItem,
} from '../src/lib/contracts-audit.js';

const item: AuditItem = {
  id: 'a',
  at: '2026-12-28T00:00:00Z',
  actorType: 'USER',
  actorName: 'Fina',
  categoryLabel: 'Refund',
  action: 'refund.approved',
  actionLabel: 'menyetujui refund',
  resourceId: '01a2bc31-741d-7001-a54a-34fd6fce810a',
  resourceNumber: null,
  orderNumber: null,
  companyName: 'Toko A',
  flags: [],
  detailVisible: true,
  costHidden: false,
  fields: [{ key: 'status', label: 'Status', before: null, after: 'Disetujui' }],
};

describe('audit log', () => {
  it('rentang bawaan 7 hari dan bulan lalu, juga di pergantian tahun', () => {
    assert.deepEqual(lastWeek('2027-01-03'), { from: '2026-12-28', to: '2027-01-03' });
    assert.deepEqual(previousMonth('2027-01-03'), { from: '2026-12-01', to: '2026-12-31' });
    assert.deepEqual(previousMonth('2028-03-31'), { from: '2028-02-01', to: '2028-02-29' });
  });

  it('rentang yang tidak sah ditahan di layar', () => {
    assert.equal(rangeError('2026-01-01', '2027-01-01'), null);
    assert.match(rangeError('2026-01-01', '2027-01-02') ?? '', /366/);
    assert.match(rangeError('', '2027-01-02') ?? '', /Isi/);
    assert.match(rangeError('2027-01-02', '2027-01-01') ?? '', /sebelum/);
  });

  it('nomor dokumen, potongan id, dan alasan rincian disembunyikan', () => {
    assert.equal(sentence(item), 'Fina menyetujui refund …6fce810a');
    assert.equal(
      sentence({ ...item, orderNumber: 'SO-2026-000123' }),
      'Fina menyetujui refund untuk SO-2026-000123',
    );
    assert.equal(sentence({ ...item, resourceNumber: 'SO-1' }), 'Fina menyetujui refund SO-1');
    assert.equal(detailNote(item), null);
    assert.match(detailNote({ ...item, detailVisible: false }) ?? '', /izin membaca/);
    assert.match(detailNote({ ...item, costHidden: true }) ?? '', /harga pokok/);
    assert.match(detailNote({ ...item, fields: [] }) ?? '', /Tidak ada rincian/);
  });
});
