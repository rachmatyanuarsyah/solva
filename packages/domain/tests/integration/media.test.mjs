/**
 * Gambar produk dan rendition — kontrak R1a `20` §2, AT-MED-01…03.
 *
 * PostgreSQL nyata, storage memori, pengolah gambar tiruan (pengolah asli diuji di apps/worker).
 */
/* global process, Buffer */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  MemoryPublicMediaStore,
  UnreadableImageError,
  activateProduct,
  attachProductMedia,
  createProduct,
  createSku,
  createUom,
  describeCartSkus,
  findPublicProductBySlug,
  listProductMedia,
  listPublicProducts,
  readImageHeader,
  removeProductMedia,
  renditionWidths,
  reorderProductMedia,
  runMediaProcessingJob,
  takedownMedia,
  updateProductMedia,
  uploadMedia,
  withResolvedContext,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

const ALL = [
  'catalog.read@COMPANY',
  'catalog.manage@COMPANY',
  'catalog.media.manage@COMPANY',
  'cms.manage@COMPANY',
];

let admin;
let pool;
let A1;
let A2;
let B1;
const store = new MemoryObjectStore(true);
const publicStore = new MemoryPublicMediaStore();

const key = () => randomUUID();

function call(company, permissions = ALL) {
  return {
    pool,
    store,
    ctx: {
      correlationId: randomUUID(),
      audience: 'STAFF',
      userId: randomUUID(),
      tenantId: company.tenantId,
      companyId: company.companyId,
      storefrontId: null,
      customerAccountId: null,
      permissions: new Set(permissions),
      platformRoles: new Set(),
      mfaSatisfied: true,
    },
  };
}

// --- Berkas gambar minimal: hanya header yang dibaca api ------------------------------
function png(width, height, { animated = false, salt = 0 } = {}) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(animated ? [chunk('acTL', Buffer.alloc(8))] : []),
    chunk('IDAT', Buffer.from([salt, 1, 2, 3])),
  ]);
}

function jpeg(width, height) {
  const sof = Buffer.from([0xff, 0xc2, 0x00, 0x0b, 0x08, 0, 0, 0, 0, 0x01, 0x01, 0x11, 0x00]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]),
    sof,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function webpExtended(width, height, flags = 0) {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(22, 4);
  b.write('WEBPVP8X', 8, 'latin1');
  b.writeUInt32LE(10, 16);
  b[20] = flags;
  b.writeUIntLE(width - 1, 24, 3);
  b.writeUIntLE(height - 1, 27, 3);
  return b;
}

const upload = (company, bytes, extra = {}) =>
  uploadMedia(call(company, extra.permissions), {
    purpose: extra.purpose ?? 'PRODUCT',
    idempotencyKey: extra.idempotencyKey ?? key(),
    readBody: async () => bytes,
  });

const render = async () => {
  const out = [];
  for (const width of renditionWidths(800)) {
    for (const format of ['webp', 'avif']) {
      out.push({ format, width, height: width, bytes: Buffer.from(`${format}-${width}`) });
    }
  }
  return out;
};

const runOnce = (overrides = {}) =>
  runMediaProcessingJob(pool, { privateStore: store, publicStore, render, ...overrides });
// Satu putaran mengolah satu asset per company; diulang sampai tidak ada yang diklaim.
const process_ = async (overrides = {}) => {
  for (let i = 0; i < 20; i += 1) await runOnce(overrides);
};

const assetRow = async (id) =>
  (
    await admin.query(
      `SELECT status, failure_reason, attempts, object_key FROM media_assets WHERE id = $1`,
      [id],
    )
  ).rows[0];

const expireLease = (id) =>
  admin.query(`UPDATE media_assets SET claimed_until = now() - interval '1 second' WHERE id = $1`, [
    id,
  ]);

