/**
 * R1a S2a — migration 0015 (storefront publik).
 * Kontrak: docs/contracts/r1a/08-erd-storefront.md §1, §2, §8.
 *
 *   AT-SF-M1     Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent; backfill
 *                search_document produk lama.
 *   AT-SF-M2     search_document: unaccent + lower, bobot A/B/C; ganti nama kategori/brand
 *                menyegarkan dokumen; index trigram pada nama dapat dipakai `%`.
 *   AT-SF-M3     redirects: CHECK pola path, 301/410, tidak menunjuk diri sendiri; unik per
 *                storefront; RLS memisahkan company dan tenant.
 *   AT-SF-M4     pricing_sku_has_price: base price, list default, list channel (dan fallback ke
 *                default), rentang efektif, list DRAFT/ARCHIVED, SKU/produk nonaktif/dihapus;
 *                tunduk RLS pemanggil (SECURITY INVOKER). Paritas dengan resolvePricesInTx
 *                (AT-SF-11) diuji di PR domain S2a.
 *   AT-SF-01 [K] resolve_storefront_by_host_v2: hanya domain ACTIVE, storefront/company ACTIVE;
 *                konteks dari storefronts; tenant SUSPENDED/OFFBOARDING dikembalikan dengan
 *                statusnya, PROVISIONING/CLOSED tidak.
 *   AT-SF-12 [K] Fungsi SECURITY DEFINER baru: milik solva_resolver, search_path terkunci,
 *                tanpa EXECUTE PUBLIC; outbox_pending_tenants hanya ID tenant PENDING/FAILED
 *                jatuh tempo, tanpa duplikat, urut event tertua, dibatasi.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0015_storefront_public.test.mjs
 */
import process from 'node:process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const { Client } = pg;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL wajib di-set');
  process.exit(2);
}

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const FILE = '0015_storefront_public.sql';
const DB_MAIN = `solva_sf_${process.pid}`;
const ACTOR = randomUUID();
const PLAN = randomUUID();

let admin;
let db;
let dbUrl;
/** Fixture per company: { tenant, co, channel, storefront, uom, category, brand }. */
const F = {};
let preProduct;

function migrationSql(file) {
  return readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

async function rejects(promise, constraint, label) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.constraint, constraint, `${label}: ${e.message}`);
    return true;
  });
}

/** Jalankan fn sebagai app_rw dengan konteks yang diberikan, selalu ROLLBACK. */
async function asApp(ctx, fn) {
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE app_rw');
    if (ctx.tenant) await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenant]);
    if (ctx.company) await db.query(`SELECT set_config('app.company_id', $1, true)`, [ctx.company]);
    return await fn();
  } finally {
    await db.query('ROLLBACK');
  }
}

async function seedTenant(key, tenantStatus = 'ACTIVE') {
  const tenant = randomUUID();
  await db.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, $4)`,
    [tenant, `sf-${key}-${tenant.slice(0, 6)}`, PLAN, tenantStatus],
  );
  return tenant;
}

async function seedCompany(
  key,
  tenant,
  { domain, domainStatus = 'ACTIVE', sfStatus = 'ACTIVE' } = {},
) {
  const co = randomUUID();
  const channel = randomUUID();
  const storefront = randomUUID();
  const uom = randomUUID();
  const category = randomUUID();
  const brand = randomUUID();
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
    [co, tenant, `PT SF ${key}`, ACTOR],
  );
  await db.query(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'WEBSITE', 'Web', $4)`,
    [channel, tenant, co, ACTOR],
  );
  await db.query(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [storefront, tenant, co, channel, `Toko ${key}`, sfStatus, ACTOR],
  );
  if (domain) {
    await db.query(
      `INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type,
          status, is_primary, verified_at, activated_at, created_by)
       VALUES ($1, $2, $3, $4, $5, 'PLATFORM_SUBDOMAIN', $6, true, now(),
          CASE WHEN $6 = 'ACTIVE' THEN now() END, $7)`,
      [randomUUID(), tenant, co, storefront, domain, domainStatus, ACTOR],
    );
  }
  await db.query(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
    [uom, tenant, co, ACTOR],
  );
  await db.query(
    `INSERT INTO categories (id, tenant_id, company_id, name, slug, created_by)
     VALUES ($1, $2, $3, 'Kopi Robusta', 'kopi-robusta', $4)`,
    [category, tenant, co, ACTOR],
  );
  await db.query(
    `INSERT INTO brands (id, tenant_id, company_id, name, slug, created_by)
     VALUES ($1, $2, $3, 'Nusantara', 'nusantara', $4)`,
    [brand, tenant, co, ACTOR],
  );
  return { tenant, co, channel, storefront, uom, category, brand };
}

