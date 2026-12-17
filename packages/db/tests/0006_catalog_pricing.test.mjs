/**
 * R1a-02 — migration 0006 (Katalog & UOM + Pricing).
 *
 * Membuktikan aturan kontrak docs/contracts/r1a/01-erd-katalog-pricing.md
 * LANGSUNG di PostgreSQL (bukan membaca teks migration):
 *   AT-CAT-01  SKU unik per company; company lain boleh memakai kode yang sama (FR-035).
 *   AT-CAT-02  FK komposit menolak SKU yang menunjuk produk/UOM milik company lain (ADR-008).
 *   AT-CAT-03  Varian SKU wajib milik produk yang sama.
 *   AT-CAT-04  Konversi UOM wajib > 0 dan tidak boleh sama dengan base UOM (FR-038).
 *   AT-CAT-05  Barcode unik per company; alt_text media wajib (FR-133).
 *   AT-PRC-01  Rentang efektif price_list_items tidak boleh tumpang tindih (3.1.5.1).
 *   AT-PRC-02  Satu price list ACTIVE default per company; satu ACTIVE per channel.
 *   AT-PRC-03  Harga negatif dan min_qty ≠ 1 (tier = R2) ditolak.
 *   AT-CAT-06  RLS: app_rw dengan konteks tenant A tidak melihat katalog tenant B.
 *
 * Prasyarat: bootstrap-roles + migration 0001…0006 sudah diterapkan.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0006_catalog_pricing.test.mjs
 *
 * Fixture dijalankan sebagai role privileged (agar sampai ke constraint),
 * kecuali uji RLS yang memakai SET ROLE app_rw.
 */
import process from 'node:process';
import console from 'node:console';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const { Client } = pg;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL wajib di-set');
  process.exit(2);
}

let db;

// Semua id berawalan ...0c06... supaya tidak bertabrakan dengan fixture lain.
const id = (n) => `01900000-0000-7000-8000-000000c06${String(n).padStart(3, '0')}`;
const PLAN = id(1);
const TENANT_A = id(2);
const TENANT_B = id(3);
const CO_A1 = id(4);
const CO_A2 = id(5);
const CO_B1 = id(6);
const ACTOR = id(7);
const UOM_A1 = id(10);
const UOM_A1_BOX = id(11);
const UOM_A2 = id(12);
const UOM_B1 = id(13);
const PROD_A1 = id(20);
const PROD_A1_OTHER = id(21);
const PROD_A2 = id(22);
const PROD_B1 = id(23);
const VAR_OTHER = id(30);
const SKU_A1 = id(40);
const CH_A1_WEB = id(50);
const CH_A1_MAN = id(51);

async function seedCompany(tenant, company, legal) {
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4) ON CONFLICT (id) DO NOTHING`,
    [company, tenant, legal, ACTOR],
  );
}
async function seedUom(uom, tenant, company, code) {
  await db.query(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, $4, $4, $5) ON CONFLICT (id) DO NOTHING`,
    [uom, tenant, company, code, ACTOR],
  );
}
async function seedProduct(prod, tenant, company, slug) {
  await db.query(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, created_by)
     VALUES ($1, $2, $3, $4, $4, $5) ON CONFLICT (id) DO NOTHING`,
    [prod, tenant, company, slug, ACTOR],
  );
}

before(async () => {
  db = new Client({ connectionString: url });
  await db.connect();
  await db.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, 'C06', 'R1a-02 fixture') ON CONFLICT (id) DO NOTHING`,
    [PLAN],
  );
  for (const [t, slug] of [
    [TENANT_A, 'c06-a'],
    [TENANT_B, 'c06-b'],
  ]) {
    await db.query(
      `INSERT INTO tenants (id, slug, name, plan_id, status)
       VALUES ($1, $2, $2, $3, 'ACTIVE') ON CONFLICT (id) DO NOTHING`,
      [t, slug, PLAN],
    );
  }
  await seedCompany(TENANT_A, CO_A1, 'PT C06 A1');
  await seedCompany(TENANT_A, CO_A2, 'PT C06 A2');
  await seedCompany(TENANT_B, CO_B1, 'PT C06 B1');
  await seedUom(UOM_A1, TENANT_A, CO_A1, 'PCS');
  await seedUom(UOM_A1_BOX, TENANT_A, CO_A1, 'BOX');
  await seedUom(UOM_A2, TENANT_A, CO_A2, 'PCS');
  await seedUom(UOM_B1, TENANT_B, CO_B1, 'PCS');
  await seedProduct(PROD_A1, TENANT_A, CO_A1, 'kopi-robusta');
  await seedProduct(PROD_A1_OTHER, TENANT_A, CO_A1, 'teh-hijau');
  await seedProduct(PROD_A2, TENANT_A, CO_A2, 'kopi-robusta');
  await seedProduct(PROD_B1, TENANT_B, CO_B1, 'kopi-robusta');
  await db.query(
    `INSERT INTO product_variants (id, tenant_id, company_id, product_id, name, created_by)
     VALUES ($1, $2, $3, $4, 'Varian teh', $5) ON CONFLICT (id) DO NOTHING`,
    [VAR_OTHER, TENANT_A, CO_A1, PROD_A1_OTHER, ACTOR],
  );
  await db.query(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, created_by)
     VALUES ($1, $2, $3, $4, 'KOPI-250', 'Kopi 250 g', $5, $6) ON CONFLICT (id) DO NOTHING`,
    [SKU_A1, TENANT_A, CO_A1, PROD_A1, UOM_A1, ACTOR],
  );
  for (const [ch, code] of [
    [CH_A1_WEB, 'WEBSITE'],
    [CH_A1_MAN, 'MANUAL'],
  ]) {
    await db.query(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, $4, $5) ON CONFLICT (id) DO NOTHING`,
      [ch, TENANT_A, CO_A1, code, ACTOR],
    );
  }
});

