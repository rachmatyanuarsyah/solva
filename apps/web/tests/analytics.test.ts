/** SCR-035 — isian tujuan analytics (kontrak R1a `17` §2.1). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  choiceText,
  deliveryErrorText,
  destinationInputs,
  draftOf,
  noticeText,
  share,
  skippedText,
  sourceRows,
} from '../src/lib/contracts-analytics.js';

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

it('S11: sumber kunjungan hanya menampilkan yang terisi', () => {
  assert.deepEqual(
    sourceRows({
      utmSource: 'ig',
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
      landingPath: '/produk/kopi',
      referrer: null,
    }),
    [
      ['Sumber (utm_source)', 'ig'],
      ['Halaman pertama', '/produk/kopi'],
    ],
  );
});

it('S11: pilihan dan teks bukti persetujuan terbaca', () => {
  assert.equal(
    choiceText({ analytics: true, marketing: true }),
    'menyetujui Analytics dan Pemasaran',
  );
  assert.equal(choiceText({ analytics: false, marketing: true }), 'menyetujui Pemasaran');
  assert.equal(choiceText({ analytics: false, marketing: false }), 'menolak semua');
  const body = JSON.stringify({
    title: 'Privasi Anda',
    intro: 'Pembuka.',
    necessary: { label: 'Diperlukan', purpose: 'Selalu.' },
    categories: [
      { key: 'analytics', label: 'Analytics', purpose: 'Ukur.', recipients: ['A', 'B'] },
    ],
    change: 'Dapat diubah.',
    privacyPolicyUrl: 'https://toko.example/privasi',
  });
  assert.deepEqual(noticeText(body), [
    'Privasi Anda',
    'Pembuka.',
    'Diperlukan: Selalu.',
    'Analytics: Ukur. Penerima: A, B.',
    'Dapat diubah.',
    'Kebijakan privasi: https://toko.example/privasi',
  ]);
  assert.deepEqual(noticeText('bukan json'), ['bukan json']);
});

it('S11: alasan dilewati dan kode galat pengiriman terbaca', () => {
  assert.equal(skippedText({}), '0');
  assert.equal(
    skippedText({ WITHDRAWN: 2, NO_CONSENT: 1200 }),
    '1.202: 1.200 tidak disetujui customer, 2 persetujuan ditarik',
  );
  assert.match(deliveryErrorText('META_190'), /^Token ditolak platform; isi ulang \(META_190\)/);
  assert.match(deliveryErrorText('TIKTOK_40105'), /^Token ditolak/);
  assert.match(deliveryErrorText('HTTP_503'), /^Platform sedang bermasalah/);
  assert.match(deliveryErrorText('META_100'), /^Ditolak platform/);
  assert.match(deliveryErrorText('META_100_33'), /^Pixel ID tidak ditemukan/);
  assert.match(deliveryErrorText('MAYBE_RECEIVED'), /^Mungkin sudah diterima/);
});
