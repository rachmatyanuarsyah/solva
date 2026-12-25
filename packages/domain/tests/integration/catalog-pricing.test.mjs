/**
 * R1a-03 — handler katalog & pricing terhadap PostgreSQL nyata.
 *
 * Handler dijalankan lewat koneksi `app_rw` (NOSUPERUSER, NOBYPASSRLS), jadi
 * RLS benar-benar berlaku. Fixture tenant/company/channel ditulis lewat
 * koneksi admin karena hak tulis `tenants` dicabut dari role aplikasi.
 *
 * Kontrak: docs/contracts/r1a/02-kontrak-trpc-katalog-pricing.md §6.
 *   AT-PRC-04  Prioritas resolusi: channel > default > base_price; tanpa ketiganya NO_PRICE.
 *   AT-PRC-05  Resolusi memakai `at`; batas effective_until eksklusif.
 *   AT-PRC-06  Aktivasi list baru mengarsipkan list lama; aktivasi paralel tidak
 *              pernah menghasilkan dua ACTIVE.
 *   AT-PRC-07  Ubah harga list ACTIVE: item lama ditutup, item baru disisipkan;
 *              harga mundur ditolak.
 *   AT-CAT-07  SKU INACTIVE / produk tidak ACTIVE tidak dapat dijual.
 *   AT-CAT-08  Aktivasi produk tanpa SKU ACTIVE ditolak.
 *   AT-CAT-09  Isolasi company dan permission di level handler.
 *   AT-CAT-10  Idempotency: replay, konflik payload, 10 panggilan paralel.
 *   AT-CAT-11  Tepat satu event outbox per mutation; nol event bila gagal.
 *   INV-C3/C5  Slug produk aktif dapat diubah sejak S2a (redirect + event); siklus kategori ditolak.
 *
 * PostgreSQL nyata, data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva_it \
 *   APP_DATABASE_URL=postgres://app_rw:app_rw@127.0.0.1:5432/solva_it \
 *     pnpm --filter @solva/domain test:catalog
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  activatePriceList,
  activateProduct,
  archivePriceList,
  createBrand,
  createCategory,
  createPriceList,
  createProduct,
  createSku,
  createUom,
  getPriceList,
  getProduct,
  listProducts,
  moveCategory,
  resolvePrices,
  setPriceListItems,
  listUomConversions,
  setUomConversion,
  updateProduct,
  updateSku,
  archiveProduct,
  resolvePricesInTx,
  withResolvedContext,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

const MANAGE = [
  'catalog.read@COMPANY',
  'catalog.manage@COMPANY',
  'pricing.read@COMPANY',
  'pricing.manage@COMPANY',
];

let admin;
let pool;
const tenants = [];
let A1; // { tenantId, companyId, webChannelId }
let A2;

async function makeCompanyFixture(tenantId) {
  const companyId = randomUUID();
  const channelId = randomUUID();
  await admin.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $1)`,
    [companyId, tenantId, `PT IT ${companyId.slice(0, 8)}`],
  );
  await admin.query(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'WEBSITE', 'Website', $3)`,
    [channelId, tenantId, companyId],
  );
  return { tenantId, companyId, webChannelId: channelId };
}

function call(company, permissions = MANAGE, userId = randomUUID()) {
  return {
    pool,
    ctx: {
      correlationId: randomUUID(),
      audience: 'STAFF',
      userId,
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

const key = () => randomUUID();

async function rejectsCode(promise, code, message) {
  await assert.rejects(promise, (err) => {
    assert.equal(
      err.code,
      code,
      `${message}: kode ${code} diharapkan, dapat ${err.code} (${err.message})`,
    );
    return true;
  });
}

/** Produk ACTIVE dengan satu SKU ACTIVE. */
async function activeSku(company, code, basePrice = null) {
  const c = call(company);
  const uom = await createUom(c, {
    code: `U${code
      .slice(-6)
      .replace(/[^A-Z0-9]/gi, '')
      .toUpperCase()}`,
    name: 'pcs',
    idempotencyKey: key(),
  });
  const product = await createProduct(c, { name: `Produk ${code}`, idempotencyKey: key() });
  const sku = await createSku(c, {
    productId: product.id,
    skuCode: code,
    name: code,
    baseUomId: uom.id,
    basePrice,
    idempotencyKey: key(),
  });
  await activateProduct(c, { productId: product.id, idempotencyKey: key() });
  return { product, sku, uom };
}