after(async () => {
  await db?.end().catch(() => {});
});

async function rejects(sql, params, code, message) {
  await assert.rejects(
    db.query(sql, params),
    (err) => {
      assert.equal(
        err.code,
        code,
        `${message}: SQLSTATE ${code} diharapkan, dapat ${err.code} (${err.message})`,
      );
      return true;
    },
    message,
  );
}

const insertSku = (skuId, tenant, company, product, uom, code, variant = null) =>
  db.query(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, variant_id, sku_code, name, base_uom_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8)`,
    [skuId, tenant, company, product, variant, code, uom, ACTOR],
  );

test('AT-CAT-01: kode SKU ganda dalam satu company ditolak', async () => {
  await rejects(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, created_by)
     VALUES ($1, $2, $3, $4, 'KOPI-250', 'dup', $5, $6)`,
    [id(41), TENANT_A, CO_A1, PROD_A1, UOM_A1, ACTOR],
    '23505',
    'SKU ganda per company DITERIMA',
  );
});

test('AT-CAT-01: kode SKU sama di company lain diterima', async () => {
  await insertSku(id(42), TENANT_A, CO_A2, PROD_A2, UOM_A2, 'KOPI-250');
  await insertSku(id(43), TENANT_B, CO_B1, PROD_B1, UOM_B1, 'KOPI-250');
});

test('AT-CAT-02: SKU menunjuk produk company lain ditolak (FK komposit)', async () => {
  await rejects(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, created_by)
     VALUES ($1, $2, $3, $4, 'X-1', 'x', $5, $6)`,
    [id(44), TENANT_A, CO_A1, PROD_A2, UOM_A1, ACTOR],
    '23503',
    'SKU lintas company DITERIMA',
  );
});

test('AT-CAT-02: SKU memakai UOM tenant lain ditolak (FK komposit)', async () => {
  await rejects(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, created_by)
     VALUES ($1, $2, $3, $4, 'X-2', 'x', $5, $6)`,
    [id(45), TENANT_A, CO_A1, PROD_A1, UOM_B1, ACTOR],
    '23503',
    'UOM lintas tenant DITERIMA',
  );
});

