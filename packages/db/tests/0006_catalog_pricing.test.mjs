/**
 * R1a-02 — migration 0006 (Katalog & UOM + Pricing).
 *
 * Membuktikan aturan kontrak docs/contracts/r1a/01-erd-katalog-pricing.md
 * LANGSUNG di PostgreSQL (bukan membaca teks migration):
 *   AT-CAT-01  SKU unik per company; company/tenant lain boleh memakai kode yang sama (FR-035).
 *   AT-CAT-02  FK komposit menolak SKU yang menunjuk produk/UOM milik company lain (ADR-008).
 *   AT-CAT-03  Varian SKU wajib milik produk yang sama.
 *   AT-CAT-04  Konversi UOM wajib > 0 dan tidak boleh sama dengan base UOM (FR-038).
 *   AT-CAT-05  Barcode unik per company; alt_text media wajib (FR-133).
 *   AT-CAT-06  RLS di 12 tabel: konteks tenant A tidak melihat/menulis tenant B;
 *              konteks company A1 tidak dapat menulis ke company A2; tanpa konteks nol baris.
 *   AT-CAT-12  Ganti base UOM SKU tidak dapat menghasilkan konversi ke base UOM sendiri.
 *   AT-CAT-13  Media dengan SKU milik produk lain ditolak.
 *   AT-PRC-01  Rentang efektif price_list_items tidak boleh tumpang tindih (3.1.5.1).
 *   AT-PRC-02  Satu price list ACTIVE default per company; satu ACTIVE per channel.
 *   AT-PRC-03  Harga negatif dan min_qty ≠ 1 (tier = R2) ditolak.
 *   AT-PRC-08  Price list DRAFT boleh langsung ARCHIVED; ACTIVE wajib activated_at.
 *   AT-PRC-09  app_rw tidak dapat menghapus item harga / price list (riwayat utuh, INV-P2).
 *
 * Prasyarat: bootstrap-roles + migration 0001…0006 sudah diterapkan.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0006_catalog_pricing.test.mjs
 *
 * Fixture dijalankan sebagai role privileged (agar sampai ke constraint),
 * kecuali uji RLS yang memakai SET LOCAL ROLE app_rw.
 *
 * Dapat dijalankan ulang pada database yang sama: `before` menghapus seluruh
 * baris fixture dua tenant uji lalu membuatnya lagi. Setiap uji membuat baris
 * dengan id sendiri sehingga urutan uji tidak memengaruhi hasil.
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

// Semua id berawalan ...c06... supaya tidak bertabrakan dengan fixture lain.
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
const UOM_A1_KG = id(14);
const PROD_A1 = id(20);
const PROD_A1_OTHER = id(21);
const PROD_A2 = id(22);
const PROD_B1 = id(23);
const VAR_OTHER = id(30);
const VAR_OWN = id(31);
const SKU_A1 = id(40);
const SKU_TEH = id(47);
const SKU_UOMCHG = id(49);
const CH_A1_WEB = id(50);
const CH_A1_MAN = id(51);
const PL_DEFAULT = id(80);

const TABLES = [
  'uoms',
  'categories',
  'brands',
  'products',
  'product_categories',
  'product_variants',
  'skus',
  'sku_barcodes',
  'sku_uom_conversions',
  'product_media',
  'price_lists',
  'price_list_items',
];

const q = (sql, params) => db.query(sql, params);

/** Hapus fixture lama (anak → induk). Superuser melewati RLS dan REVOKE app_rw. */
async function cleanup() {
  const tenants = [TENANT_A, TENANT_B];
  for (const t of [...TABLES].reverse()) {
    await q(`DELETE FROM ${t} WHERE tenant_id = ANY($1::uuid[])`, [tenants]);
  }
  await q(`DELETE FROM channels WHERE tenant_id = ANY($1::uuid[])`, [tenants]);
}

const seedUom = (uom, tenant, company, code) =>
  q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, $4, $4, $5)`,
    [uom, tenant, company, code, ACTOR],
  );

const seedProduct = (prod, tenant, company, slug) =>
  q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, created_by)
     VALUES ($1, $2, $3, $4, $4, $5)`,
    [prod, tenant, company, slug, ACTOR],
  );