async function makeProduct(company) {
  const c = call(company);
  const uom = await createUom(c, {
    code: `U${randomUUID().slice(0, 6).toUpperCase()}`,
    name: 'pcs',
    idempotencyKey: key(),
  });
  const name = `Kopi ${randomUUID().slice(0, 8)}`;
  const product = await createProduct(c, { name, idempotencyKey: key() });
  const sku = await createSku(c, {
    productId: product.id,
    skuCode: `SKU-${randomUUID().slice(0, 8).toUpperCase()}`,
    name: '250 g',
    baseUomId: uom.id,
    basePrice: '15000',
    idempotencyKey: key(),
  });
  await activateProduct(c, { productId: product.id, idempotencyKey: key() });
  return { product, sku };
}

const publicMedia = async (company, slug) => {
  const found = await withResolvedContext(pool, call(company).ctx, (tx) =>
    findPublicProductBySlug(tx, { channelId: company.webChannelId, at: new Date(), slug }),
  );
  assert.equal(found.kind, 'SELLABLE');
  return found.product.media;
};

/** Gambar utama di kartu produk dan di baris keranjang. */
const thumbnails = (company, productId, skuId) =>
  withResolvedContext(pool, call(company).ctx, async (tx) => {
    const at = { channelId: company.webChannelId, at: new Date() };
    const page = await listPublicProducts(tx, { ...at, sort: 'terbaru', offset: 0, limit: 50 });
    const [cart] = await describeCartSkus(tx, { ...at, skuIds: [skuId] });
    return { card: page.items.find((p) => p.id === productId).image, cart: cart.image };
  });

async function makeCompany(tenantId) {
  const companyId = randomUUID();
  const channelId = randomUUID();
  await admin.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $1)`,
    [companyId, tenantId, `PT MED ${companyId.slice(0, 8)}`],
  );
  await admin.query(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'WEBSITE', 'Website', $3)`,
    [channelId, tenantId, companyId],
  );
  return { tenantId, companyId, webChannelId: channelId };
}

async function makeTenant() {
  const tenantId = randomUUID();
  const { rows } = await admin.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, $2, 'IT') RETURNING id`,
    [randomUUID(), `MED_${tenantId.slice(0, 8)}`],
  );
  await admin.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, 'IT', $3, 'ACTIVE')`,
    [tenantId, `med-${tenantId.slice(0, 8)}`, rows[0].id],
  );
  return tenantId;
}