async function product(fx, { name, slug, description = null, status = 'ACTIVE' }) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, description,
        primary_category_id, brand_id, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [id, fx.tenant, fx.co, name, slug, description, fx.category, fx.brand, status, ACTOR],
  );
  return id;
}

async function sku(fx, productId, { basePrice = null, status = 'ACTIVE' } = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
        base_price, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9)`,
    [id, fx.tenant, fx.co, productId, `SKU-${id.slice(0, 8)}`, fx.uom, basePrice, status, ACTOR],
  );
  return id;
}

async function priceList(fx, channelId) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO price_lists (id, tenant_id, company_id, channel_id, name, status, activated_at, created_by)
     VALUES ($1, $2, $3, $4, 'PL', 'ACTIVE', now(), $5)`,
    [id, fx.tenant, fx.co, channelId, ACTOR],
  );
  return id;
}

async function item(fx, listId, skuId, from, until = null) {
  await db.query(
    `INSERT INTO price_list_items (id, tenant_id, company_id, price_list_id, sku_id, price,
        effective_from, effective_until, created_by)
     VALUES ($1, $2, $3, $4, $5, 10000, $6, $7, $8)`,
    [randomUUID(), fx.tenant, fx.co, listId, skuId, from, until, ACTOR],
  );
}

const hasPrice = (fx, skuId, channelId, at = new Date()) =>
  db
    .query(`SELECT pricing_sku_has_price($1, $2, $3, $4, $5) AS ok`, [
      fx.tenant,
      fx.co,
      skuId,
      channelId,
      at,
    ])
    .then((r) => r.rows[0].ok);