const insertSku = (skuId, tenant, company, product, uom, code, variant = null) =>
  q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, variant_id, sku_code, name, base_uom_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8)`,
    [skuId, tenant, company, product, variant, code, uom, ACTOR],
  );

const insertConversion = (convId, sku, baseUom, uom, factor) =>
  q(
    `INSERT INTO sku_uom_conversions
       (id, tenant_id, company_id, sku_id, base_uom_id, uom_id, conversion_to_base, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [convId, TENANT_A, CO_A1, sku, baseUom, uom, factor, ACTOR],
  );

const insertList = (listId, channel, status, activated = status !== 'DRAFT') =>
  q(
    `INSERT INTO price_lists (id, tenant_id, company_id, channel_id, name, status, activated_at, created_by)
     VALUES ($1, $2, $3, $4, 'PL', $5, CASE WHEN $6::boolean THEN now() END, $7)`,
    [listId, TENANT_A, CO_A1, channel, status, activated, ACTOR],
  );

const insertItem = (itemId, price, from, until, minQty = 1) =>
  q(
    `INSERT INTO price_list_items
       (id, tenant_id, company_id, price_list_id, sku_id, price, min_qty, effective_from, effective_until, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [itemId, TENANT_A, CO_A1, PL_DEFAULT, SKU_A1, price, minQty, from, until, ACTOR],
  );

before(async () => {
  db = new Client({ connectionString: url });
  await db.connect();
  await cleanup();

  await q(
    `INSERT INTO plans (id, code, name) VALUES ($1, 'C06', 'R1a-02 fixture') ON CONFLICT (id) DO NOTHING`,
    [PLAN],
  );
  for (const [t, slug] of [
    [TENANT_A, 'c06-a'],
    [TENANT_B, 'c06-b'],
  ]) {
    await q(
      `INSERT INTO tenants (id, slug, name, plan_id, status)
       VALUES ($1, $2, $2, $3, 'ACTIVE') ON CONFLICT (id) DO NOTHING`,
      [t, slug, PLAN],
    );
  }
  for (const [tenant, company, legal] of [
    [TENANT_A, CO_A1, 'PT C06 A1'],
    [TENANT_A, CO_A2, 'PT C06 A2'],
    [TENANT_B, CO_B1, 'PT C06 B1'],
  ]) {
    await q(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4) ON CONFLICT (id) DO NOTHING`,
      [company, tenant, legal, ACTOR],
    );
  }

  await seedUom(UOM_A1, TENANT_A, CO_A1, 'PCS');
  await seedUom(UOM_A1_BOX, TENANT_A, CO_A1, 'BOX');
  await seedUom(UOM_A1_KG, TENANT_A, CO_A1, 'KG');
  await seedUom(UOM_A2, TENANT_A, CO_A2, 'PCS');
  await seedUom(UOM_B1, TENANT_B, CO_B1, 'PCS');

  await seedProduct(PROD_A1, TENANT_A, CO_A1, 'kopi-robusta');
  await seedProduct(PROD_A1_OTHER, TENANT_A, CO_A1, 'teh-hijau');
  await seedProduct(PROD_A2, TENANT_A, CO_A2, 'kopi-robusta');
  await seedProduct(PROD_B1, TENANT_B, CO_B1, 'kopi-robusta');

  for (const [variant, product, name] of [
    [VAR_OTHER, PROD_A1_OTHER, 'Varian teh'],
    [VAR_OWN, PROD_A1, 'Varian kopi'],
  ]) {
    await q(
      `INSERT INTO product_variants (id, tenant_id, company_id, product_id, name, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [variant, TENANT_A, CO_A1, product, name, ACTOR],
    );
  }

  await insertSku(SKU_A1, TENANT_A, CO_A1, PROD_A1, UOM_A1, 'KOPI-250');
  await insertSku(SKU_TEH, TENANT_A, CO_A1, PROD_A1_OTHER, UOM_A1, 'TEH-100');
  await insertSku(SKU_UOMCHG, TENANT_A, CO_A1, PROD_A1, UOM_A1, 'KOPI-1KG');

  for (const [ch, code] of [
    [CH_A1_WEB, 'WEBSITE'],
    [CH_A1_MAN, 'MANUAL'],
  ]) {
    await q(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, $4, $5)`,
      [ch, TENANT_A, CO_A1, code, ACTOR],
    );
  }
  await insertList(PL_DEFAULT, null, 'ACTIVE');
});

