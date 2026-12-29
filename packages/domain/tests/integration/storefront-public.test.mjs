/**
 * R1a S2a — storefront publik (kontrak docs/contracts/r1a/08-erd-storefront.md §2–§8).
 *
 *   AT-SF-01 [K] Host company A tidak pernah menampilkan produk/kategori/sitemap/redirect
 *                company B walau slug sama; liveOffer mengabaikan SKU company lain; domain
 *                VERIFIED → NOT_FOUND.
 *   AT-SF-02     Host non-primer → isPrimaryHost false; host tak dikenal/tidak sah →
 *                NOT_FOUND; port diabaikan; tenant SUSPENDED → SUSPENDED; storefront
 *                DISABLED → NOT_FOUND.
 *   AT-SF-03     Halaman produk: harga, ketersediaan (habis stok, tanpa lacak stok), media,
 *                gtin13; ARCHIVED/tanpa harga → 301 ke kategori ACTIVE, selain itu 410;
 *                DRAFT → NOT_FOUND; tidak ada cost di keluaran.
 *   AT-SF-04     Redirect otomatis: rantai A → B → C diratakan; balik ke slug lama tanpa
 *                siklus; slug dipakai ulang produk lain menang setelah aktif; DRAFT tanpa
 *                redirect; event product.slug_changed.
 *   AT-SF-05     Pencarian: aksen/huruf besar, prefiks, salah ketik, hanya dapat dijual,
 *                input yang di-unaccent menjadi sintaks tsquery tidak merusak kueri;
 *                05b peringkat nama > kategori > deskripsi, total benar di luar halaman akhir,
 *                filter kategori.
 *   AT-SF-06     Sitemap: beranda + kategori ACTIVE + produk dapat dijual saja.
 *   AT-SF-09     liveOffer: harga + status per SKU; input tidak sah → BAD_REQUEST.
 *   AT-SF-11     Paritas pricing_sku_has_price dengan resolvePricesInTx (matriks 02 §3).
 *
 * Data sintetis. Prasyarat: migration 0001…0015, role app_rw.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  activateProduct,
  createProduct,
  ensureCompanyWarehouses,
  getCategoryPage,
  getHomePage,
  getLiveOffers,
  getProduct,
  getProductPage,
  getSitemap,
  getStorefrontContext,
  isValidEan13,
  normalizeHost,
  recordGoneRedirect,
  recordSlugRedirect,
  resolvePricesInTx,
  resolveStorefrontHost,
  searchStorefront,
  sitemapWindow,
  updateProduct,
  withStorefrontContext,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

const RUN = randomUUID().slice(0, 8);
const ACTOR = randomUUID();
let admin;
let pool;
let A;
let B;

const host = (k) => `${k}-${RUN}.sf.test`;

async function q(sql, params) {
  return admin.query(sql, params);
}

async function tenant(status = 'ACTIVE') {
  const id = randomUUID();
  const plan = randomUUID();
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'SF')`, [
    plan,
    `SF-${plan.slice(0, 8)}`,
  ]);
  await q(`INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, $4)`, [
    id,
    `sf-${id.slice(0, 8)}`,
    plan,
    status,
  ]);
  return id;
}

/** Company + channel WEBSITE + storefront + domain primer + gudang default + UOM. */
async function company(tenantId, key, { domainStatus = 'ACTIVE', sfStatus = 'ACTIVE' } = {}) {
  const co = randomUUID();
  const channel = randomUUID();
  const storefront = randomUUID();
  const uom = randomUUID();
  await q(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
    [co, tenantId, `PT ${key}`, ACTOR],
  );
  await q(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'WEBSITE', 'Web', $4)`,
    [channel, tenantId, co, ACTOR],
  );
  await q(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [storefront, tenantId, co, channel, `Toko ${key}`, sfStatus, ACTOR],
  );
  await domain({ tenantId, co, storefront }, host(key), { status: domainStatus, primary: true });
  const c = await admin.connect();
  let warehouse;
  try {
    await c.query('BEGIN');
    ({ defaultWarehouseId: warehouse } = await ensureCompanyWarehouses(c, {
      tenantId,
      companyId: co,
      createdBy: ACTOR,
    }));
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  await q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
    [uom, tenantId, co, ACTOR],
  );
  return { tenantId, co, channel, storefront, uom, warehouse, key };
}

async function domain(fx, name, { status = 'ACTIVE', primary = false } = {}) {
  await q(
    `INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type,
        status, is_primary, verified_at, activated_at, created_by)
     VALUES ($1, $2, $3, $4, $5, 'PLATFORM_SUBDOMAIN', $6, $7, now(),
        CASE WHEN $6 = 'ACTIVE' THEN now() END, $8)`,
    [randomUUID(), fx.tenantId, fx.co, fx.storefront, name, status, primary, ACTOR],
  );
}

async function category(fx, slug, name, status = 'ACTIVE') {
  const id = randomUUID();
  await q(
    `INSERT INTO categories (id, tenant_id, company_id, name, slug, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, fx.tenantId, fx.co, name, slug, status, ACTOR],
  );
  return id;
}