test('AT-CAT-03: varian milik produk lain ditolak', async () => {
  await rejects(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, variant_id, sku_code, name, base_uom_id, created_by)
     VALUES ($1, $2, $3, $4, $5, 'X-3', 'x', $6, $7)`,
    [id(46), TENANT_A, CO_A1, PROD_A1, VAR_OTHER, UOM_A1, ACTOR],
    '23503',
    'varian produk lain DITERIMA',
  );
});

test('AT-CAT-04: konversi UOM ≤ 0 ditolak', async () => {
  await rejects(
    `INSERT INTO sku_uom_conversions (id, tenant_id, company_id, sku_id, uom_id, conversion_to_base, created_by)
     VALUES ($1, $2, $3, $4, $5, 0, $6)`,
    [id(60), TENANT_A, CO_A1, SKU_A1, UOM_A1_BOX, ACTOR],
    '23514',
    'konversi 0 DITERIMA',
  );
});

test('AT-CAT-04: konversi ke base UOM sendiri ditolak; konversi valid diterima', async () => {
  await rejects(
    `INSERT INTO sku_uom_conversions (id, tenant_id, company_id, sku_id, uom_id, conversion_to_base, created_by)
     VALUES ($1, $2, $3, $4, $5, 1, $6)`,
    [id(61), TENANT_A, CO_A1, SKU_A1, UOM_A1, ACTOR],
    '23514',
    'konversi ke base UOM DITERIMA',
  );
  await db.query(
    `INSERT INTO sku_uom_conversions (id, tenant_id, company_id, sku_id, uom_id, conversion_to_base, created_by)
     VALUES ($1, $2, $3, $4, $5, 24, $6)`,
    [id(62), TENANT_A, CO_A1, SKU_A1, UOM_A1_BOX, ACTOR],
  );
});

test('AT-CAT-05: barcode ganda per company ditolak; alt_text kosong ditolak', async () => {
  await db.query(
    `INSERT INTO sku_barcodes (id, tenant_id, company_id, sku_id, barcode, created_by)
     VALUES ($1, $2, $3, $4, '8991234567890', $5)`,
    [id(70), TENANT_A, CO_A1, SKU_A1, ACTOR],
  );
  await rejects(
    `INSERT INTO sku_barcodes (id, tenant_id, company_id, sku_id, barcode, created_by)
     VALUES ($1, $2, $3, $4, '8991234567890', $5)`,
    [id(71), TENANT_A, CO_A1, SKU_A1, ACTOR],
    '23505',
    'barcode ganda DITERIMA',
  );
  await rejects(
    `INSERT INTO product_media (id, tenant_id, company_id, product_id, object_key, alt_text, created_by)
     VALUES ($1, $2, $3, $4, 'k/1.jpg', '   ', $5)`,
    [id(72), TENANT_A, CO_A1, PROD_A1, ACTOR],
    '23514',
    'alt_text kosong DITERIMA',
  );
});

const insertList = (listId, channel, status) =>
  db.query(
    `INSERT INTO price_lists (id, tenant_id, company_id, channel_id, name, status, activated_at, created_by)
     VALUES ($1, $2, $3, $4, 'PL', $5, CASE WHEN $5 = 'DRAFT' THEN NULL ELSE now() END, $6)`,
    [listId, TENANT_A, CO_A1, channel, status, ACTOR],
  );

test('AT-PRC-02: satu ACTIVE default per company, satu ACTIVE per channel', async () => {
  await insertList(id(80), null, 'ACTIVE');
  await assert.rejects(insertList(id(81), null, 'ACTIVE'), { code: '23505' });
  await insertList(id(82), CH_A1_WEB, 'ACTIVE');
  await assert.rejects(insertList(id(83), CH_A1_WEB, 'ACTIVE'), { code: '23505' });
  await insertList(id(84), CH_A1_MAN, 'ACTIVE');
  await insertList(id(85), null, 'DRAFT'); // DRAFT tidak dibatasi
});

const insertItem = (itemId, price, from, until, minQty = 1) =>
  db.query(
    `INSERT INTO price_list_items (id, tenant_id, company_id, price_list_id, sku_id, price, min_qty, effective_from, effective_until, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [itemId, TENANT_A, CO_A1, id(80), SKU_A1, price, minQty, from, until, ACTOR],
  );

test('AT-PRC-01: rentang efektif tumpang tindih ditolak; rentang bersambung diterima', async () => {
  await insertItem(id(90), '116700', '2027-01-01T00:00:00+07', '2027-02-01T00:00:00+07');
  await assert.rejects(
    insertItem(id(91), '120000', '2027-01-15T00:00:00+07', null),
    { code: '23P01' },
    'rentang tumpang tindih DITERIMA',
  );
  // [) — batas atas eksklusif, jadi rentang bersambung sah.
  await insertItem(id(92), '120000', '2027-02-01T00:00:00+07', null);
});

test('AT-PRC-03: harga negatif dan tier min_qty > 1 (R2) ditolak', async () => {
  await assert.rejects(
    insertItem(id(93), '-1', '2028-01-01T00:00:00+07', '2028-02-01T00:00:00+07'),
    {
      code: '23514',
    },
  );
  await assert.rejects(insertItem(id(94), '100', '2028-01-01T00:00:00+07', null, 2), {
    code: '23514',
  });
});

test('AT-CAT-06: RLS — app_rw konteks tenant A tidak melihat katalog tenant B', async () => {
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE app_rw');
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
    const { rows } = await db.query(`SELECT tenant_id FROM skus WHERE sku_code = 'KOPI-250'`);
    assert.ok(rows.length >= 1, 'tenant A seharusnya melihat SKU-nya sendiri');
    assert.ok(
      rows.every((r) => r.tenant_id === TENANT_A),
      'baris tenant B bocor ke konteks tenant A',
    );
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [CO_A1]);
    const scoped = await db.query(`SELECT company_id FROM skus`);
    assert.ok(
      scoped.rows.every((r) => r.company_id === CO_A1),
      'baris company lain bocor ke konteks company A1',
    );
    await assert.rejects(
      db.query(
        `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
         VALUES ($1, $2, $3, 'KG', 'KG', $4)`,
        [id(99), TENANT_B, CO_B1, ACTOR],
      ),
      { code: '42501' },
      'app_rw bisa menulis ke tenant lain',
    );
  } finally {
    await db.query('ROLLBACK');
  }
});

test('AT-CAT-06: RLS fail-closed — tanpa konteks tenant, app_rw tidak melihat apa pun', async () => {
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE app_rw');
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM products`);
    assert.equal(rows[0].n, 0);
  } finally {
    await db.query('ROLLBACK');
  }
});