before(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin.query(`CREATE DATABASE ${DB_MAIN}`);
  const target = new URL(url);
  target.pathname = `/${DB_MAIN}`;
  dbUrl = target.toString();
  db = new Client({ connectionString: dbUrl });
  await db.connect();
  const files = readdirSync(MIGRATIONS)
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0015')
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'SF')`, [
    PLAN,
    `SF-${PLAN.slice(0, 6)}`,
  ]);
  const tA = await seedTenant('a');
  F.A1 = await seedCompany('A1', tA, { domain: `a1-${process.pid}.solva.test` });
  F.A2 = await seedCompany('A2', tA, { domain: `a2-${process.pid}.solva.test` });
  // Produk yang ada sebelum 0015: wajib ter-backfill.
  preProduct = await product(F.A1, { name: 'Kopi Lama', slug: 'kopi-lama' });
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

test('AT-SF-M1: migrator wajib superuser; idempotent; backfill search_document', async () => {
  const role = `sf_plain_${process.pid}`;
  await db.query(`CREATE ROLE ${role} LOGIN PASSWORD 'x'`);
  await db.query(`GRANT ALL ON SCHEMA public TO ${role}`);
  const plain = new URL(dbUrl);
  plain.username = role;
  plain.password = 'x';
  const pc = new Client({ connectionString: plain.toString() });
  await pc.connect();
  await assert.rejects(pc.query(migrationSql(FILE)), /wajib superuser atau BYPASSRLS/);
  await pc.end();
  await db.query(`DROP OWNED BY ${role}`);
  await db.query(`DROP ROLE ${role}`);

  await db.query(migrationSql(FILE));
  await db.query(migrationSql(FILE));
  const { rows } = await db.query(
    `SELECT search_document @@ to_tsquery('simple', 'lama') AS hit FROM products WHERE id = $1`,
    [preProduct],
  );
  assert.equal(rows[0].hit, true);
});

test('AT-SF-M2: search_document unaccent/bobot; ganti nama kategori/brand menyegarkan', async () => {
  const p = await product(F.A1, {
    name: 'Café Gayo Arabika',
    slug: 'cafe-gayo-arabika',
    description: 'Rasa cokelat dan karamel',
  });
  const doc = async (q) =>
    (
      await db.query(
        `SELECT search_document @@ to_tsquery('simple', storefront_unaccent(lower($2))) AS hit
           FROM products WHERE id = $1`,
        [p, q],
      )
    ).rows[0].hit;
  assert.equal(await doc('cafe'), true, 'tanpa aksen cocok dengan beraksen');
  assert.equal(await doc('CAFÉ'), true, 'huruf besar + aksen');
  assert.equal(await doc('karamel'), true, 'deskripsi (C)');
  assert.equal(await doc('robusta'), true, 'kategori (B)');
  assert.equal(await doc('nusantara'), true, 'brand (B)');

  const { rows: w } = await db.query(
    `SELECT ts_rank(search_document, to_tsquery('simple', 'gayo')) >
            ts_rank(search_document, to_tsquery('simple', 'karamel')) AS name_heavier
       FROM products WHERE id = $1`,
    [p],
  );
  assert.equal(w[0].name_heavier, true, 'nama (A) berbobot lebih dari deskripsi (C)');

  const { rows: wb } = await db.query(
    `SELECT ts_rank(search_document, to_tsquery('simple', 'robusta')) >
            ts_rank(search_document, to_tsquery('simple', 'karamel')) AS cat_heavier
       FROM products WHERE id = $1`,
    [p],
  );
  assert.equal(wb[0].cat_heavier, true, 'kategori (B) berbobot lebih dari deskripsi (C)');

  // Tulis langsung search_document selalu dihitung ulang oleh trigger.
  await db.query(
    `UPDATE products SET search_document = to_tsvector('simple', 'spam') WHERE id = $1`,
    [p],
  );
  assert.equal(await doc('spam'), false, 'teks palsu tidak tersimpan');
  assert.equal(await doc('gayo'), true);

  // Jalur nyata: app_rw di bawah RLS, trigger INVOKER membaca kategori/brand company sendiri.
  const viaApp = await asApp({ tenant: F.A1.tenant, company: F.A1.co }, async () => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO products (id, tenant_id, company_id, name, slug, primary_category_id, brand_id,
          created_by)
       VALUES ($1, $2, $3, 'Teh Melati', 'teh-melati', $4, $5, $6)`,
      [id, F.A1.tenant, F.A1.co, F.A1.category, F.A1.brand, ACTOR],
    );
    await db.query(`UPDATE categories SET name = 'Minuman Seduh' WHERE id = $1`, [F.A1.category]);
    const { rows: r } = await db.query(
      `SELECT search_document @@ to_tsquery('simple', 'melati') AS name,
              search_document @@ to_tsquery('simple', 'seduh') AS cat
         FROM products WHERE id = $1`,
      [id],
    );
    return r[0];
  });
  assert.deepEqual(viaApp, { name: true, cat: true }, 'app_rw: insert + rename kategori');

  await db.query(`UPDATE categories SET name = 'Kopi Spesialti' WHERE id = $1`, [F.A1.category]);
  await db.query(`UPDATE brands SET name = 'Merapi' WHERE id = $1`, [F.A1.brand]);
  assert.equal(await doc('spesialti'), true, 'nama kategori baru');
  assert.equal(await doc('merapi'), true, 'nama brand baru');
  assert.equal(await doc('nusantara'), false, 'nama brand lama hilang');

  // Toleransi salah ketik lewat trigram pada nama.
  const { rows: t } = await db.query(
    `SELECT id FROM products
      WHERE storefront_unaccent(lower(name)) % storefront_unaccent(lower('cafe gayo arabka'))`,
  );
  assert.ok(
    t.some((r) => r.id === p),
    'salah ketik satu huruf tetap ditemukan',
  );
  const { rows: ix } = await db.query(
    `SELECT indexname FROM pg_indexes
      WHERE tablename = 'products' AND indexname IN ('products_search_document_idx','products_name_trgm_idx')`,
  );
  assert.equal(ix.length, 2);
});