async function product(
  fx,
  { slug, name, status = 'ACTIVE', categoryId = null, description = null },
) {
  const id = randomUUID();
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, description, primary_category_id,
        status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, fx.tenantId, fx.co, name, slug, description, categoryId, status, ACTOR],
  );
  return id;
}

async function sku(
  fx,
  productId,
  { price = null, track = true, stock = null, status = 'ACTIVE' } = {},
) {
  const id = randomUUID();
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
        base_price, track_inventory, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9, $10)`,
    [id, fx.tenantId, fx.co, productId, `S-${id.slice(0, 8)}`, fx.uom, price, track, status, ACTOR],
  );
  if (stock !== null) {
    await q(
      `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id,
          quantity_on_hand)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), fx.tenantId, fx.co, fx.warehouse, id, stock],
    );
  }
  return id;
}

async function siteOf(name) {
  const r = await resolveStorefrontHost(pool, name);
  assert.equal(r.kind, 'FOUND', `host ${name}`);
  return r.site;
}

const sfCall = (site, at) => ({ pool, site, correlationId: randomUUID(), ...(at ? { at } : {}) });

function staffCall(fx) {
  return {
    pool,
    ctx: {
      correlationId: randomUUID(),
      audience: 'STAFF',
      userId: ACTOR,
      tenantId: fx.tenantId,
      companyId: fx.co,
      storefrontId: null,
      customerAccountId: null,
      permissions: new Set(['catalog.manage@COMPANY', 'catalog.read@COMPANY']),
      platformRoles: new Set(),
      mfaSatisfied: true,
    },
  };
}

async function rename(fx, productId, slug) {
  const current = await getProduct(staffCall(fx), { productId });
  return updateProduct(staffCall(fx), {
    productId,
    expectedUpdatedAt: current.updatedAt,
    slug,
    idempotencyKey: randomUUID(),
  });
}