after(async () => {
  await db?.end().catch(() => {});
});

/** Ditolak dengan SQLSTATE tertentu dan, bila diberikan, constraint tertentu. */
async function rejects(promise, code, message, constraint) {
  await assert.rejects(
    promise,
    (err) => {
      assert.equal(
        err.code,
        code,
        `${message}: SQLSTATE ${code} diharapkan, dapat ${err.code} (${err.message})`,
      );
      if (constraint) assert.equal(err.constraint, constraint, `${message}: constraint salah`);
      return true;
    },
    message,
  );
}

/** Jalankan fn sebagai app_rw dengan konteks yang diberikan, selalu ROLLBACK. */
async function asApp(ctx, fn) {
  await q('BEGIN');
  try {
    await q('SET LOCAL ROLE app_rw');
    if (ctx.tenant) await q(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenant]);
    if (ctx.company) await q(`SELECT set_config('app.company_id', $1, true)`, [ctx.company]);
    return await fn();
  } finally {
    await q('ROLLBACK');
  }
}

// ---------------------------------------------------------------------------
// Katalog
// ---------------------------------------------------------------------------
test('AT-CAT-01: kode SKU ganda dalam satu company ditolak', async () => {
  await rejects(
    insertSku(id(41), TENANT_A, CO_A1, PROD_A1, UOM_A1, 'KOPI-250'),
    '23505',
    'SKU ganda per company DITERIMA',
    'skus_code_uq',
  );
});

test('AT-CAT-01: kode SKU sama di company dan tenant lain diterima', async () => {
  await insertSku(id(42), TENANT_A, CO_A2, PROD_A2, UOM_A2, 'KOPI-250');
  await insertSku(id(43), TENANT_B, CO_B1, PROD_B1, UOM_B1, 'KOPI-250');
});

test('AT-CAT-02: SKU menunjuk produk company lain ditolak (FK komposit)', async () => {
  await rejects(
    insertSku(id(44), TENANT_A, CO_A1, PROD_A2, UOM_A1, 'X-1'),
    '23503',
    'SKU lintas company DITERIMA',
    'skus_product_fk',
  );
});

test('AT-CAT-02: SKU memakai UOM tenant lain ditolak (FK komposit)', async () => {
  await rejects(
    insertSku(id(45), TENANT_A, CO_A1, PROD_A1, UOM_B1, 'X-2'),
    '23503',
    'UOM lintas tenant DITERIMA',
    'skus_base_uom_fk',
  );
});

test('AT-CAT-03: varian milik produk sendiri diterima, milik produk lain ditolak', async () => {
  await insertSku(id(48), TENANT_A, CO_A1, PROD_A1, UOM_A1, 'KOPI-500', VAR_OWN);
  await rejects(
    insertSku(id(46), TENANT_A, CO_A1, PROD_A1, UOM_A1, 'X-3', VAR_OTHER),
    '23503',
    'varian produk lain DITERIMA',
    'skus_variant_fk',
  );
});

test('AT-CAT-04: konversi UOM ≤ 0 ditolak', async () => {
  await rejects(
    insertConversion(id(60), SKU_A1, UOM_A1, UOM_A1_BOX, '0'),
    '23514',
    'konversi 0 DITERIMA',
    'sku_uom_conversions_positive_ck',
  );
});

test('AT-CAT-04: konversi ke base UOM ditolak; base palsu ditolak; konversi valid diterima', async () => {
  await rejects(
    insertConversion(id(61), SKU_A1, UOM_A1, UOM_A1, '1'),
    '23514',
    'konversi ke base UOM DITERIMA',
    'sku_uom_conversions_not_base_ck',
  );
  // base_uom_id yang bukan base UOM SKU ditolak FK — CHECK tidak bisa diakali.
  await rejects(
    insertConversion(id(63), SKU_A1, UOM_A1_BOX, UOM_A1, '1'),
    '23503',
    'base_uom_id palsu DITERIMA',
    'sku_uom_conversions_sku_fk',
  );
  await insertConversion(id(62), SKU_A1, UOM_A1, UOM_A1_BOX, '24');
});