const rejects = (promise, code, reason) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.code, code, err.message);
    if (reason !== undefined) assert.equal(err.details.reason, reason);
    return true;
  });

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
  pool = new Pool({ connectionString: APP_URL, max: 8 });
  const tenantA = await makeTenant();
  A1 = await makeCompany(tenantA);
  A2 = await makeCompany(tenantA);
  B1 = await makeCompany(await makeTenant());
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('S2d media', () => {
  it('AT-MED-01: tipe dan dimensi dibaca dari byte; animasi dan format lain ditolak', () => {
    assert.deepEqual(readImageHeader(png(10, 20)), {
      contentType: 'image/png',
      width: 10,
      height: 20,
    });
    assert.deepEqual(readImageHeader(jpeg(640, 480)), {
      contentType: 'image/jpeg',
      width: 640,
      height: 480,
    });
    assert.deepEqual(readImageHeader(webpExtended(300, 200)), {
      contentType: 'image/webp',
      width: 300,
      height: 200,
    });
    assert.equal(readImageHeader(png(10, 20, { animated: true })), null);
    assert.equal(readImageHeader(webpExtended(300, 200, 0x02)), null);
    assert.equal(readImageHeader(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
    assert.equal(readImageHeader(Buffer.from('GIF89a\x01\x00\x01\x00')), null);
    assert.equal(readImageHeader(jpeg(640, 480).subarray(0, 10)), null);
    assert.deepEqual(renditionWidths(2000), [320, 640, 960, 1280, 1920]);
    assert.deepEqual(renditionWidths(700), [320, 640]);
    assert.deepEqual(renditionWidths(200), [200]);
  });

  it('AT-MED-01: ukuran, piksel, tujuan, dan izin diperiksa; yang ditolak tidak tersimpan', async () => {
    const before_ = store.objects.size;
    await rejects(upload(A1, Buffer.alloc(0)), 'VALIDATION_FAILED', 'FILE_SIZE');
    await rejects(upload(A1, Buffer.alloc(5 * 1024 * 1024 + 1)), 'VALIDATION_FAILED', 'FILE_SIZE');
    await rejects(upload(A1, Buffer.from('%PDF-1.7')), 'VALIDATION_FAILED', 'FILE_TYPE');
    await rejects(upload(A1, png(6000, 4001)), 'VALIDATION_FAILED', 'PIXELS');
    await rejects(upload(A1, png(1000, 16_384)), 'VALIDATION_FAILED', 'PIXELS');
    await rejects(upload(A1, png(1, 1), { purpose: 'LAIN' }), 'VALIDATION_FAILED', 'PURPOSE');
    await rejects(
      upload(A1, png(1, 1), { permissions: ['catalog.read@COMPANY', 'cms.manage@COMPANY'] }),
      'FORBIDDEN',
    );
    await rejects(
      upload(A1, png(1, 1), { purpose: 'CONTENT', permissions: ['catalog.media.manage@COMPANY'] }),
      'FORBIDDEN',
    );
    assert.equal(store.objects.size, before_);
  });

  it('AT-MED-01: berkas identik tidak disimpan dua kali, juga saat bersamaan; per company', async () => {
    const bytes = png(800, 800, { salt: 1 });
    const before_ = store.objects.size;
    const results = await Promise.all(Array.from({ length: 4 }, () => upload(A1, bytes)));
    assert.equal(new Set(results.map((r) => r.mediaAssetId)).size, 1);
    assert.equal(store.objects.size, before_ + 1);
    assert.equal((await upload(A1, bytes)).mediaAssetId, results[0].mediaAssetId);
    const other = await upload(A2, bytes);
    assert.notEqual(other.mediaAssetId, results[0].mediaAssetId);
    const row = await assetRow(results[0].mediaAssetId);
    assert.ok(row.object_key.startsWith(`media-originals/${A1.tenantId}/${A1.companyId}/`));

    const idempotencyKey = key();
    const first = await upload(A1, png(5, 5), { idempotencyKey });
    assert.deepEqual(await upload(A1, png(5, 5), { idempotencyKey }), first);
    await rejects(upload(A1, png(6, 6), { idempotencyKey }), 'IDEMPOTENCY_CONFLICT');
  });

  it('AT-MED-01: gambar tidak dapat dikaitkan lintas company, tenant, atau tujuan', async () => {
    const { product } = await makeProduct(A1);
    const attach = (company, mediaAssetId) =>
      attachProductMedia(call(company), {
        productId: product.id,
        mediaAssetId,
        idempotencyKey: key(),
      });
    const foreignCompany = await upload(A2, png(9, 9, { salt: 2 }));
    const foreignTenant = await upload(B1, png(9, 9, { salt: 3 }));
    const content = await upload(A1, png(9, 9, { salt: 4 }), { purpose: 'CONTENT' });
    await rejects(attach(A1, foreignCompany.mediaAssetId), 'NOT_FOUND');
    await rejects(attach(A1, foreignTenant.mediaAssetId), 'NOT_FOUND');
    await rejects(attach(A1, content.mediaAssetId), 'NOT_FOUND');
    await rejects(attach(A2, foreignCompany.mediaAssetId), 'NOT_FOUND');
    await rejects(listProductMedia(call(A1, []), { productId: product.id }), 'FORBIDDEN');
    assert.deepEqual(await listProductMedia(call(A2), { productId: product.id }), []);
  });

  it('AT-MED-02: klaim menghitung percobaan; tiga kali gagal → FAILED; berkas rusak langsung FAILED', async () => {
    await process_();
    const broken = await upload(A1, png(11, 11));
    const flaky = await upload(A1, png(12, 12));
    const originals = new Map(
      await Promise.all(
        [broken, flaky].map(async (a) => [(await assetRow(a.mediaAssetId)).object_key, a]),
      ),
    );
    let calls = 0;
    const failing = async (bytes) => {
      calls += 1;
      if (bytes.equals(png(11, 11))) throw new UnreadableImageError('rusak');
      throw new Error('kehabisan memori');
    };
    assert.equal(originals.size, 2);
    await process_({ render: failing });
    assert.equal(calls, 2);
    assert.deepEqual(
      [
        (await assetRow(broken.mediaAssetId)).failure_reason,
        (await assetRow(flaky.mediaAssetId)).status,
      ],
      ['UNREADABLE', 'PENDING'],
    );
    // Klaim yang belum habis tidak diambil lagi.
    await process_({ render: failing });
    assert.equal(calls, 2);
    for (let i = 0; i < 3; i += 1) {
      await expireLease(flaky.mediaAssetId);
      await process_({ render: failing });
    }
    const row = await assetRow(flaky.mediaAssetId);
    assert.deepEqual(
      [row.status, row.failure_reason, row.attempts],
      ['FAILED', 'PROCESSING_FAILED', 3],
    );
    assert.equal(calls, 4);
    // Berkas yang gagal boleh diunggah lagi.
    assert.notEqual((await upload(A1, png(12, 12))).mediaAssetId, flaky.mediaAssetId);
  });

  it('AT-MED-02: dua worker bersamaan mengolah sekali; kunci publik tanpa tenant', async () => {
    await process_();
    const asset = await upload(A1, png(800, 800, { salt: 5 }));
    let calls = 0;
    const slow = async () => {
      calls += 1;
      await new Promise((r) => globalThis.setTimeout(r, 100));
      return render();
    };
    await Promise.all([process_({ render: slow }), process_({ render: slow })]);
    assert.equal(calls, 1);
    assert.equal((await assetRow(asset.mediaAssetId)).status, 'READY');
    const { rows } = await admin.query(
      `SELECT object_key FROM media_renditions WHERE asset_id = $1 ORDER BY object_key`,
      [asset.mediaAssetId],
    );
    assert.deepEqual(
      rows.map((r) => r.object_key),
      ['320.avif', '320.webp', '640.avif', '640.webp'].map(
        (f) => `media/${asset.mediaAssetId}/${f}`,
      ),
    );
    for (const r of rows) assert.ok(publicStore.objects.has(r.object_key));
    const { rows: events } = await admin.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE event_type = 'media.ready' AND aggregate_id = $1`,
      [asset.mediaAssetId],
    );
    assert.equal(events[0].n, 1);
  });

  it('AT-MED-03: storefront hanya menampilkan yang READY; urutan, alt, lepas, dan cabut', async () => {
    await process_();
    const { product, sku } = await makeProduct(A1);
    const c = () => call(A1);
    const first = await upload(A1, png(800, 800, { salt: 6 }));
    const second = await upload(A1, png(800, 800, { salt: 7 }));
    const m1 = await attachProductMedia(c(), {
      productId: product.id,
      mediaAssetId: first.mediaAssetId,
      idempotencyKey: key(),
    });
    await rejects(
      attachProductMedia(c(), {
        productId: product.id,
        mediaAssetId: first.mediaAssetId,
        idempotencyKey: key(),
      }),
      'CONFLICT',
    );
    assert.deepEqual(await publicMedia(A1, product.slug), []);
    assert.deepEqual(await thumbnails(A1, product.id, sku.id), { card: null, cart: null });
    let items = await listProductMedia(c(), { productId: product.id });
    assert.deepEqual(
      [items[0].status, items[0].previewKey, items[0].altText],
      ['PENDING', null, product.name],
    );

    await process_();
    const m2 = await attachProductMedia(c(), {
      productId: product.id,
      skuId: sku.id,
      mediaAssetId: second.mediaAssetId,
      idempotencyKey: key(),
    });
    items = await listProductMedia(c(), { productId: product.id });
    assert.equal(items[0].previewKey, `media/${first.mediaAssetId}/320.webp`);
    assert.equal(items[1].altText, `${product.name} 250 g`);

    await rejects(
      reorderProductMedia(c(), { productId: product.id, mediaIds: [m2.id], idempotencyKey: key() }),
      'CONFLICT',
    );
    await reorderProductMedia(c(), {
      productId: product.id,
      mediaIds: [m2.id, m1.id],
      idempotencyKey: key(),
    });
    await updateProductMedia(c(), {
      mediaId: m2.id,
      altText: 'Kemasan depan',
      idempotencyKey: key(),
    });
    assert.deepEqual(
      (await publicMedia(A1, product.slug)).map((m) => [m.objectKey, m.altText]),
      [
        [`media/${second.mediaAssetId}/640.webp`, 'Kemasan depan'],
        [`media/${first.mediaAssetId}/640.webp`, product.name],
      ],
    );
    assert.deepEqual(
      (await publicMedia(A1, product.slug))[1].renditions.map((r) => [r.format, r.width]),
      [
        ['avif', 320],
        ['avif', 640],
        ['webp', 320],
        ['webp', 640],
      ],
    );
    const thumbs = await thumbnails(A1, product.id, sku.id);
    assert.equal(thumbs.card.renditions.length, 4);
    assert.equal(thumbs.cart.renditions.length, 4);
    // Gambar pertama dalam urutan belum diolah: kartu dan keranjang memakai yang READY.
    const pending = await attachProductMedia(c(), {
      productId: product.id,
      mediaAssetId: (await upload(A1, png(800, 800, { salt: 8 }))).mediaAssetId,
      idempotencyKey: key(),
    });
    await reorderProductMedia(c(), {
      productId: product.id,
      mediaIds: [pending.id, m2.id, m1.id],
      idempotencyKey: key(),
    });
    const shown = await thumbnails(A1, product.id, sku.id);
    assert.equal(shown.card.objectKey, `media/${second.mediaAssetId}/640.webp`);
    assert.equal(shown.cart.objectKey, `media/${second.mediaAssetId}/640.webp`);
    assert.equal((await publicMedia(A1, product.slug)).length, 2);
    await removeProductMedia(c(), { mediaId: pending.id, idempotencyKey: key() });
    await rejects(
      removeProductMedia(call(A2), { mediaId: m1.id, idempotencyKey: key() }),
      'NOT_FOUND',
    );
    await removeProductMedia(c(), { mediaId: m1.id, idempotencyKey: key() });
    assert.equal((await publicMedia(A1, product.slug)).length, 1);

    await assert.rejects(
      takedownMedia(pool, { privateStore: store, publicStore }, A2, second.mediaAssetId),
      /tidak ditemukan/,
    );
    const original = (await assetRow(second.mediaAssetId)).object_key;
    // Salinan berkas yang sama untuk konten ikut dicabut.
    const copy = await upload(A1, png(800, 800, { salt: 7 }), { purpose: 'CONTENT' });
    await process_();
    const mine = (id) => [...publicStore.objects.keys()].filter((k) => k.includes(id));
    assert.equal(mine(copy.mediaAssetId).length, 4);
    const { purgeKeys } = await takedownMedia(pool, { publicStore }, A1, second.mediaAssetId);
    assert.ok(purgeKeys.includes(`media/${second.mediaAssetId}/640.webp`));
    assert.deepEqual(mine(second.mediaAssetId), []);
    assert.deepEqual(mine(copy.mediaAssetId), []);
    assert.ok(store.objects.has(original));
    assert.deepEqual(await publicMedia(A1, product.slug), []);
    assert.equal((await listProductMedia(c(), { productId: product.id }))[0].takenDown, true);
    const objects = store.objects.size;
    for (const purpose of ['PRODUCT', 'CONTENT']) {
      await rejects(
        upload(A1, png(800, 800, { salt: 7 }), { purpose }),
        'VALIDATION_FAILED',
        'TAKEDOWN',
      );
    }
    assert.equal(store.objects.size, objects);
  });

  it('AT-MED-03: pencabutan selagi diolah tidak meninggalkan berkas publik', async () => {
    await process_();
    await process_();
    const asset = await upload(A1, png(800, 800, { salt: 9 }));
    await process_({
      render: async () => {
        await takedownMedia(pool, { publicStore }, A1, asset.mediaAssetId);
        return render();
      },
    });
    assert.equal((await assetRow(asset.mediaAssetId)).status, 'FAILED');
    assert.deepEqual(
      [...publicStore.objects.keys()].filter((k) => k.includes(asset.mediaAssetId)),
      [],
    );
  });
});
