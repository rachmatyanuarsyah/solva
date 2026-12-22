/**
 * Penghapus cache HTML Redis (kontrak R1a 08 §5): SCAN bertahap + UNLINK, hanya kunci
 * `html:{storefrontId}:*`, storefrontId bukan UUID ditolak (tidak ada glob dari luar).
 */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { redisHtmlInvalidator } from '../dist/index.js';

const A = '0192f0a0-0000-7000-8000-000000000001';
const B = '0192f0a0-0000-7000-8000-000000000002';

function fakeRedis(keys, pageSize = 2) {
  const store = new Set(keys);
  const scans = [];
  let snapshot = [];
  return {
    store,
    scans,
    async scan(cursor, ...args) {
      const pattern = args[1];
      scans.push(pattern);
      const prefix = pattern.slice(0, -1);
      // Seperti SCAN Redis: kunci yang ada sepanjang iterasi tetap terkunjungi walau
      // kunci lain dihapus di tengah iterasi (snapshot saat cursor 0).
      if (cursor === '0') snapshot = [...store].filter((k) => k.startsWith(prefix)).sort();
      const matching = snapshot;
      const start = Number(cursor);
      const page = matching.slice(start, start + pageSize);
      const next = start + pageSize >= matching.length ? '0' : String(start + pageSize);
      return [next, page];
    },
    async unlink(...ks) {
      for (const k of ks) store.delete(k);
      return ks.length;
    },
  };
}

it('menghapus semua kunci storefront yang diminta saja, bertahap', async () => {
  const keys = [
    `html:${A}:a.test:/`,
    `html:${A}:a.test:/produk/x`,
    `html:${A}:alias.test:/kategori/y?page=2`,
    `html:${B}:b.test:/`,
    'lain:kunci',
  ];
  const redis = fakeRedis(keys);
  await redisHtmlInvalidator(redis, 2).invalidateStorefronts([A]);
  assert.deepEqual([...redis.store].sort(), [`html:${B}:b.test:/`, 'lain:kunci']);
  assert.ok(redis.scans.every((p) => p === `html:${A}:*`));
});

it('storefrontId bukan UUID ditolak sebelum menyentuh Redis', async () => {
  const redis = fakeRedis([`html:${A}:x`]);
  for (const bad of ['*', `${A}*`, 'html', `${A.toUpperCase()}`]) {
    await assert.rejects(redisHtmlInvalidator(redis).invalidateStorefronts([bad]));
  }
  assert.equal(redis.scans.length, 0);
  assert.equal(redis.store.size, 1);
});