test('AT-CAT-12: ganti base UOM ke UOM konversinya sendiri ditolak; ke UOM lain diterima', async () => {
  await insertConversion(id(64), SKU_UOMCHG, UOM_A1, UOM_A1_BOX, '12');
  await rejects(
    q(`UPDATE skus SET base_uom_id = $1 WHERE id = $2`, [UOM_A1_BOX, SKU_UOMCHG]),
    '23514',
    'base UOM diganti ke UOM konversinya sendiri DITERIMA',
    'sku_uom_conversions_not_base_ck',
  );
  // Ke UOM lain: CASCADE menyalin base baru ke baris konversi.
  await q(`UPDATE skus SET base_uom_id = $1 WHERE id = $2`, [UOM_A1_KG, SKU_UOMCHG]);
  const { rows } = await q(`SELECT base_uom_id FROM sku_uom_conversions WHERE id = $1`, [id(64)]);
  assert.equal(rows[0].base_uom_id, UOM_A1_KG, 'base_uom_id konversi tidak ikut berubah');
});

test('AT-CAT-05: barcode ganda per company ditolak; alt_text kosong ditolak', async () => {
  const barcode = (bid) =>
    q(
      `INSERT INTO sku_barcodes (id, tenant_id, company_id, sku_id, barcode, created_by)
       VALUES ($1, $2, $3, $4, '8991234567890', $5)`,
      [bid, TENANT_A, CO_A1, SKU_A1, ACTOR],
    );
  await barcode(id(70));
  await rejects(barcode(id(71)), '23505', 'barcode ganda DITERIMA', 'sku_barcodes_uq');
  await rejects(
    q(
      `INSERT INTO product_media (id, tenant_id, company_id, product_id, object_key, alt_text, created_by)
       VALUES ($1, $2, $3, $4, 'k/1.jpg', '   ', $5)`,
      [id(72), TENANT_A, CO_A1, PROD_A1, ACTOR],
    ),
    '23514',
    'alt_text kosong DITERIMA',
    'product_media_alt_ck',
  );
});

test('AT-CAT-13: media dengan SKU produk lain ditolak; SKU produk sendiri diterima', async () => {
  const media = (mid, sku, key) =>
    q(
      `INSERT INTO product_media (id, tenant_id, company_id, product_id, sku_id, object_key, alt_text, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'Kopi 250 g', $7)`,
      [mid, TENANT_A, CO_A1, PROD_A1, sku, key, ACTOR],
    );
  await rejects(
    media(id(73), SKU_TEH, 'k/2.jpg'),
    '23503',
    'media SKU produk lain DITERIMA',
    'product_media_sku_fk',
  );
  await media(id(74), SKU_A1, 'k/3.jpg');
});

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------
test('AT-PRC-02: satu ACTIVE default per company, satu ACTIVE per channel', async () => {
  // PL_DEFAULT (ACTIVE, channel NULL) dibuat di before().
  await rejects(
    insertList(id(81), null, 'ACTIVE'),
    '23505',
    'dua default ACTIVE',
    'price_lists_active_default_uq',
  );
  await insertList(id(82), CH_A1_WEB, 'ACTIVE');
  await rejects(
    insertList(id(83), CH_A1_WEB, 'ACTIVE'),
    '23505',
    'dua ACTIVE per channel',
    'price_lists_active_channel_uq',
  );
  await insertList(id(84), CH_A1_MAN, 'ACTIVE');
  await insertList(id(85), null, 'DRAFT'); // DRAFT tidak dibatasi
});

test('AT-PRC-08: DRAFT boleh langsung ARCHIVED; ACTIVE tanpa activated_at ditolak', async () => {
  await insertList(id(86), null, 'DRAFT');
  await q(`UPDATE price_lists SET status = 'ARCHIVED' WHERE id = $1`, [id(86)]);
  await rejects(
    insertList(id(87), CH_A1_MAN, 'ACTIVE', false),
    '23514',
    'ACTIVE tanpa activated_at DITERIMA',
    'price_lists_activated_ck',
  );
});

