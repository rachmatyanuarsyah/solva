/** S11 — teks consent dan secret integrasi (kontrak docs/contracts/r1a/17-kontrak-analytics.md). */
/* global Buffer */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  NOTICE_TEXT_VERSION,
  buildNotice,
  normalizePolicyUrl,
  openIntegrationSecret,
  parseIntegrationSecretKey,
  readAnalyticsConfig,
  recipientsFor,
  sealIntegrationSecret,
} from '../../dist/index.js';

const URL = 'https://toko.example/privasi';

describe('S11 teks consent', () => {
  it('teks berubah → NOTICE_TEXT_VERSION wajib naik, lalu perbarui hash di sini', () => {
    assert.equal(NOTICE_TEXT_VERSION, 1);
    assert.equal(
      buildNotice(['GA4', 'META', 'TIKTOK'], URL).hash,
      '7da379c6a7b962cf80b39f257f5c2c51f1390f8d8bf9c9af76cb86a1bd3f2840',
    );
  });

  it('kategori tanpa tujuan aktif tidak ditampilkan; penerima disebut', () => {
    const keys = (active) =>
      buildNotice(active, URL).notice.categories.map((c) => [c.key, c.recipients.length]);
    assert.deepEqual(keys(['META']), [['marketing', 1]]);
    assert.deepEqual(keys(['GA4']), [
      ['analytics', 1],
      ['marketing', 1],
    ]);
    assert.deepEqual(keys(['GA4', 'META', 'TIKTOK']), [
      ['analytics', 1],
      ['marketing', 3],
    ]);
  });

  it('hash email dan telepon disebut hanya bila Meta atau TikTok menerimanya', () => {
    const says = (active) => buildNotice(active, URL).body.includes('hash');
    assert.deepEqual([['GA4'], ['META'], ['GA4', 'TIKTOK']].map(says), [false, true, true]);
  });

  it('penerima hanya dari kategori yang disetujui', () => {
    const all = ['GA4', 'META', 'TIKTOK'];
    assert.deepEqual(recipientsFor({ analytics: true, marketing: false }, all), ['GA4']);
    assert.deepEqual(recipientsFor({ analytics: false, marketing: true }, all), all);
    assert.deepEqual(recipientsFor({ analytics: false, marketing: false }, all), []);
    assert.deepEqual(recipientsFor({ analytics: true, marketing: true }, ['META']), ['META']);
  });

  it('URL kebijakan privasi', () => {
    assert.equal(normalizePolicyUrl(' https://Toko.example/privasi '), URL);
    for (const bad of [
      'http://toko.example/',
      'javascript:alert(1)',
      'https://a:b@toko.example/',
      'https://localhost/',
      'toko.example',
      '',
      null,
      `https://toko.example/${'a'.repeat(500)}`,
    ])
      assert.equal(normalizePolicyUrl(bad), null, String(bad));
  });
});

describe('S11 secret integrasi [K]', () => {
  const owner = { tenantId: 't', companyId: 'c', storefrontId: 's', destination: 'META' };

  it('hanya terbuka untuk pemilik dan kunci yang sama', () => {
    const key = randomBytes(32);
    const sealed = sealIntegrationSecret(key, owner, 'token-rahasia');
    assert.equal(openIntegrationSecret(key, owner, sealed), 'token-rahasia');
    assert.equal(sealed.ciphertext.includes(Buffer.from('token')), false);
    for (const field of Object.keys(owner))
      assert.equal(openIntegrationSecret(key, { ...owner, [field]: 'x' }, sealed), null, field);
    assert.equal(openIntegrationSecret(randomBytes(32), owner, sealed), null);
    assert.equal(openIntegrationSecret(key, owner, { ...sealed, keyVersion: 2 }), null);
  });

  it('kunci salah bentuk menggagalkan start; kosong tidak', () => {
    assert.equal(parseIntegrationSecretKey('  '), undefined);
    assert.throws(() => parseIntegrationSecretKey('pendek'), /INTEGRATION_SECRET_KEY/);
    assert.deepEqual(readAnalyticsConfig({}, null), { environment: 'development' });
    assert.equal(
      readAnalyticsConfig(
        { INTEGRATION_SECRET_KEY: randomBytes(32).toString('base64') },
        'production',
      ).secretKey?.length,
      32,
    );
  });
});