test('AT-SF-M3: redirects CHECK, unik, RLS', async () => {
  const ins = (fx, from, to, code, source = 'AUTO_SLUG') =>
    db.query(
      `INSERT INTO redirects (id, tenant_id, company_id, storefront_id, from_path, to_path,
          status_code, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [randomUUID(), fx.tenant, fx.co, fx.storefront, from, to, code, source],
    );
  await ins(F.A1, '/produk/kopi-a', '/produk/kopi-b', 301);
  await ins(F.A1, '/produk/kopi-x', null, 410, 'AUTO_DELETE');
  await rejects(ins(F.A1, '/produk/kopi-a', '/produk/kopi-c', 301), 'redirects_from_uq', 'unik');
  await rejects(
    ins(F.A1, '/produk/kopi-z', '/produk/kopi-z', 301),
    'redirects_not_self_ck',
    'diri',
  );
  await rejects(ins(F.A1, '/produk/kopi-y', null, 301), 'redirects_status_ck', '301 tanpa tujuan');
  await rejects(
    ins(F.A1, '/produk/kopi-w', '/produk/kopi-b', 410),
    'redirects_status_ck',
    '410 bertujuan',
  );
  await rejects(ins(F.A1, '/blog/kopi', '/produk/kopi-b', 301), 'redirects_from_path_ck', 'pola');
  await rejects(
    ins(F.A1, '/produk/Kopi', '/produk/kopi-b', 301),
    'redirects_from_path_ck',
    'huruf besar',
  );
  await rejects(
    ins(F.A1, '/produk/kopi-v', 'https://x.test/', 301),
    'redirects_to_path_ck',
    'URL luar',
  );
  await rejects(
    ins(F.A1, '/produk/kopi-u', '/produk/kopi-b', 301, 'LAIN'),
    'redirects_source_ck',
    'source',
  );
  // Storefront company lain dengan company A1 → FK komposit menolak.
  await assert.rejects(
    db.query(
      `INSERT INTO redirects (id, tenant_id, company_id, storefront_id, from_path, to_path,
          status_code, source)
       VALUES ($1, $2, $3, $4, '/produk/silang', '/produk/x', 301, 'MANUAL')`,
      [randomUUID(), F.A1.tenant, F.A1.co, F.A2.storefront],
    ),
    (e) => e.constraint === 'redirects_storefront_fk',
  );

  const count = () => db.query(`SELECT count(*)::int AS n FROM redirects`).then((r) => r.rows[0].n);
  assert.equal(await asApp({ tenant: F.A1.tenant, company: F.A1.co }, count), 2);
  assert.equal(await asApp({ tenant: F.A2.tenant, company: F.A2.co }, count), 0, 'company lain');
  assert.equal(await asApp({ tenant: randomUUID() }, count), 0, 'tenant lain');
  assert.equal(await asApp({}, count), 0, 'tanpa konteks fail-closed');
  // app_rw tidak dapat menulis ke company lain dari konteks A2.
  await asApp({ tenant: F.A2.tenant, company: F.A2.co }, async () => {
    await assert.rejects(
      ins(F.A1, '/produk/kopi-q', '/produk/kopi-b', 301),
      (e) => e.code === '42501',
    );
  });
});

test('AT-SF-M4: pricing_sku_has_price', async () => {
  const fx = F.A2;
  const p = await product(fx, { name: 'Teh', slug: 'teh' });
  const sBase = await sku(fx, p, { basePrice: '5000' });
  const sNone = await sku(fx, p);
  const sDef = await sku(fx, p);
  const sCh = await sku(fx, p);
  const sExpired = await sku(fx, p);
  const sFuture = await sku(fx, p);
  const sInactive = await sku(fx, p, { basePrice: '5000', status: 'INACTIVE' });
  const def = await priceList(fx, null);
  const ch = await priceList(fx, fx.channel);
  const now = new Date();
  const past = new Date(now.getTime() - 86400000);
  const future = new Date(now.getTime() + 86400000);
  await item(fx, def, sDef, past);
  await item(fx, ch, sCh, past);
  await item(fx, def, sExpired, new Date(now.getTime() - 2 * 86400000), past);
  await item(fx, def, sFuture, future);

  assert.equal(await hasPrice(fx, sBase, fx.channel), true, 'base price');
  assert.equal(await hasPrice(fx, sNone, fx.channel), false, 'tanpa harga');
  assert.equal(await hasPrice(fx, sDef, null), true, 'list default tanpa channel');
  assert.equal(await hasPrice(fx, sCh, fx.channel), true, 'list channel');
  assert.equal(await hasPrice(fx, sCh, null), false, 'list channel tidak berlaku tanpa channel');
  assert.equal(await hasPrice(fx, sExpired, fx.channel), false, 'item kedaluwarsa');
  assert.equal(await hasPrice(fx, sFuture, fx.channel), false, 'item belum berlaku');
  assert.equal(
    await hasPrice(fx, sFuture, fx.channel, new Date(future.getTime() + 1000)),
    true,
    'at',
  );
  assert.equal(await hasPrice(fx, sInactive, fx.channel), false, 'SKU nonaktif');
  assert.equal(await hasPrice(fx, sDef, fx.channel), true, 'list channel tanpa item → default');
  // base_price tetap berlaku walau item list kedaluwarsa.
  const sBaseExpired = await sku(fx, p, { basePrice: '7000' });
  await item(fx, def, sBaseExpired, new Date(now.getTime() - 2 * 86400000), past);
  assert.equal(await hasPrice(fx, sBaseExpired, fx.channel), true, 'base + item kedaluwarsa');
  // Item di list DRAFT/ARCHIVED tidak dihitung.
  const sDraftList = await sku(fx, p);
  const draftList = randomUUID();
  await db.query(
    `INSERT INTO price_lists (id, tenant_id, company_id, channel_id, name, status, created_by)
     VALUES ($1, $2, $3, $4, 'Draf', 'DRAFT', $5)`,
    [draftList, fx.tenant, fx.co, fx.channel, ACTOR],
  );
  await item(fx, draftList, sDraftList, past);
  assert.equal(await hasPrice(fx, sDraftList, fx.channel), false, 'item list DRAFT');
  await db.query(`UPDATE price_lists SET status = 'ARCHIVED' WHERE id = $1`, [draftList]);
  assert.equal(await hasPrice(fx, sDraftList, fx.channel), false, 'item list ARCHIVED');
  // SKU dihapus.
  const sDeleted = await sku(fx, p, { basePrice: '5000' });
  await db.query(`UPDATE skus SET deleted_at = now() WHERE id = $1`, [sDeleted]);
  assert.equal(await hasPrice(fx, sDeleted, fx.channel), false, 'SKU dihapus');
  // Produk DRAFT, ARCHIVED, dihapus.
  for (const [col, val, label] of [
    ['status', 'DRAFT', 'produk DRAFT'],
    ['status', 'ARCHIVED', 'produk diarsipkan'],
  ]) {
    await db.query(`UPDATE products SET ${col} = $2 WHERE id = $1`, [p, val]);
    assert.equal(await hasPrice(fx, sBase, fx.channel), false, label);
  }
  await db.query(`UPDATE products SET status = 'ACTIVE', deleted_at = now() WHERE id = $1`, [p]);
  assert.equal(await hasPrice(fx, sBase, fx.channel), false, 'produk dihapus');
  await db.query(`UPDATE products SET deleted_at = NULL WHERE id = $1`, [p]);

  // SECURITY INVOKER: dari konteks company lain, SKU tidak terlihat → false.
  const fromOther = await asApp({ tenant: F.A1.tenant, company: F.A1.co }, () =>
    hasPrice(fx, sBase, fx.channel),
  );
  assert.equal(fromOther, false);
  const fromOwn = await asApp({ tenant: fx.tenant, company: fx.co }, () =>
    hasPrice(fx, sBase, fx.channel),
  );
  assert.equal(fromOwn, true);
});

test('AT-SF-01 [K]: resolve_storefront_by_host_v2', async () => {
  const resolve = (host) =>
    asApp({}, () =>
      db.query(`SELECT * FROM resolve_storefront_by_host_v2($1)`, [host]).then((r) => r.rows),
    );
  const a1 = await resolve(`A1-${process.pid}.solva.test`);
  assert.equal(a1.length, 1, 'host case-insensitive');
  assert.deepEqual(
    {
      tenant: a1[0].tenant_id,
      company: a1[0].company_id,
      storefront: a1[0].storefront_id,
      channel: a1[0].channel_id,
      status: a1[0].tenant_status,
      primary: a1[0].is_primary,
    },
    {
      tenant: F.A1.tenant,
      company: F.A1.co,
      storefront: F.A1.storefront,
      channel: F.A1.channel,
      status: 'ACTIVE',
      primary: true,
    },
  );
  assert.deepEqual(await resolve('tidak-ada.solva.test'), []);

  const tV = await seedTenant('v');
  await seedCompany('V', tV, { domain: `v-${process.pid}.solva.test`, domainStatus: 'VERIFIED' });
  assert.deepEqual(await resolve(`v-${process.pid}.solva.test`), [], 'domain VERIFIED → kosong');

  const tD = await seedTenant('d');
  await seedCompany('D', tD, { domain: `d-${process.pid}.solva.test`, sfStatus: 'DISABLED' });
  assert.deepEqual(await resolve(`d-${process.pid}.solva.test`), [], 'storefront DISABLED');

  const tS = await seedTenant('s', 'SUSPENDED');
  await seedCompany('S', tS, { domain: `s-${process.pid}.solva.test` });
  const s = await resolve(`s-${process.pid}.solva.test`);
  assert.equal(s.length, 1);
  assert.equal(s[0].tenant_status, 'SUSPENDED');

  const tO = await seedTenant('o', 'OFFBOARDING');
  await seedCompany('O', tO, { domain: `o-${process.pid}.solva.test` });
  const o = await resolve(`o-${process.pid}.solva.test`);
  assert.equal(o.length, 1);
  assert.equal(o[0].tenant_status, 'OFFBOARDING');

  for (const st of ['PROVISIONING', 'CLOSED']) {
    const t = await seedTenant(st.toLowerCase(), st);
    await seedCompany(st, t, { domain: `${st.toLowerCase()}-${process.pid}.solva.test` });
    assert.deepEqual(
      await resolve(`${st.toLowerCase()}-${process.pid}.solva.test`),
      [],
      `tenant ${st}`,
    );
  }

  const tC = await seedTenant('c');
  const cs = await seedCompany('CS', tC, { domain: `cs-${process.pid}.solva.test` });
  for (const st of ['SUSPENDED', 'CLOSED']) {
    await db.query(`UPDATE companies SET status = $2 WHERE id = $1`, [cs.co, st]);
    assert.deepEqual(await resolve(`cs-${process.pid}.solva.test`), [], `company ${st}`);
  }

  // Resolver 0001 tidak berubah: tenant SUSPENDED tetap tidak dikembalikan.
  const old = await asApp({}, () =>
    db
      .query(`SELECT * FROM resolve_storefront_by_host($1)`, [`s-${process.pid}.solva.test`])
      .then((r) => r.rows),
  );
  assert.deepEqual(old, []);
});

test('AT-SF-12 [K]: SECURITY DEFINER baru terkunci; outbox_pending_tenants hanya ID tenant', async () => {
  const { rows } = await db.query(
    `SELECT p.oid::regprocedure::text AS sig, pg_get_userbyid(p.proowner) AS owner,
            p.prosecdef, p.proconfig,
            has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
            has_function_privilege('app_rw', p.oid, 'EXECUTE') AS app_exec
       FROM pg_proc p
      WHERE p.proname IN ('resolve_storefront_by_host_v2', 'outbox_pending_tenants')`,
  );
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.equal(r.owner, 'solva_resolver', r.sig);
    assert.equal(r.prosecdef, true, r.sig);
    assert.ok(r.proconfig.includes('search_path=pg_catalog, public, pg_temp'), r.sig);
    assert.equal(r.public_exec, false, r.sig);
    assert.equal(r.app_exec, true, r.sig);
  }
  // Fungsi INVOKER tidak menjadi DEFINER.
  const { rows: inv } = await db.query(
    `SELECT proname, prosecdef FROM pg_proc
      WHERE proname IN ('pricing_sku_has_price', 'storefront_unaccent', 'product_search_document')`,
  );
  for (const r of inv) assert.equal(r.prosecdef, false, r.proname);

  const { rows: priv } = await db.query(
    `SELECT has_column_privilege('solva_resolver', 'outbox_events', 'payload', 'SELECT') AS payload,
            has_column_privilege('solva_resolver', 'outbox_events', 'tenant_id', 'SELECT') AS tenant`,
  );
  assert.deepEqual(priv[0], { payload: false, tenant: true }, 'resolver tidak membaca payload');

  const { rows: cols } = await db.query(
    `SELECT pg_get_function_result('outbox_pending_tenants(integer)'::regprocedure) AS res`,
  );
  assert.equal(cols[0].res, 'SETOF uuid');

  // Satu tenant per kondisi event; hanya PENDING/FAILED jatuh tempo yang terlihat.
  const event = async (tenant, co, status, nextAttemptAt, recordedAt = new Date()) => {
    // Kolom pengiriman diubah lewat UPDATE (guard append-only hanya menjaga kolom domain).
    const id = randomUUID();
    await db.query(
      `INSERT INTO outbox_events (id, tenant_id, company_id, event_type, event_version,
          aggregate_type, aggregate_id, payload, occurred_at, recorded_at)
       VALUES ($1, $2, $3, 'product.updated', 1, 'product', $4, '{}'::jsonb, $5, $5)`,
      [id, tenant, co, preProduct, recordedAt],
    );
    if (status !== 'PENDING' || nextAttemptAt) {
      await db.query(
        `UPDATE outbox_events SET status = $2, next_attempt_at = $3,
            published_at = CASE WHEN $2 = 'PUBLISHED' THEN now() END WHERE id = $1`,
        [id, status, nextAttemptAt],
      );
    }
  };
  const cases = {};
  for (const [key, status, next, ageMin] of [
    ['pending', 'PENDING', null, 30],
    ['failedDue', 'FAILED', new Date(Date.now() - 60000), 20],
    ['failedLater', 'FAILED', new Date(Date.now() + 3600000), 10],
    ['published', 'PUBLISHED', null, 5],
    ['dead', 'DEAD_LETTER', null, 5],
  ]) {
    const t = await seedTenant(`ob-${key.toLowerCase()}`);
    const c = await seedCompany(`OB-${key}`, t);
    cases[key] = t;
    await event(t, c.co, status, next, new Date(Date.now() - ageMin * 60000));
  }
  // Dua event tenant yang sama → satu baris (GROUP BY).
  const tDup = await seedTenant('ob-dup');
  const cDup = await seedCompany('OB-dup', tDup);
  await event(tDup, cDup.co, 'PENDING', null, new Date(Date.now() - 40 * 60000));
  await event(tDup, cDup.co, 'PENDING', null, new Date(Date.now() - 40 * 60000));

  const pending = await asApp({}, async () => {
    const t = await db.query(`SELECT t FROM outbox_pending_tenants(1000) AS t`);
    const raw = await db.query(`SELECT count(*)::int AS n FROM outbox_events`);
    return { tenants: t.rows.map((r) => r.t), raw: raw.rows[0].n };
  });
  assert.equal(pending.raw, 0, 'app_rw tanpa konteks tidak melihat outbox');
  assert.deepEqual(
    new Set(pending.tenants),
    new Set([cases.pending, cases.failedDue, tDup]),
    'hanya PENDING/FAILED jatuh tempo',
  );
  assert.equal(pending.tenants.length, 3, 'tanpa duplikat');
  // Urut event jatuh tempo tertua: tDup (40 menit) → pending (30) → failedDue (jatuh tempo 1 menit lalu).
  assert.deepEqual(pending.tenants, [tDup, cases.pending, cases.failedDue]);

  const one = await asApp({}, () =>
    db.query(`SELECT t FROM outbox_pending_tenants(1) AS t`).then((r) => r.rows.map((x) => x.t)),
  );
  assert.deepEqual(one, [tDup], 'limit 1 memberi tenant dengan event tertua');
  const zero = await asApp({}, () =>
    db.query(`SELECT count(*)::int AS n FROM outbox_pending_tenants(0)`).then((r) => r.rows[0].n),
  );
  assert.equal(zero, 1, 'limit < 1 dinaikkan menjadi 1');
});