async function outboxCount(tenantId, eventType) {
  const { rows } = await admin.query(
    `SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`,
    [tenantId, eventType],
  );
  return rows[0].n;
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
  pool = new Pool({ connectionString: APP_URL, max: 12 });
  const tenantId = randomUUID();
  const { rows: plan } = await admin.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, $2, 'IT') RETURNING id`,
    [randomUUID(), `CAT_${tenantId.slice(0, 8)}`],
  );
  await admin.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, 'IT', $3, 'ACTIVE')`,
    [tenantId, `cat-${tenantId.slice(0, 8)}`, plan[0].id],
  );
  tenants.push(tenantId);
  A1 = await makeCompanyFixture(tenantId);
  A2 = await makeCompanyFixture(tenantId);
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('Resolusi harga', () => {
  it('AT-PRC-04: channel > default > base_price; tanpa ketiganya NO_PRICE', async () => {
    const c = call(A1);
    const { sku: withBase } = await activeSku(A1, 'RES-BASE', '50000');
    const { sku: noPrice } = await activeSku(A1, 'RES-NONE');

    assert.deepEqual((await resolvePrices(c, { skuIds: [withBase.id] }))[0], {
      skuId: withBase.id,
      sellable: true,
      price: '50000.0000',
      source: 'SKU_BASE',
      priceListId: null,
      priceListItemId: null,
    });
    assert.deepEqual((await resolvePrices(c, { skuIds: [noPrice.id] }))[0], {
      skuId: noPrice.id,
      sellable: false,
      reason: 'NO_PRICE',
    });

    const def = await createPriceList(c, { name: 'Default', idempotencyKey: key() });
    await setPriceListItems(c, {
      priceListId: def.id,
      items: [{ skuId: withBase.id, price: '45000', effectiveFrom: '2026-01-01T00:00:00+07:00' }],
      idempotencyKey: key(),
    });
    await activatePriceList(c, { priceListId: def.id, idempotencyKey: key() });
    let r = (await resolvePrices(c, { skuIds: [withBase.id], channelId: A1.webChannelId }))[0];
    assert.equal(r.source, 'DEFAULT');
    assert.equal(r.price, '45000.0000');

    const web = await createPriceList(c, {
      name: 'Web',
      channelId: A1.webChannelId,
      idempotencyKey: key(),
    });
    await setPriceListItems(c, {
      priceListId: web.id,
      items: [{ skuId: withBase.id, price: '42000', effectiveFrom: '2026-01-01T00:00:00+07:00' }],
      idempotencyKey: key(),
    });
    await activatePriceList(c, { priceListId: web.id, idempotencyKey: key() });
    r = (await resolvePrices(c, { skuIds: [withBase.id], channelId: A1.webChannelId }))[0];
    assert.equal(r.source, 'CHANNEL');
    assert.equal(r.price, '42000.0000');
    // Tanpa channel → default.
    r = (await resolvePrices(c, { skuIds: [withBase.id] }))[0];
    assert.equal(r.source, 'DEFAULT');
  });

  it('AT-PRC-05: resolusi memakai `at`; effective_until eksklusif', async () => {
    const c = call(A2);
    const { sku } = await activeSku(A2, 'RES-AT');
    const pl = await createPriceList(c, { name: 'Default', idempotencyKey: key() });
    await setPriceListItems(c, {
      priceListId: pl.id,
      items: [
        {
          skuId: sku.id,
          price: '1000',
          effectiveFrom: '2026-01-01T00:00:00Z',
          effectiveUntil: '2026-02-01T00:00:00Z',
        },
        { skuId: sku.id, price: '2000', effectiveFrom: '2026-02-01T00:00:00Z' },
      ],
      idempotencyKey: key(),
    });
    await activatePriceList(c, { priceListId: pl.id, idempotencyKey: key() });
    const at = async (iso) => (await resolvePrices(c, { skuIds: [sku.id], at: iso }))[0];
    assert.equal((await at('2025-12-31T23:59:59Z')).sellable, false);
    assert.equal((await at('2026-01-31T23:59:59Z')).price, '1000.0000');
    assert.equal((await at('2026-02-01T00:00:00Z')).price, '2000.0000');
  });

  it('AT-CAT-07: SKU INACTIVE / produk tidak ACTIVE tidak dapat dijual walau ada harga', async () => {
    const c = call(A1);
    const { sku, product } = await activeSku(A1, 'RES-INACT', '1000');
    await updateSku(c, {
      skuId: sku.id,
      expectedUpdatedAt: sku.updatedAt,
      status: 'INACTIVE',
      idempotencyKey: key(),
    });
    assert.equal((await resolvePrices(c, { skuIds: [sku.id] }))[0].reason, 'SKU_INACTIVE');

    const draft = await createProduct(c, { name: 'Draft', idempotencyKey: key() });
    const s2 = await createSku(c, {
      productId: draft.id,
      skuCode: 'RES-DRAFT',
      name: 'x',
      baseUomId: sku.baseUomId,
      basePrice: '1000',
      idempotencyKey: key(),
    });
    assert.equal((await resolvePrices(c, { skuIds: [s2.id] }))[0].reason, 'PRODUCT_INACTIVE');
    assert.equal((await resolvePrices(c, { skuIds: [randomUUID()] }))[0].reason, 'SKU_INACTIVE');

    // SKU aktif kembali → dapat dijual; produk diarsipkan → tidak lagi.
    const skuNow = (await getProduct(c, { productId: product.id })).skus.find(
      (x) => x.id === sku.id,
    );
    await updateSku(c, {
      skuId: sku.id,
      expectedUpdatedAt: skuNow.updatedAt,
      status: 'ACTIVE',
      idempotencyKey: key(),
    });
    assert.equal((await resolvePrices(c, { skuIds: [sku.id] }))[0].sellable, true);
    await archiveProduct(c, { productId: product.id, idempotencyKey: key() });
    assert.equal((await resolvePrices(c, { skuIds: [sku.id] }))[0].reason, 'PRODUCT_INACTIVE');
  });
});