/** Transaksi tulis sebagai app_rw dengan konteks company (port CMS & SEO). */
async function appTx(fx, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [fx.tenantId]);
    await c.query(`SELECT set_config('app.company_id', $1, true)`, [fx.co]);
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, err.message);
    return true;
  });
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
  pool = new Pool({ connectionString: APP_URL, max: 4 });
  const t = await tenant();
  A = await company(t, `a`);
  B = await company(t, `b`);
  await domain(A, host('a-alias'));

  A.catKopi = await category(A, 'kopi', 'Kopi Nusantara');
  A.catLama = await category(A, 'lama', 'Lama', 'INACTIVE');
  B.catKopi = await category(B, 'kopi', 'Kopi B');

  A.gayo = await product(A, {
    slug: 'kopi-gayo',
    name: 'Café Gayo Arabika',
    categoryId: A.catKopi,
    description: 'Rasa cokelat',
  });
  A.gayoSku = await sku(A, A.gayo, { price: '50000', stock: 5 });
  await q(
    `INSERT INTO sku_barcodes (id, tenant_id, company_id, sku_id, barcode, created_by)
     VALUES ($1, $2, $3, $4, '8991234567891', $5)`,
    [randomUUID(), A.tenantId, A.co, A.gayoSku, ACTOR],
  );
  await q(
    `INSERT INTO product_media (id, tenant_id, company_id, product_id, object_key, alt_text, created_by)
     VALUES ($1, $2, $3, $4, 'media/gayo.webp', 'Kopi Gayo', $5)`,
    [randomUUID(), A.tenantId, A.co, A.gayo, ACTOR],
  );
  A.teh = await product(A, { slug: 'teh-hijau', name: 'Teh Hijau', categoryId: A.catKopi });
  A.tehSku = await sku(A, A.teh, { price: '20000', stock: 0 });
  A.gula = await product(A, { slug: 'gula-aren', name: 'Gula Aren' });
  A.gulaSku = await sku(A, A.gula, { price: '15000', track: false });
  A.arsip = await product(A, {
    slug: 'arsip',
    name: 'Kopi Arsip',
    status: 'ARCHIVED',
    categoryId: A.catKopi,
  });
  await sku(A, A.arsip, { price: '1000' });
  A.arsipLama = await product(A, {
    slug: 'arsip-lama',
    name: 'Arsip Lama',
    status: 'ARCHIVED',
    categoryId: A.catLama,
  });
  A.tanpaHarga = await product(A, {
    slug: 'tanpa-harga',
    name: 'Tanpa Harga',
    categoryId: A.catKopi,
  });
  await sku(A, A.tanpaHarga);
  A.draf = await product(A, { slug: 'draf', name: 'Kopi Draf', status: 'DRAFT' });
  await sku(A, A.draf, { price: '1000' });

  B.gayo = await product(B, { slug: 'kopi-gayo', name: 'Kopi Gayo B', categoryId: B.catKopi });
  B.gayoSku = await sku(B, B.gayo, { price: '99000', stock: 1 });
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('storefront publik S2a', () => {
  it('AT-SF-01 [K]: isolasi company lewat host', async () => {
    const sa = await siteOf(host('a'));
    const sb = await siteOf(host('b'));
    const pa = await getProductPage(sfCall(sa), { slug: 'kopi-gayo' });
    const pb = await getProductPage(sfCall(sb), { slug: 'kopi-gayo' });
    assert.equal(pa.kind, 'FOUND');
    assert.equal(pb.kind, 'FOUND');
    assert.equal(pa.product.id, A.gayo);
    assert.equal(pb.product.id, B.gayo);
    assert.equal(pb.product.price, '99000.0000');

    const ca = await getCategoryPage(sfCall(sa), { slug: 'kopi' });
    assert.ok(ca.products.every((p) => p.id !== B.gayo));
    const searchA = await searchStorefront(sfCall(sa), { q: 'gayo' });
    assert.deepEqual(
      searchA.products.map((p) => p.id),
      [A.gayo],
    );
    const sm = await getSitemap(sfCall(sb));
    assert.ok(sm.entries.every((e) => !e.path.includes('teh-hijau')));

    // liveOffer dari host A untuk SKU company B → diabaikan.
    assert.deepEqual(await getLiveOffers(sfCall(sa), { skuIds: [B.gayoSku] }), []);

    // Redirect company B tidak terlihat dari A: path yang hanya punya redirect di B.
    const bOnly = await product(B, { slug: `b-only-${RUN}`, name: 'Hanya B' });
    await sku(B, bOnly, { price: '1000', track: false });
    await rename(B, bOnly, `b-only-baru-${RUN}`);
    assert.equal((await getProductPage(sfCall(sb), { slug: `b-only-${RUN}` })).kind, 'REDIRECT');
    assert.deepEqual(await getProductPage(sfCall(sa), { slug: `b-only-${RUN}` }), {
      kind: 'NOT_FOUND',
    });

    const tV = await tenant();
    await company(tV, 'v', { domainStatus: 'VERIFIED' });
    assert.equal((await resolveStorefrontHost(pool, host('v'))).kind, 'NOT_FOUND');
  });

  it('AT-SF-02: host, domain non-primer, tenant ditangguhkan, storefront nonaktif', async () => {
    const alias = await siteOf(host('a-alias'));
    assert.equal(alias.isPrimaryHost, false);
    assert.equal(alias.storefrontId, A.storefront);
    const info = await getStorefrontContext(sfCall(alias));
    assert.equal(info.primaryDomain, host('a'));
    assert.equal(info.name, 'Toko a');

    const withPort = await siteOf(`${host('A').toUpperCase()}:8080`);
    assert.equal(withPort.isPrimaryHost, true);
    assert.equal(normalizeHost(`${host('a')}.`), host('a'));
    for (const bad of [undefined, '', '[::1]:80', 'a b.test', 'x.test:abc', 'evil.test/path']) {
      assert.equal((await resolveStorefrontHost(pool, bad)).kind, 'NOT_FOUND', String(bad));
    }
    assert.equal((await resolveStorefrontHost(pool, `tidak-ada-${RUN}.sf.test`)).kind, 'NOT_FOUND');

    const tS = await tenant('SUSPENDED');
    await company(tS, 's');
    assert.equal((await resolveStorefrontHost(pool, host('s'))).kind, 'SUSPENDED');
    const tO = await tenant('OFFBOARDING');
    await company(tO, 'o');
    assert.equal((await resolveStorefrontHost(pool, host('o'))).kind, 'SUSPENDED');
    const tD = await tenant();
    await company(tD, 'd', { sfStatus: 'DISABLED' });
    assert.equal((await resolveStorefrontHost(pool, host('d'))).kind, 'NOT_FOUND');
  });

  it('AT-SF-03: halaman produk dan perlakuan tidak dapat dijual', async () => {
    const sa = await siteOf(host('a'));
    const page = await getProductPage(sfCall(sa), { slug: 'kopi-gayo' });
    assert.equal(page.kind, 'FOUND');
    const p = page.product;
    assert.equal(p.price, '50000.0000');
    assert.equal(p.availability, 'IN_STOCK');
    assert.equal(p.offers[0].gtin13, '8991234567891');
    assert.deepEqual(p.media, [
      { objectKey: 'media/gayo.webp', altText: 'Kopi Gayo', skuId: null },
    ]);
    assert.equal(p.primaryCategory.slug, 'kopi');
    assert.doesNotMatch(JSON.stringify(page), /cost|created_?by|quantity/i);

    const teh = await getProductPage(sfCall(sa), { slug: 'teh-hijau' });
    assert.equal(teh.product.availability, 'OUT_OF_STOCK', 'stok 0 tetap 200');
    const gula = await getProductPage(sfCall(sa), { slug: 'gula-aren' });
    assert.equal(gula.product.availability, 'IN_STOCK', 'SKU tanpa lacak stok');

    assert.deepEqual(await getProductPage(sfCall(sa), { slug: 'arsip' }), {
      kind: 'REDIRECT',
      to: '/kategori/kopi',
    });
    assert.deepEqual(await getProductPage(sfCall(sa), { slug: 'arsip-lama' }), { kind: 'GONE' });
    // Tanpa harga dengan kategori ACTIVE → 301 ke kategori (15.1).
    assert.deepEqual(await getProductPage(sfCall(sa), { slug: 'tanpa-harga' }), {
      kind: 'REDIRECT',
      to: '/kategori/kopi',
    });
    assert.deepEqual(await getProductPage(sfCall(sa), { slug: 'draf' }), { kind: 'NOT_FOUND' });
    assert.deepEqual(await getCategoryPage(sfCall(sa), { slug: 'lama' }), { kind: 'NOT_FOUND' });
    await rejectsCode(getProductPage(sfCall(sa), { slug: '../etc' }), 'BAD_REQUEST');
    await rejectsCode(getCategoryPage(sfCall(sa), { slug: 'kopi', page: 0 }), 'BAD_REQUEST');
    await rejectsCode(getCategoryPage(sfCall(sa), { slug: 'kopi', sort: 'harga' }), 'BAD_REQUEST');

    const home = await getHomePage(sfCall(sa));
    const slugs = home.products.map((x) => x.slug).sort();
    assert.deepEqual(slugs, ['gula-aren', 'kopi-gayo', 'teh-hijau']);
    // `skuCode` milik SKU yang harganya ditampilkan (item_id analytics, 16.3).
    for (const card of home.products) {
      const { product: full } = await getProductPage(sfCall(sa), { slug: card.slug });
      assert.ok(
        full.offers.some((o) => o.code === card.skuCode && o.price === card.price),
        `${card.slug}: ${String(card.skuCode)}`,
      );
    }
    assert.ok(home.categories.some((c) => c.slug === 'kopi'));
    assert.ok(home.categories.every((c) => c.slug !== 'lama'));
  });

  it('AT-SF-04: redirect otomatis saat slug berubah', async () => {
    const sa = await siteOf(host('a'));
    const page = (slug) => getProductPage(sfCall(sa), { slug });
    const p = await product(A, { slug: 'rd-a', name: 'Kopi Redirect' });
    await sku(A, p, { price: '1000', track: false });

    await rename(A, p, 'rd-b');
    await rename(A, p, 'rd-c');
    assert.deepEqual(await page('rd-a'), { kind: 'REDIRECT', to: '/produk/rd-c' });
    assert.deepEqual(await page('rd-b'), { kind: 'REDIRECT', to: '/produk/rd-c' });
    assert.equal((await page('rd-c')).kind, 'FOUND');

    // Kembali ke slug lama: tanpa siklus, halaman nyata menang.
    await rename(A, p, 'rd-a');
    assert.equal((await page('rd-a')).kind, 'FOUND');
    assert.deepEqual(await page('rd-b'), { kind: 'REDIRECT', to: '/produk/rd-a' });
    assert.deepEqual(await page('rd-c'), { kind: 'REDIRECT', to: '/produk/rd-a' });
    const { rows: self } = await q(
      `SELECT count(*)::int AS n FROM redirects WHERE company_id = $1 AND from_path = to_path`,
      [A.co],
    );
    assert.equal(self[0].n, 0);

    // Slug lama dipakai produk lain: masih redirect selama DRAFT, halaman nyata setelah aktif.
    const other = await createProduct(staffCall(A), {
      name: 'Produk Lain',
      slug: 'rd-b',
      idempotencyKey: randomUUID(),
    });
    await sku(A, other.id, { price: '2000', track: false });
    assert.deepEqual(await page('rd-b'), { kind: 'REDIRECT', to: '/produk/rd-a' });
    await activateProduct(staffCall(A), { productId: other.id, idempotencyKey: randomUUID() });
    const found = await page('rd-b');
    assert.equal(found.kind, 'FOUND');
    assert.equal(found.product.id, other.id);

    // Produk DRAFT ganti slug: tidak pernah publik → tanpa redirect.
    const draft = await createProduct(staffCall(A), {
      name: 'Draf Ganti',
      slug: 'rd-draf-1',
      idempotencyKey: randomUUID(),
    });
    await rename(A, draft.id, 'rd-draf-2');
    const { rows: none } = await q(
      `SELECT 1 FROM redirects WHERE company_id = $1 AND from_path = '/produk/rd-draf-1'`,
      [A.co],
    );
    assert.equal(none.length, 0);

    // Port langsung: kategori dan 410 (rantai ikut 410).
    await appTx(A, (tx) =>
      recordSlugRedirect(tx, {
        oldPath: '/kategori/kopi-lawas',
        newPath: '/kategori/kopi',
        source: 'MANUAL',
      }),
    );
    assert.deepEqual(await getCategoryPage(sfCall(sa), { slug: 'kopi-lawas' }), {
      kind: 'REDIRECT',
      to: '/kategori/kopi',
    });
    await appTx(A, async (tx) => {
      await recordSlugRedirect(tx, {
        oldPath: '/produk/rd-x',
        newPath: '/produk/rd-hilang',
        source: 'MANUAL',
      });
      await recordGoneRedirect(tx, {
        path: '/produk/rd-hilang',
        fallbackPath: null,
        source: 'AUTO_DELETE',
      });
    });
    assert.deepEqual(await page('rd-hilang'), { kind: 'GONE' });
    assert.deepEqual(await page('rd-x'), { kind: 'GONE' });

    const { rows: ev } = await q(
      `SELECT payload->'payload' AS p FROM outbox_events
        WHERE event_type = 'product.slug_changed' AND aggregate_id = $1 ORDER BY recorded_at`,
      [p],
    );
    assert.deepEqual(
      ev.map((r) => [r.p.oldSlug, r.p.newSlug]),
      [
        ['rd-a', 'rd-b'],
        ['rd-b', 'rd-c'],
        ['rd-c', 'rd-a'],
      ],
    );
  });

  it('AT-SF-05: pencarian', async () => {
    const sa = await siteOf(host('a'));
    const ids = async (input) =>
      (await searchStorefront(sfCall(sa), input)).products.map((x) => x.id);
    assert.deepEqual(await ids({ q: 'cafe' }), [A.gayo], 'tanpa aksen');
    assert.deepEqual(await ids({ q: 'CAFÉ' }), [A.gayo], 'huruf besar + aksen');
    assert.deepEqual(await ids({ q: 'gay' }), [A.gayo], 'prefiks');
    assert.deepEqual(await ids({ q: 'cokelat' }), [A.gayo], 'deskripsi');
    assert.deepEqual(await ids({ q: 'cafe gaya' }), [A.gayo], 'salah ketik');
    assert.deepEqual(await ids({ q: 'arsip' }), [], 'tidak dapat dijual');
    assert.deepEqual(await ids({ q: 'draf' }), [], 'DRAFT');
    const inKopi = await ids({ q: 'teh', categorySlug: 'kopi' });
    assert.deepEqual(inKopi, [A.teh]);
    assert.deepEqual(await ids({ q: 'gula', categorySlug: 'kopi' }), []);
    assert.deepEqual(await ids({ q: 'teh', categorySlug: 'tidak-ada' }), []);
    await rejectsCode(searchStorefront(sfCall(sa), { q: '  ' }), 'BAD_REQUEST');
    await rejectsCode(searchStorefront(sfCall(sa), { q: 'x'.repeat(101) }), 'BAD_REQUEST');
    assert.deepEqual(await ids({ q: '%%%' }), [], 'tanpa token');
    // Huruf yang di-unaccent menjadi sintaks tsquery tidak boleh merusak kueri.
    for (const qq of ['ʼ', 'kopi ː', 'aːb', 'ŉ', "o'reilly", 'kopi & | ! ( )']) {
      await searchStorefront(sfCall(sa), { q: qq });
    }
  });

  it('AT-SF-05b: peringkat dan paginasi pencarian/kategori', async () => {
    const t = await tenant();
    const C = await company(t, 'rank');
    const catRobusta = await category(C, 'robusta', 'Robusta');
    const sc = await siteOf(host('rank'));
    const byName = await product(C, { slug: 'robusta-lampung', name: 'Robusta Lampung' });
    const byCat = await product(C, {
      slug: 'biji-pilihan',
      name: 'Biji Pilihan',
      categoryId: catRobusta,
    });
    const byDesc = await product(C, {
      slug: 'kopi-tubruk',
      name: 'Kopi Tubruk',
      description: 'campuran robusta',
    });
    for (const p of [byName, byCat, byDesc]) await sku(C, p, { price: '1000', track: false });
    const r = await searchStorefront(sfCall(sc), { q: 'robusta' });
    assert.deepEqual(
      r.products.map((p) => p.id),
      [byName, byCat, byDesc],
      'nama > kategori > deskripsi',
    );
    // Halaman di luar akhir tetap melaporkan total sebenarnya dan tidak beralih ke trigram.
    const p2 = await searchStorefront(sfCall(sc), { q: 'robusta', page: 2 });
    assert.deepEqual(p2.products, []);
    assert.equal(p2.total, 3);
    const c5 = await getCategoryPage(sfCall(sc), { slug: 'robusta', page: 5 });
    assert.equal(c5.kind, 'FOUND');
    assert.deepEqual(c5.products, []);
    assert.equal(c5.total, 1);
  });

  it('AT-SF-06: sitemap', async () => {
    const sa = await siteOf(host('a'));
    const sm = await getSitemap(sfCall(sa));
    assert.equal(sm.kind, 'URLS');
    const paths = sm.entries.map((e) => e.path);
    assert.equal(paths[0], '/');
    for (const p of [
      '/kategori/kopi',
      '/produk/kopi-gayo',
      '/produk/teh-hijau',
      '/produk/gula-aren',
    ]) {
      assert.ok(paths.includes(p), p);
    }
    for (const p of ['/kategori/lama', '/produk/arsip', '/produk/draf', '/produk/tanpa-harga']) {
      assert.ok(!paths.includes(p), p);
    }
    assert.equal(sm.entries[0].updatedAt, null, 'beranda tanpa lastmod');

    // Pemecahan: ukuran halaman kecil agar indeks terbentuk tanpa 10.000 baris.
    assert.deepEqual(sitemapWindow(1, 10_000), { offset: 0, limit: 9_999 });
    assert.deepEqual(sitemapWindow(2, 10_000), { offset: 9_999, limit: 10_000 });
    const total = paths.length; // termasuk beranda
    const size = 3;
    const pages = Math.ceil(total / size);
    assert.deepEqual(await getSitemap(sfCall(sa), {}, size), { kind: 'INDEX', pages });
    const all = [];
    for (let n = 1; n <= pages; n += 1) {
      const part = await getSitemap(sfCall(sa), { page: n }, size);
      assert.equal(part.kind, 'URLS');
      assert.ok(part.entries.length <= size);
      all.push(...part.entries.map((e) => e.path));
    }
    assert.deepEqual(all, paths, 'gabungan halaman = daftar penuh, tanpa duplikat/lompatan');
    assert.deepEqual(await getSitemap(sfCall(sa), { page: pages + 1 }, size), {
      kind: 'NOT_FOUND',
    });
    assert.equal(isValidEan13('8991234567891'), true);
    assert.equal(isValidEan13('8991234567890'), false, 'digit periksa salah');
    assert.equal(isValidEan13('899123456789'), false);
  });

  it('AT-SF-09: liveOffer', async () => {
    const sa = await siteOf(host('a'));
    const live = await product(A, { slug: `live-${RUN}`, name: 'Live' });
    const liveSku = await sku(A, live, { price: '12000', stock: 0 });
    const offers = await getLiveOffers(sfCall(sa), { skuIds: [A.gayoSku, liveSku, A.gulaSku] });
    const by = Object.fromEntries(offers.map((o) => [o.skuId, o]));
    assert.deepEqual(by[A.gayoSku], { skuId: A.gayoSku, price: '50000.0000', status: 'IN_STOCK' });
    assert.equal(by[liveSku].status, 'OUT_OF_STOCK');
    assert.equal(by[A.gulaSku].status, 'IN_STOCK');
    // Stok berubah → nilai berikutnya ikut berubah (tanpa cache).
    await q(`UPDATE inventory_balances SET quantity_on_hand = 3 WHERE sku_id = $1`, [liveSku]);
    const again = await getLiveOffers(sfCall(sa), { skuIds: [liveSku] });
    assert.equal(again[0].status, 'IN_STOCK');
    for (const bad of [[], ['bukan-uuid'], [A.gayoSku, A.gayoSku], Array(51).fill(randomUUID())]) {
      await rejectsCode(getLiveOffers(sfCall(sa), { skuIds: bad }), 'BAD_REQUEST');
    }
  });

  it('AT-SF-11: paritas pricing_sku_has_price dengan resolvePricesInTx', async () => {
    const fx = await company(await tenant(), 'parity');
    const site = await siteOf(host('parity'));
    const now = new Date();
    const past = new Date(now.getTime() - 86_400_000);
    const future = new Date(now.getTime() + 86_400_000);
    const p = await product(fx, { slug: `par-${RUN}`, name: 'Paritas' });
    const pArchived = await product(fx, {
      slug: `par-ars-${RUN}`,
      name: 'Paritas arsip',
      status: 'ARCHIVED',
    });
    const list = async (channelId, status = 'ACTIVE') => {
      const id = randomUUID();
      await q(
        `INSERT INTO price_lists (id, tenant_id, company_id, channel_id, name, status, activated_at, created_by)
         VALUES ($1, $2, $3, $4, 'PL', $5, CASE WHEN $5 = 'ACTIVE' THEN now() END, $6)`,
        [id, fx.tenantId, fx.co, channelId, status, ACTOR],
      );
      return id;
    };
    const item = (listId, skuId, from, until = null) =>
      q(
        `INSERT INTO price_list_items (id, tenant_id, company_id, price_list_id, sku_id, price,
            effective_from, effective_until, created_by)
         VALUES ($1, $2, $3, $4, $5, 1000, $6, $7, $8)`,
        [randomUUID(), fx.tenantId, fx.co, listId, skuId, from, until, ACTOR],
      );
    const def = await list(null);
    const ch = await list(fx.channel);
    const draftList = await list(fx.channel, 'DRAFT');
    const cases = {
      base: await sku(fx, p, { price: '5' }),
      none: await sku(fx, p),
      defaultItem: await sku(fx, p),
      channelItem: await sku(fx, p),
      expired: await sku(fx, p),
      future: await sku(fx, p),
      draftListOnly: await sku(fx, p),
      baseExpired: await sku(fx, p, { price: '7' }),
      inactive: await sku(fx, p, { price: '5', status: 'INACTIVE' }),
      deleted: await sku(fx, p, { price: '5' }),
      productArchived: await sku(fx, pArchived, { price: '5' }),
    };
    await item(def, cases.defaultItem, past);
    await item(ch, cases.channelItem, past);
    await item(def, cases.expired, new Date(now.getTime() - 2 * 86_400_000), past);
    await item(def, cases.baseExpired, new Date(now.getTime() - 2 * 86_400_000), past);
    await item(def, cases.future, future);
    await item(draftList, cases.draftListOnly, past);
    await q(`UPDATE skus SET deleted_at = now() WHERE id = $1`, [cases.deleted]);

    for (const channelId of [fx.channel, null]) {
      for (const at of [now, new Date(future.getTime() + 1000)]) {
        const result = await withStorefrontContext(pool, site, randomUUID(), async (tx) => {
          const ids = Object.values(cases);
          const ts = await resolvePricesInTx(tx, { skuIds: ids, channelId, at });
          const { rows } = await tx.query(
            `SELECT id, pricing_sku_has_price($1, $2, id, $3, $4) AS ok
               FROM unnest($5::uuid[]) AS id`,
            [fx.tenantId, fx.co, channelId, at, ids],
          );
          return { ts, sql: new Map(rows.map((r) => [r.id, r.ok])) };
        });
        for (const [name, id] of Object.entries(cases)) {
          const ts = result.ts.find((r) => r.skuId === id).sellable;
          assert.equal(
            result.sql.get(id),
            ts,
            `${name} channel=${channelId !== null} at=${at.toISOString()}`,
          );
        }
      }
    }
  });
});
