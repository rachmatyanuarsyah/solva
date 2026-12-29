/** SCR-035 — isian tujuan analytics (kontrak R1a `17` §2.1). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { destinationInputs, draftOf, share } from '../src/lib/contracts-analytics.js';

const blank = draftOf(undefined);
const META = {
  destination: 'META',
  publicId: '1234567890',
  secretSetAt: '2026-12-29T00:00:00Z',
  secretUsable: true,
  testEventCode: null,
  browserEnabled: true,
  serverEnabled: true,
} as const;

describe('Analytics', () => {
  it('tujuan yang tidak diisi tidak dikirim; yang diisi sebagian dikirim supaya divalidasi', () => {
    assert.deepEqual(destinationInputs([], { GA4: blank, META: blank, TIKTOK: blank }), []);
    const partial = destinationInputs([], {
      GA4: { ...blank, browserEnabled: true },
      META: blank,
      TIKTOK: blank,
    });
    assert.deepEqual(
      partial.map((d) => [d['destination'], d['publicId']]),
      [['GA4', '']],
    );
  });

  it('token kosong tidak pernah menghapus token lama', () => {
    const send = (change: object) =>
      destinationInputs([META], {
        GA4: blank,
        META: { ...draftOf(META), ...change },
        TIKTOK: blank,
      })[0] as Record<string, unknown>;
    assert.equal('secret' in send({}), false);
    assert.equal('clearSecret' in send({}), false);
    assert.equal(send({ clearSecret: true })['clearSecret'], true);
    const both = send({ clearSecret: true, secret: ' token-baru ' });
    assert.deepEqual([both['secret'], 'clearSecret' in both], ['token-baru', false]);
  });

  it('persentase persetujuan', () => {
    assert.equal(share(3, 12), '3 dari 12 (25%)');
    assert.equal(share(0, 0), 'Belum ada');
  });
});