describe('Price list', () => {
  it('AT-PRC-06: aktivasi mengarsipkan list lama; paralel tidak pernah dua ACTIVE', async () => {
    const tenantId = tenants[0];
    const co = await makeCompanyFixture(tenantId);
    const c = call(co);
    const lists = [];
    for (let i = 0; i < 4; i += 1) {
      lists.push(await createPriceList(c, { name: `PL${i}`, idempotencyKey: key() }));
    }
    const first = await activatePriceList(c, { priceListId: lists[0].id, idempotencyKey: key() });
    assert.equal(first.status, 'ACTIVE');
    await activatePriceList(c, { priceListId: lists[1].id, idempotencyKey: key() });
    const old = await getPriceList(c, { priceListId: lists[0].id });
    assert.equal(old.status, 'ARCHIVED');

    const results = await Promise.allSettled([
      activatePriceList(call(co), { priceListId: lists[2].id, idempotencyKey: key() }),
      activatePriceList(call(co), { priceListId: lists[3].id, idempotencyKey: key() }),
    ]);
    // Bila keduanya kebetulan berjalan berurutan, yang kedua mengarsipkan yang
    // pertama (keduanya berhasil). Bila benar-benar tumpang tindih, yang kalah
    // CONFLICT. Invariant: minimal satu berhasil, tepat satu ACTIVE, dan itu
    // salah satu yang berhasil.
    const succeeded = results
      .map((r, i) => (r.status === 'fulfilled' ? [lists[2].id, lists[3].id][i] : null))
      .filter((id) => id !== null);
    assert.ok(succeeded.length >= 1, 'minimal satu aktivasi paralel harus berhasil');
    for (const r of results) {
      if (r.status === 'rejected') assert.equal(r.reason.code, 'CONFLICT');
    }
    const { rows } = await admin.query(
      `SELECT id FROM price_lists WHERE company_id = $1 AND status = 'ACTIVE' AND channel_id IS NULL`,
      [co.companyId],
    );
    assert.equal(rows.length, 1, 'harus tepat satu default ACTIVE');
    assert.ok(succeeded.includes(rows[0].id), 'list ACTIVE bukan yang berhasil diaktifkan');
    assert.equal((await getPriceList(c, { priceListId: lists[1].id })).status, 'ARCHIVED');
    const archived = await archivePriceList(c, {
      priceListId: lists[0].id,
      idempotencyKey: key(),
    }).catch((e) => e);
    assert.equal(archived.code, 'INVALID_STATE_TRANSITION', 'list ARCHIVED diarsipkan ulang');
  });

  it('AT-PRC-07: ubah harga list ACTIVE menutup item lama; harga mundur ditolak', async () => {
    const co = await makeCompanyFixture(tenants[0]);
    const c = call(co);
    const { sku } = await activeSku(co, 'PRC-CHG');
    const pl = await createPriceList(c, { name: 'Default', idempotencyKey: key() });
    await setPriceListItems(c, {
      priceListId: pl.id,
      items: [{ skuId: sku.id, price: '10000', effectiveFrom: '2026-01-01T00:00:00Z' }],
      idempotencyKey: key(),
    });
    await activatePriceList(c, { priceListId: pl.id, idempotencyKey: key() });

    const future = new Date(Date.now() + 3_600_000).toISOString();
    const res = await setPriceListItems(c, {
      priceListId: pl.id,
      items: [{ skuId: sku.id, price: '12000', effectiveFrom: future }],
      idempotencyKey: key(),
    });
    assert.deepEqual(res, { upserted: 1, closed: 1, resumed: 0 });
    const detail = await getPriceList(c, { priceListId: pl.id });
    assert.equal(detail.items.length, 2, 'riwayat harga harus utuh');
    assert.equal(detail.items[0].effectiveUntil, new Date(future).toISOString());
    assert.equal((await resolvePrices(c, { skuIds: [sku.id] }))[0].price, '10000.0000');
    assert.equal((await resolvePrices(c, { skuIds: [sku.id], at: future }))[0].price, '12000.0000');

    await rejectsCode(
      setPriceListItems(c, {
        priceListId: pl.id,
        items: [{ skuId: sku.id, price: '9000', effectiveFrom: '2026-06-01T00:00:00Z' }],
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'harga mundur pada list ACTIVE DITERIMA',
    );
  });
});

describe('Katalog', () => {
  it('AT-CAT-08: aktivasi produk tanpa SKU ACTIVE ditolak', async () => {
    const c = call(A1);
    const p = await createProduct(c, { name: 'Tanpa SKU', idempotencyKey: key() });
    await rejectsCode(
      activateProduct(c, { productId: p.id, idempotencyKey: key() }),
      'INVALID_STATE_TRANSITION',
      'produk tanpa SKU diaktifkan',
    );
  });

  it('INV-C3 (sejak S2a): slug produk ACTIVE dapat diubah + event; versi basi → CONFLICT', async () => {
    const c = call(A1);
    const { product } = await activeSku(A1, 'SLUG-1');
    const fresh = await getProduct(c, { productId: product.id });
    const renamed = await updateProduct(c, {
      productId: product.id,
      expectedUpdatedAt: fresh.updatedAt,
      slug: `slug-baru-${product.id.slice(0, 8)}`,
      idempotencyKey: key(),
    });
    assert.equal(renamed.slug, `slug-baru-${product.id.slice(0, 8)}`);
    const { rows: ev } = await admin.query(
      `SELECT payload->'payload' AS p FROM outbox_events
        WHERE event_type = 'product.slug_changed' AND aggregate_id = $1`,
      [product.id],
    );
    assert.equal(ev.length, 1);
    assert.equal(ev[0].p.oldSlug, product.slug);
    const updated = await updateProduct(c, {
      productId: product.id,
      expectedUpdatedAt: renamed.updatedAt,
      name: 'Nama baru',
      idempotencyKey: key(),
    });
    assert.equal(updated.name, 'Nama baru');
    await rejectsCode(
      updateProduct(c, {
        productId: product.id,
        expectedUpdatedAt: fresh.updatedAt,
        name: 'Lagi',
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'versi basi diterima',
    );
  });

  it('INV-C5: siklus kategori ditolak', async () => {
    const c = call(A1);
    const root = await createCategory(c, { name: 'Minuman', idempotencyKey: key() });
    const child = await createCategory(c, {
      name: 'Kopi',
      parentId: root.id,
      idempotencyKey: key(),
    });
    const grand = await createCategory(c, {
      name: 'Kopi Bubuk',
      parentId: child.id,
      idempotencyKey: key(),
    });
    await rejectsCode(
      moveCategory(c, { categoryId: root.id, parentId: grand.id, idempotencyKey: key() }),
      'VALIDATION_FAILED',
      'siklus kategori DITERIMA',
    );
    const moved = await moveCategory(c, {
      categoryId: grand.id,
      parentId: root.id,
      idempotencyKey: key(),
    });
    assert.equal(moved.parentId, root.id);
  });

  it('Pencarian produk: nama/slug/kode SKU tanpa beda huruf; wildcard LIKE diperlakukan teks', async () => {
    const c = call(A1);
    const tag = randomUUID().slice(0, 8);
    const { product } = await activeSku(A1, `CARI-${tag}`);
    const byName = await listProducts(c, { search: `produk cari-${tag}`, limit: 200 });
    assert.deepEqual(
      byName.items.map((p) => p.id),
      [product.id],
    );
    const bySku = await listProducts(c, { search: `cari-${tag}`.toLowerCase(), limit: 200 });
    assert.ok(bySku.items.some((p) => p.id === product.id));
    const wildcard = await listProducts(c, { search: '%', limit: 200 });
    assert.equal(
      wildcard.items.some((p) => p.id === product.id),
      false,
      '% harus dicocokkan sebagai teks, bukan wildcard',
    );
    const underscore = await listProducts(c, { search: '_', limit: 200 });
    assert.equal(
      underscore.items.some((p) => p.id === product.id),
      false,
      '_ harus dicocokkan sebagai teks, bukan wildcard',
    );
    const bySlug = await listProducts(c, { search: `produk-cari-${tag}`, limit: 200 });
    assert.ok(
      bySlug.items.some((p) => p.id === product.id),
      'cocok lewat slug',
    );
  });

  it('Konversi UOM: base UOM ditolak, valid tersimpan; brand dibuat', async () => {
    const c = call(A1);
    const { sku } = await activeSku(A1, 'UOM-1');
    const box = await createUom(c, { code: 'BOXUOM1', name: 'Box', idempotencyKey: key() });
    await rejectsCode(
      setUomConversion(c, {
        skuId: sku.id,
        uomId: sku.baseUomId,
        conversionToBase: '1',
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'konversi ke base UOM',
    );
    const conv = await setUomConversion(c, {
      skuId: sku.id,
      uomId: box.id,
      conversionToBase: '24',
      idempotencyKey: key(),
    });
    assert.equal(conv.conversionToBase, '24.000000');
    assert.deepEqual(await listUomConversions(c, { skuId: sku.id }), [
      { uomId: box.id, conversionToBase: '24.000000' },
    ]);
    await rejectsCode(
      listUomConversions(call(A2), { skuId: sku.id }),
      'NOT_FOUND',
      'A2 membaca konversi A1',
    );
    await rejectsCode(listUomConversions(c, { skuId: randomUUID() }), 'NOT_FOUND', 'SKU tidak ada');
    const brand = await createBrand(c, { name: 'Bandar Kopi', idempotencyKey: key() });
    assert.equal(brand.slug, 'bandar-kopi');
  });
});

describe('Isolasi dan permission', () => {
  it('AT-CAT-09: company A1 tidak melihat/mengubah produk A2 walau id diketahui', async () => {
    const p2 = await createProduct(call(A2), { name: 'Milik A2', idempotencyKey: key() });
    await rejectsCode(
      getProduct(call(A1), { productId: p2.id }),
      'NOT_FOUND',
      'A1 membaca produk A2',
    );
    await rejectsCode(
      updateProduct(call(A1), {
        productId: p2.id,
        expectedUpdatedAt: p2.updatedAt,
        name: 'x',
        idempotencyKey: key(),
      }),
      'NOT_FOUND',
      'A1 mengubah produk A2',
    );
    const listA1 = await listProducts(call(A1), { limit: 200 });
    assert.ok(
      listA1.items.every((p) => p.id !== p2.id),
      'produk A2 muncul di daftar A1',
    );
  });

  it('AT-CAT-09: tanpa permission → FORBIDDEN; read-only tidak bisa menulis', async () => {
    await rejectsCode(listProducts(call(A1, [])), 'FORBIDDEN', 'tanpa catalog.read');
    await rejectsCode(
      createProduct(call(A1, ['catalog.read@COMPANY']), { name: 'x', idempotencyKey: key() }),
      'FORBIDDEN',
      'read-only menulis',
    );
    // Scope TENANT mencakup COMPANY.
    const viaTenant = await createProduct(call(A1, ['catalog.manage@TENANT']), {
      name: 'Via tenant',
      idempotencyKey: key(),
    });
    assert.equal(viaTenant.status, 'DRAFT');
    // Scope lebih sempit (WAREHOUSE) tidak mencakup COMPANY.
    await rejectsCode(
      createProduct(call(A1, ['catalog.manage@WAREHOUSE']), { name: 'x', idempotencyKey: key() }),
      'FORBIDDEN',
      'scope WAREHOUSE menulis katalog',
    );
  });
});

describe('Idempotency dan outbox', () => {
  it('AT-CAT-10: replay, konflik payload, dan 10 panggilan paralel', async () => {
    const c = call(A1);
    const k = key();
    const first = await createProduct(c, { name: 'Idem', idempotencyKey: k });
    const replay = await createProduct(call(A1), { name: 'Idem', idempotencyKey: k });
    assert.equal(replay.id, first.id, 'replay harus mengembalikan hasil pertama');
    await rejectsCode(
      createProduct(c, { name: 'Beda', idempotencyKey: k }),
      'IDEMPOTENCY_CONFLICT',
      'payload beda dengan kunci sama',
    );

    const k2 = key();
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        createProduct(call(A1), { name: 'Paralel', idempotencyKey: k2 }),
      ),
    );
    assert.equal(
      new Set(results.map((r) => r.id)).size,
      1,
      'paralel membuat lebih dari satu produk',
    );
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM products WHERE company_id = $1 AND name = 'Paralel'`,
      [A1.companyId],
    );
    assert.equal(rows[0].n, 1);
  });

  it('AT-CAT-11: tepat satu event per mutation; nol event bila gagal', async () => {
    const co = await makeCompanyFixture(tenants[0]);
    const c = call(co);
    const before = await outboxCount(co.tenantId, 'product.created');
    const k = key();
    await createProduct(c, { name: 'Event', idempotencyKey: k });
    await createProduct(c, { name: 'Event', idempotencyKey: k }); // replay: tanpa event baru
    assert.equal(await outboxCount(co.tenantId, 'product.created'), before + 1);

    const { sku } = await activeSku(co, 'EVT-1');
    const updatedBefore = await outboxCount(co.tenantId, 'product.updated');
    await rejectsCode(
      createSku(c, {
        productId: sku.productId,
        skuCode: 'EVT-1',
        name: 'dup',
        baseUomId: sku.baseUomId,
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'kode SKU ganda',
    );
    assert.equal(
      await outboxCount(co.tenantId, 'product.updated'),
      updatedBefore,
      'event tertulis walau gagal',
    );

    const activatedBefore = await outboxCount(co.tenantId, 'price_list.activated');
    const pl = await createPriceList(c, { name: 'Evt', idempotencyKey: key() });
    const ak = key();
    await activatePriceList(c, { priceListId: pl.id, idempotencyKey: ak });
    await activatePriceList(c, { priceListId: pl.id, idempotencyKey: ak }); // replay
    assert.equal(await outboxCount(co.tenantId, 'price_list.activated'), activatedBefore + 1);
  });
});

describe('Temuan review independen (PR #78)', () => {
  it('B1/INV-C5: pemindahan kategori bersamaan tidak pernah membentuk siklus', async () => {
    const c = call(A1);
    const tag = () => randomUUID().slice(0, 8);
    for (let round = 0; round < 10; round += 1) {
      const x = await createCategory(c, { name: 'X', slug: `x-${tag()}`, idempotencyKey: key() });
      const y = await createCategory(c, {
        name: 'Y',
        slug: `y-${tag()}`,
        parentId: x.id,
        idempotencyKey: key(),
      });
      const z = await createCategory(c, { name: 'Z', slug: `z-${tag()}`, idempotencyKey: key() });
      const results = await Promise.allSettled([
        moveCategory(call(A1), { categoryId: x.id, parentId: z.id, idempotencyKey: key() }),
        moveCategory(call(A1), { categoryId: z.id, parentId: y.id, idempotencyKey: key() }),
      ]);
      assert.equal(
        results.filter((r) => r.status === 'fulfilled').length,
        1,
        `putaran ${round}: tepat satu pemindahan boleh berhasil`,
      );
      for (const r of results) {
        if (r.status === 'rejected') assert.equal(r.reason.code, 'VALIDATION_FAILED');
      }
      const { rows } = await admin.query(
        `WITH RECURSIVE walk(id, parent_id, depth) AS (
           SELECT id, parent_id, 0 FROM categories WHERE id = $1
           UNION ALL
           SELECT c.id, c.parent_id, w.depth + 1 FROM categories c JOIN walk w ON c.id = w.parent_id
            WHERE w.depth < 10)
         SELECT max(depth)::int AS d FROM walk`,
        [x.id],
      );
      assert.ok(rows[0].d < 10, `siklus terbentuk pada putaran ${round}`);
    }
  });

  it('B1: pindah ke induk yang tidak ada/terhapus ditolak NOT_FOUND', async () => {
    const c = call(A1);
    const cat = await createCategory(c, {
      name: 'Anak',
      slug: `anak-${randomUUID().slice(0, 8)}`,
      idempotencyKey: key(),
    });
    await rejectsCode(
      moveCategory(c, { categoryId: cat.id, parentId: randomUUID(), idempotencyKey: key() }),
      'NOT_FOUND',
      'induk tidak ada',
    );
  });

  it('S1: kunci idempotency yang sama di company lain → IDEMPOTENCY_CONFLICT', async () => {
    const k = key();
    await createProduct(call(A1), { name: 'Kunci', idempotencyKey: k });
    await rejectsCode(
      createProduct(call(A2), { name: 'Kunci', idempotencyKey: k }),
      'IDEMPOTENCY_CONFLICT',
      'kunci company lain',
    );
  });

  it('S2: resolusi di konteks tenant tanpa company memakai list company SKU', async () => {
    const { sku: s1 } = await activeSku(A1, 'TEN-1', '111');
    const { sku: s2 } = await activeSku(A2, 'TEN-2', '222');
    // A1 dan A2 sudah punya default list ACTIVE dari uji sebelumnya: sebelum
    // perbaikan, konteks tanpa company gagal 21000 (dua list dalam subquery).
    const ctx = { ...call(A1).ctx, companyId: null };
    const res = await withResolvedContext(pool, ctx, (tx) =>
      resolvePricesInTx(tx, { skuIds: [s1.id, s2.id], channelId: null, at: new Date() }),
    );
    assert.deepEqual(
      res.map((r) => [r.sellable, r.price]),
      [
        [true, '111.0000'],
        [true, '222.0000'],
      ],
    );
  });

  it('S3: pemanggil tanpa hak mendapat FORBIDDEN, bukan aturan field', async () => {
    await rejectsCode(
      createProduct(call(A1, []), { name: '', idempotencyKey: key() }),
      'FORBIDDEN',
      'validasi bocor sebelum permission',
    );
    await rejectsCode(
      createUom(call(A1, []), { code: 'salah', name: '', idempotencyKey: key() }),
      'FORBIDDEN',
      'validasi bocor sebelum permission',
    );
    await rejectsCode(
      getProduct(call(A1, []), { productId: 'bukan-uuid' }),
      'FORBIDDEN',
      'validasi baca bocor sebelum permission',
    );
  });

  it('S4/S5/S8: id rusak, tanggal tanpa zona waktu, kunci asing', async () => {
    const c = call(A1);
    await rejectsCode(
      getProduct(c, { productId: 'bukan-uuid' }),
      'VALIDATION_FAILED',
      'uuid rusak',
    );
    const p = await createProduct(c, { name: 'Zona', idempotencyKey: key() });
    await rejectsCode(
      updateProduct(c, {
        productId: p.id,
        expectedUpdatedAt: '2026-01-01T00:00:00',
        name: 'x',
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'tanggal tanpa zona waktu',
    );
    // Kunci tak dikenal tidak pernah sampai ke SQL (sebelumnya 42703/42601).
    const same = await updateProduct(c, {
      productId: p.id,
      expectedUpdatedAt: p.updatedAt,
      constructor: 'x',
      foo: 1,
      idempotencyKey: key(),
    });
    assert.equal(same.id, p.id);
    const pl = await createPriceList(c, { name: 'Zona', idempotencyKey: key() });
    await rejectsCode(
      setPriceListItems(c, {
        priceListId: pl.id,
        items: [{ skuId: randomUUID(), price: '1', effectiveFrom: '2026-01-01T00:00:00' }],
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'effectiveFrom tanpa zona waktu',
    );
  });

  it('DEC-R1A-01: promo berbatas waktu di list ACTIVE; harga reguler berlaku lagi', async () => {
    const co = await makeCompanyFixture(tenants[0]);
    const c = call(co);
    const { sku } = await activeSku(co, 'PROMO-1');
    const pl = await createPriceList(c, { name: 'Default', idempotencyKey: key() });
    await setPriceListItems(c, {
      priceListId: pl.id,
      items: [{ skuId: sku.id, price: '10', effectiveFrom: '2026-01-01T00:00:00Z' }],
      idempotencyKey: key(),
    });
    await activatePriceList(c, { priceListId: pl.id, idempotencyKey: key() });
    const hour = 3_600_000;
    const base = Date.now();
    const at = (h) => new Date(base + h * hour).toISOString();

    const res = await setPriceListItems(c, {
      priceListId: pl.id,
      items: [{ skuId: sku.id, price: '5', effectiveFrom: at(1), effectiveUntil: at(2) }],
      idempotencyKey: key(),
    });
    assert.deepEqual(res, { upserted: 1, closed: 1, resumed: 1 });
    const price = async (when) => (await resolvePrices(c, { skuIds: [sku.id], at: when }))[0].price;
    assert.equal(await price(at(0.5)), '10.0000', 'sebelum promo');
    assert.equal(await price(at(1.5)), '5.0000', 'selama promo');
    assert.equal(await price(at(2)), '10.0000', 'tepat saat promo berakhir ([) rentang)');
    assert.equal(await price(at(100)), '10.0000', 'harga reguler tanpa batas');

    // Promo di dalam promo: harga promo pertama lanjut, lalu harga reguler.
    const nested = await setPriceListItems(c, {
      priceListId: pl.id,
      items: [{ skuId: sku.id, price: '4', effectiveFrom: at(1.25), effectiveUntil: at(1.5) }],
      idempotencyKey: key(),
    });
    assert.deepEqual(nested, { upserted: 1, closed: 1, resumed: 1 });
    assert.equal(await price(at(1.1)), '5.0000');
    assert.equal(await price(at(1.3)), '4.0000');
    assert.equal(await price(at(1.75)), '5.0000', 'promo pertama lanjut sampai batasnya');
    assert.equal(await price(at(3)), '10.0000');

    // Riwayat utuh, tanpa celah dan tanpa tumpang tindih.
    const detail = await getPriceList(c, { priceListId: pl.id });
    const items = detail.items
      .filter((x) => x.skuId === sku.id)
      .sort((a, b) => Date.parse(a.effectiveFrom) - Date.parse(b.effectiveFrom));
    assert.equal(items.length, 5);
    for (let k = 1; k < items.length; k += 1) {
      assert.equal(items[k].effectiveFrom, items[k - 1].effectiveUntil, `celah sebelum item ${k}`);
    }
    assert.equal(items.at(-1).effectiveUntil, null);
  });

  it('DEC-R1A-01: tanpa lanjutan bila harga lama berakhir sebelum promo selesai', async () => {
    const co = await makeCompanyFixture(tenants[0]);
    const c = call(co);
    const { sku } = await activeSku(co, 'PROMO-2');
    const hour = 3_600_000;
    const base = Date.now();
    const at = (h) => new Date(base + h * hour).toISOString();
    const pl = await createPriceList(c, { name: 'Default', idempotencyKey: key() });
    await setPriceListItems(c, {
      priceListId: pl.id,
      items: [
        {
          skuId: sku.id,
          price: '10',
          effectiveFrom: '2026-01-01T00:00:00Z',
          effectiveUntil: at(2),
        },
      ],
      idempotencyKey: key(),
    });
    await activatePriceList(c, { priceListId: pl.id, idempotencyKey: key() });
    const res = await setPriceListItems(c, {
      priceListId: pl.id,
      items: [{ skuId: sku.id, price: '5', effectiveFrom: at(1), effectiveUntil: at(3) }],
      idempotencyKey: key(),
    });
    assert.deepEqual(res, { upserted: 1, closed: 1, resumed: 0 });
    const resolved = await resolvePrices(c, { skuIds: [sku.id], at: at(4) });
    assert.equal(
      resolved[0].sellable,
      false,
      'tidak ada harga list setelah promo (base_price kosong)',
    );

    // Tanpa item yang berlaku: promo disisipkan, tanpa lanjutan.
    const res2 = await setPriceListItems(c, {
      priceListId: pl.id,
      items: [{ skuId: sku.id, price: '6', effectiveFrom: at(5), effectiveUntil: at(6) }],
      idempotencyKey: key(),
    });
    assert.deepEqual(res2, { upserted: 1, closed: 0, resumed: 0 });
  });

  it('DEC-R1A-01: promo bersambung hanya diterima bila yang lebih akhir dibuat lebih dulu', async () => {
    const co = await makeCompanyFixture(tenants[0]);
    const c = call(co);
    const { sku } = await activeSku(co, 'PROMO-4');
    const hour = 3_600_000;
    const base = Date.now();
    const at = (h) => new Date(base + h * hour).toISOString();
    const pl = await createPriceList(c, { name: 'Default', idempotencyKey: key() });
    await setPriceListItems(c, {
      priceListId: pl.id,
      items: [{ skuId: sku.id, price: '10', effectiveFrom: '2026-01-01T00:00:00Z' }],
      idempotencyKey: key(),
    });
    await activatePriceList(c, { priceListId: pl.id, idempotencyKey: key() });
    // Urutan maju: item lanjutan promo pertama sudah mulai di jam 2 → CONFLICT (kontrak §2.2).
    await setPriceListItems(c, {
      priceListId: pl.id,
      items: [{ skuId: sku.id, price: '5', effectiveFrom: at(1), effectiveUntil: at(2) }],
      idempotencyKey: key(),
    });
    await rejectsCode(
      setPriceListItems(c, {
        priceListId: pl.id,
        items: [{ skuId: sku.id, price: '6', effectiveFrom: at(2), effectiveUntil: at(3) }],
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'promo bersambung urutan maju',
    );
    // Urutan mundur (yang lebih akhir dulu) diterima, dalam satu panggilan.
    const res = await setPriceListItems(c, {
      priceListId: pl.id,
      items: [
        { skuId: sku.id, price: '8', effectiveFrom: at(5), effectiveUntil: at(6) },
        { skuId: sku.id, price: '7', effectiveFrom: at(4), effectiveUntil: at(5) },
      ],
      idempotencyKey: key(),
    });
    assert.deepEqual(res, { upserted: 2, closed: 2, resumed: 1 });
    const price = async (when) => (await resolvePrices(c, { skuIds: [sku.id], at: when }))[0].price;
    assert.equal(await price(at(4.5)), '7.0000');
    assert.equal(await price(at(5.5)), '8.0000');
    assert.equal(await price(at(7)), '10.0000');
  });

  it('DEC-R1A-01: promo yang menabrak jadwal harga berikutnya ditolak CONFLICT', async () => {
    const co = await makeCompanyFixture(tenants[0]);
    const c = call(co);
    const { sku } = await activeSku(co, 'PROMO-3');
    const hour = 3_600_000;
    const base = Date.now();
    const at = (h) => new Date(base + h * hour).toISOString();
    const pl = await createPriceList(c, { name: 'Default', idempotencyKey: key() });
    await setPriceListItems(c, {
      priceListId: pl.id,
      items: [{ skuId: sku.id, price: '10', effectiveFrom: '2026-01-01T00:00:00Z' }],
      idempotencyKey: key(),
    });
    await activatePriceList(c, { priceListId: pl.id, idempotencyKey: key() });
    await setPriceListItems(c, {
      priceListId: pl.id,
      items: [{ skuId: sku.id, price: '12', effectiveFrom: at(2) }],
      idempotencyKey: key(),
    });
    await rejectsCode(
      setPriceListItems(c, {
        priceListId: pl.id,
        items: [{ skuId: sku.id, price: '5', effectiveFrom: at(1), effectiveUntil: at(3) }],
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'promo menabrak jadwal harga berikutnya',
    );
    assert.equal((await resolvePrices(c, { skuIds: [sku.id], at: at(1.5) }))[0].price, '10.0000');
  });

  it('AT-CAT-09: SKU, price list, dan resolusi lintas company ditolak/tersembunyi', async () => {
    const { sku: skuA2, product: prodA2 } = await activeSku(A2, 'X-CO-1', '100');
    const c1 = call(A1);
    const { uom } = await activeSku(A1, 'X-CO-0');
    await rejectsCode(
      createSku(c1, {
        productId: prodA2.id,
        skuCode: 'X-CO-2',
        name: 'x',
        baseUomId: uom.id,
        idempotencyKey: key(),
      }),
      'NOT_FOUND',
      'SKU untuk produk company lain',
    );
    const plA2 = await createPriceList(call(A2), { name: 'A2', idempotencyKey: key() });
    await rejectsCode(
      getPriceList(c1, { priceListId: plA2.id }),
      'NOT_FOUND',
      'membaca price list company lain',
    );
    const item = { skuId: skuA2.id, price: '1', effectiveFrom: '2026-01-01T00:00:00Z' };
    await rejectsCode(
      setPriceListItems(c1, { priceListId: plA2.id, items: [item], idempotencyKey: key() }),
      'NOT_FOUND',
      'mengisi price list company lain',
    );
    const plA1 = await createPriceList(c1, { name: 'A1 draft', idempotencyKey: key() });
    await rejectsCode(
      setPriceListItems(c1, { priceListId: plA1.id, items: [item], idempotencyKey: key() }),
      'NOT_FOUND',
      'SKU company lain di price list sendiri',
    );
    assert.equal(
      (await resolvePrices(c1, { skuIds: [skuA2.id] }))[0].reason,
      'SKU_INACTIVE',
      'harga SKU company lain terlihat',
    );
  });
});