test('AT-PRC-01: rentang efektif tumpang tindih ditolak; rentang bersambung diterima', async () => {
  await insertItem(id(90), '116700', '2027-01-01T00:00:00+07', '2027-02-01T00:00:00+07');
  await rejects(
    insertItem(id(91), '120000', '2027-01-15T00:00:00+07', null),
    '23P01',
    'rentang tumpang tindih DITERIMA',
    'price_list_items_no_overlap',
  );
  // [) — batas atas eksklusif, jadi rentang bersambung sah.
  await insertItem(id(92), '120000', '2027-02-01T00:00:00+07', null);
});

test('AT-PRC-03: harga negatif dan tier min_qty > 1 (R2) ditolak', async () => {
  await rejects(
    insertItem(id(93), '-1', '2026-01-01T00:00:00+07', '2026-02-01T00:00:00+07'),
    '23514',
    'harga negatif DITERIMA',
    'price_list_items_price_ck',
  );
  await rejects(
    insertItem(id(94), '100', '2026-01-01T00:00:00+07', '2026-02-01T00:00:00+07', 2),
    '23514',
    'min_qty 2 DITERIMA',
    'price_list_items_min_qty_ck',
  );
});

// ---------------------------------------------------------------------------
// RLS dan hak akses
// ---------------------------------------------------------------------------
test('AT-CAT-06: RLS — konteks tenant A tidak melihat baris tenant B di 12 tabel', async () => {
  await asApp({ tenant: TENANT_A }, async () => {
    const { rows } = await q(`SELECT tenant_id FROM skus WHERE sku_code = 'KOPI-250'`);
    assert.ok(rows.length > 0, 'tenant A seharusnya melihat SKU-nya sendiri');
    for (const t of TABLES) {
      const { rows: leak } = await q(`SELECT count(*)::int AS n FROM ${t} WHERE tenant_id <> $1`, [
        TENANT_A,
      ]);
      assert.equal(leak[0].n, 0, `${t}: baris tenant lain terlihat`);
    }
  });
});

test('AT-CAT-06: RLS — konteks company A1 hanya melihat A1', async () => {
  await asApp({ tenant: TENANT_A, company: CO_A1 }, async () => {
    const { rows } = await q(`SELECT company_id FROM skus`);
    assert.ok(rows.length > 0, 'company A1 seharusnya melihat SKU-nya');
    for (const t of TABLES) {
      const { rows: leak } = await q(`SELECT count(*)::int AS n FROM ${t} WHERE company_id <> $1`, [
        CO_A1,
      ]);
      assert.equal(leak[0].n, 0, `${t}: baris company lain terlihat`);
    }
  });
});

test('AT-CAT-06: RLS — tidak dapat menulis ke tenant lain', async () => {
  await asApp({ tenant: TENANT_A }, async () => {
    await rejects(
      q(
        `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
         VALUES ($1, $2, $3, 'KG', 'KG', $4)`,
        [id(99), TENANT_B, CO_B1, ACTOR],
      ),
      '42501',
      'app_rw bisa menulis ke tenant lain',
    );
  });
});

test('AT-CAT-06: RLS — konteks company A1 tidak dapat menulis ke company A2', async () => {
  await asApp({ tenant: TENANT_A, company: CO_A1 }, async () => {
    await rejects(
      q(
        `INSERT INTO price_lists (id, tenant_id, company_id, name, status, activated_at, created_by)
         VALUES ($1, $2, $3, 'PL A2', 'ACTIVE', now(), $4)`,
        [id(98), TENANT_A, CO_A2, ACTOR],
      ),
      '42501',
      'app_rw konteks A1 bisa membuat price list di company A2',
    );
  });
});

test('AT-CAT-06: RLS fail-closed — tanpa konteks tenant, nol baris di 12 tabel', async () => {
  await asApp({}, async () => {
    for (const t of TABLES) {
      const { rows } = await q(`SELECT count(*)::int AS n FROM ${t}`);
      assert.equal(rows[0].n, 0, `${t}: baris terlihat tanpa konteks`);
    }
  });
});

test('AT-PRC-09: app_rw tidak dapat menghapus item harga maupun price list', async () => {
  for (const t of ['price_list_items', 'price_lists']) {
    await asApp({ tenant: TENANT_A, company: CO_A1 }, async () => {
      await rejects(q(`DELETE FROM ${t}`), '42501', `${t}: app_rw bisa DELETE`);
    });
  }
});
