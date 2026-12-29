/** SCR-033 tab Ekspor data — ukuran, sisa waktu, dan alasan gagal (kontrak R1a `16` §5, §6). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { failureText, formatBytes, timeLeft } from '../src/lib/contracts-export.js';

describe('Ekspor data', () => {
  it('ukuran berkas', () => {
    assert.deepEqual([0, 999, 1000, 1_536_000, 2_147_483_648].map(formatBytes), [
      '0 B',
      '999 B',
      '1 KB',
      '1,5 MB',
      '2,1 GB',
    ]);
  });

  it('sisa waktu dibulatkan ke bawah', () => {
    const now = Date.parse('2026-12-29T00:00:00Z');
    assert.equal(timeLeft('2026-12-29T23:59:59Z', now), '23 jam lagi');
    assert.equal(timeLeft('2026-12-29T00:59:59Z', now), '59 menit lagi');
    assert.equal(timeLeft('2026-12-29T00:00:30Z', now), 'kurang dari 1 menit lagi');
    assert.equal(timeLeft('2026-12-28T00:00:00Z', now), 'kurang dari 1 menit lagi');
  });

  it('setiap kode gagal punya penjelasan', () => {
    for (const code of ['PERMISSION_REVOKED', 'TOO_LARGE', 'TIMEOUT', 'STORAGE_NOT_CONFIGURED'])
      assert.notEqual(failureText(code), failureText('INTERNAL'));
  });
});
