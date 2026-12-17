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
 *   INV-C3/C5  Slug produk aktif terkunci; siklus kategori ditolak.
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
  setUomConversion,
  updateProduct,
  updateSku,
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
    assert.ok(product.id);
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
    for (const r of results) {
      if (r.status === 'rejected') assert.equal(r.reason.code, 'CONFLICT');
    }
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM price_lists WHERE company_id = $1 AND status = 'ACTIVE' AND channel_id IS NULL`,
      [co.companyId],
    );
    assert.equal(rows[0].n, 1, 'harus tepat satu default ACTIVE');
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
    assert.deepEqual(res, { upserted: 1, closed: 1 });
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

  it('INV-C3: slug produk ACTIVE tidak dapat diubah; versi basi → CONFLICT', async () => {
    const c = call(A1);
    const { product } = await activeSku(A1, 'SLUG-1');
    const fresh = await getProduct(c, { productId: product.id });
    await rejectsCode(
      updateProduct(c, {
        productId: product.id,
        expectedUpdatedAt: fresh.updatedAt,
        slug: 'slug-baru',
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'slug produk aktif berubah',
    );
    const updated = await updateProduct(c, {
      productId: product.id,
      expectedUpdatedAt: fresh.updatedAt,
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
  });
});
