/**
 * R1a S4a — migration 0016 (cart, checkout guest, order, payment).
 * Kontrak: docs/contracts/r1a/09-kontrak-checkout.md §2.
 *
 *   AT-CHK-M1      Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent; baris
 *                  cash_bank_accounts lama mendapat show_for_transfer = false.
 *   AT-CHK-01 [K]  (lapisan DB) RLS FORCE memisahkan company dan tenant di 8 tabel baru;
 *                  FK komposit menolak SKU, cart, metode kirim, channel, atau gudang company
 *                  lain; metode kirim storefront lain ditolak.
 *   AT-CHK-M2      Cart: qty bulat 1–999, unik per SKU, token unik, maks. 50 baris (upsert
 *                  SKU yang ada tetap lolos; dua insert paralel tidak melewati 50),
 *                  identitas immutable, cart CONVERTED dan barisnya immutable, hapus cart
 *                  menghapus baris.
 *   AT-CHK-M8      customer_accounts: email ternormalisasi unik per company, telepon E.164,
 *                  kind, identitas/email immutable.
 *   AT-CHK-M3      shipping_methods: kode, tipe, tarif FLAT_RATE, catatan PICKUP, unik per
 *                  storefront.
 *   AT-CHK-M4      orders: rumus total (pajak termasuk/tidak), total checkout > 0, diskon,
 *                  mata uang, batas waktu, aktor, hash identitas, token unik; hanya status +
 *                  pencabutan token yang boleh berubah (DRAFT boleh ditempatkan); DELETE
 *                  ditolak.
 *   AT-CHK-09      order_lines immutable, order_status_history append-only; price_source,
 *                  item milik list, gudang, nilai gross; nomor order unik per company.
 *   AT-CHK-M5      payments: satu per order, kode unik sesuai mode, order/metode/jumlah/
 *                  mode/batas waktu immutable.
 *   AT-CHK-M6      cash_bank_accounts: tanda transfer hanya untuk BANK ACTIVE lengkap;
 *                  nonaktif + kosongkan tanda dalam satu update lolos.
 *   AT-CHK-M7      Grant app_rw: DELETE hanya cart/cart_lines, UPDATE hanya cart dan metode
 *                  kirim; predikat policy sama dengan 0015; tidak ada fungsi SECURITY
 *                  DEFINER baru.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0016_checkout.test.mjs
 */
import process from 'node:process';
import console from 'node:console';
import { randomUUID, randomBytes } from 'node:crypto';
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
const FILE = '0016_checkout.sql';
const DB_MAIN = `solva_chk_${process.pid}`;
const ACTOR = randomUUID();
const PLAN = randomUUID();
const NEW_TABLES = [
  'customer_accounts',
  'carts',
  'cart_lines',
  'shipping_methods',
  'orders',
  'order_lines',
  'order_status_history',
  'payments',
];

let admin;
let db;
let dbUrl;
/** Fixture per company. */
const F = {};
let preCashBank;
let orderSeq = 0;

function migrationSql(file) {
  return readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

const hash = () => randomBytes(32);

/** Jalankan fn di savepoint; kembalikan error constraint yang diharapkan. */
async function rejects(fn, constraint, label) {
  await db.query('SAVEPOINT t');
  try {
    await fn();
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT t');
    assert.equal(e.constraint, constraint, `${label}: ${e.message}`);
    return;
  }
  await db.query('ROLLBACK TO SAVEPOINT t');
  assert.fail(`${label}: diharapkan ditolak ${constraint}`);
}

/** Seperti rejects, tetapi untuk error tanpa nama constraint (mis. permission). */
async function rejectsCode(fn, code, label) {
  await db.query('SAVEPOINT t');
  try {
    await fn();
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT t');
    assert.equal(e.code, code, `${label}: ${e.message}`);
    return;
  }
  await db.query('ROLLBACK TO SAVEPOINT t');
  assert.fail(`${label}: diharapkan error ${code}`);
}

/** Jalankan fn sebagai app_rw dengan konteks, selalu ROLLBACK. */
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

/** Jalankan fn sebagai superuser di transaksi yang di-ROLLBACK. */
async function inTx(fn) {
  await db.query('BEGIN');
  try {
    return await fn();
  } finally {
    await db.query('ROLLBACK');
  }
}

async function seedTenant(key) {
  const tenant = randomUUID();
  await db.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenant, `chk-${key}-${tenant.slice(0, 6)}`, PLAN],
  );
  return tenant;
}

async function seedCompany(key, tenant) {
  const f = {
    tenant,
    co: randomUUID(),
    channel: randomUUID(),
    channel2: randomUUID(),
    storefront: randomUUID(),
    storefront2: randomUUID(),
    uom: randomUUID(),
    product: randomUUID(),
    sku: randomUUID(),
    skuNoStock: randomUUID(),
    wh: randomUUID(),
    loc: randomUUID(),
    pickup: randomUUID(),
    flat: randomUUID(),
    pickup2: randomUUID(),
    customer: randomUUID(),
    priceList: randomUUID(),
    priceItem: randomUUID(),
  };
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
    [f.co, tenant, `PT CHK ${key}`, ACTOR],
  );
  for (const [ch, code] of [
    [f.channel, 'WEBSITE'],
    [f.channel2, 'MANUAL'],
  ]) {
    await db.query(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, $4, $5)`,
      [ch, tenant, f.co, code, ACTOR],
    );
  }
  for (const [sf, ch] of [
    [f.storefront, f.channel],
    [f.storefront2, f.channel2],
  ]) {
    await db.query(
      `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [sf, tenant, f.co, ch, `Toko ${key}`, ACTOR],
    );
  }
  await db.query(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
    [f.uom, tenant, f.co, ACTOR],
  );
  await db.query(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, created_by)
     VALUES ($1, $2, $3, 'Kopi', $4, $5)`,
    [f.product, tenant, f.co, `kopi-${key.toLowerCase()}`, ACTOR],
  );
  for (const [s, track] of [
    [f.sku, true],
    [f.skuNoStock, false],
  ]) {
    await db.query(
      `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
          base_price, track_inventory, created_by)
       VALUES ($1, $2, $3, $4, $5, $5, $6, 25000, $7, $8)`,
      [s, tenant, f.co, f.product, `SKU-${s.slice(0, 8)}`, f.uom, track, ACTOR],
    );
  }
  await db.query(
    `INSERT INTO price_lists (id, tenant_id, company_id, channel_id, name, status, activated_at, created_by)
     VALUES ($1, $2, $3, $4, 'PL', 'ACTIVE', now(), $5)`,
    [f.priceList, tenant, f.co, f.channel, ACTOR],
  );
  await db.query(
    `INSERT INTO price_list_items (id, tenant_id, company_id, price_list_id, sku_id, price,
        effective_from, created_by)
     VALUES ($1, $2, $3, $4, $5, 20000, now() - interval '1 day', $6)`,
    [f.priceItem, tenant, f.co, f.priceList, f.sku, ACTOR],
  );
  await db.query('BEGIN');
  await db.query(
    `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type, is_sellable,
        is_default, created_by)
     VALUES ($1, $2, $3, 'W1', 'W1', 'PHYSICAL', true, true, $4)`,
    [f.wh, tenant, f.co, ACTOR],
  );
  await db.query(
    `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
        is_default, is_system, created_by)
     VALUES ($1, $2, $3, $4, 'MAIN', 'MAIN', true, false, $5)`,
    [f.loc, tenant, f.co, f.wh, ACTOR],
  );
  await db.query('COMMIT');
  return f;
}

/** Fixture yang butuh tabel 0016. */
async function seedCheckout(f) {
  await db.query(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name,
        method_type, pickup_note, created_by)
     VALUES ($1, $2, $3, $4, 'PICKUP', 'Ambil sendiri', 'PICKUP', 'Jl. Contoh 1', $5),
            ($6, $2, $3, $7, 'PICKUP', 'Ambil sendiri', 'PICKUP', 'Jl. Contoh 2', $5)`,
    [f.pickup, f.tenant, f.co, f.storefront, ACTOR, f.pickup2, f.storefront2],
  );
  await db.query(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name,
        method_type, flat_fee, created_by)
     VALUES ($1, $2, $3, $4, 'FLAT', 'Kurir', 'FLAT_RATE', 15000, $5)`,
    [f.flat, f.tenant, f.co, f.storefront, ACTOR],
  );
  await db.query(
    `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email, full_name, phone)
     VALUES ($1, $2, $3, $4, $4, 'Budi Contoh', '+6281234567890')`,
    [f.customer, f.tenant, f.co, `budi-${f.co.slice(0, 6)}@contoh.test`],
  );
}

/** Insert order PLACED (default: PICKUP, harga belum termasuk pajak). */
async function insertOrder(f, over = {}) {
  orderSeq += 1;
  const o = {
    id: randomUUID(),
    storefront: f.storefront,
    channel: f.channel,
    customer: f.customer,
    shipping: f.pickup,
    subtotal: '40000',
    tax: '0',
    includeTax: false,
    shippingAmount: '0',
    total: '40000',
    actorType: 'CUSTOMER',
    createdBy: null,
    emailHash: hash(),
    deviceHash: hash(),
    ipHash: hash(),
    token: hash(),
    number: `SO-2026-${String(orderSeq).padStart(6, '0')}`,
    currency: 'IDR',
    ...over,
  };
  await db.query(
    `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
        customer_account_id, shipping_method_id, status, placed_at, payment_deadline_at,
        subtotal_amount, tax_amount, prices_include_tax, shipping_amount, total_amount,
        checkout_email_hash, checkout_device_hash, checkout_ip_hash, access_token_hash,
        snapshot, created_actor_type, created_by, currency)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PLACED', now(), now() + interval '6 hours',
        $9, $10, $11, $12, $13, $14, $15, $16, $17, '{}'::jsonb, $18, $19, $20)`,
    [
      o.id,
      f.tenant,
      f.co,
      o.storefront,
      o.channel,
      o.number,
      o.customer,
      o.shipping,
      o.subtotal,
      o.tax,
      o.includeTax,
      o.shippingAmount,
      o.total,
      o.emailHash,
      o.deviceHash,
      o.ipHash,
      o.token,
      o.actorType,
      o.createdBy,
      o.currency,
    ],
  );
  return o.id;
}

async function insertLine(f, orderId, over = {}) {
  const l = {
    id: randomUUID(),
    lineNo: 1,
    sku: f.sku,
    track: true,
    qty: '2',
    unitPrice: '20000',
    source: 'CHANNEL',
    priceList: f.priceList,
    priceItem: f.priceItem,
    gross: '40000',
    wh: f.wh,
    cost: null,
    ...over,
  };
  await db.query(
    `INSERT INTO order_lines (id, tenant_id, company_id, order_id, line_no, sku_id, product_id,
        sku_code, product_name, sku_name, track_inventory, qty, unit_price, price_source,
        price_list_id, price_list_item_id, line_gross_amount, line_net_amount,
        estimated_unit_cost, warehouse_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'SKU', 'Kopi', 'Kopi 250g', $8, $9, $10, $11, $12, $13,
        $14, $14, $15, $16)`,
    [
      l.id,
      f.tenant,
      f.co,
      orderId,
      l.lineNo,
      l.sku,
      f.product,
      l.track,
      l.qty,
      l.unitPrice,
      l.source,
      l.priceList,
      l.priceItem,
      l.gross,
      l.cost,
      l.wh,
    ],
  );
  return l.id;
}

async function insertCart(f, over = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO carts (id, tenant_id, company_id, storefront_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + interval '30 days')`,
    [id, f.tenant, f.co, over.storefront ?? f.storefront, over.tokenHash ?? hash()],
  );
  return id;
}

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
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0016')
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'CHK')`, [
    PLAN,
    `CHK-${PLAN.slice(0, 6)}`,
  ]);
  const tA = await seedTenant('a');
  const tB = await seedTenant('b');
  F.A1 = await seedCompany('A1', tA);
  F.A2 = await seedCompany('A2', tA);
  F.B1 = await seedCompany('B1', tB);
  // Rekening yang ada sebelum 0016: wajib mendapat default show_for_transfer = false.
  preCashBank = randomUUID();
  await db.query(
    `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, bank_name,
        account_number, created_by)
     VALUES ($1, $2, $3, 'BANK-1', 'BANK', 'Bank 1', 'Bank Contoh', '1234567890', $4)`,
    [preCashBank, F.A1.tenant, F.A1.co, ACTOR],
  );
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

test('AT-CHK-M1: migrator wajib superuser; idempotent; default kolom rekening', async () => {
  const role = `chk_plain_${process.pid}`;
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
    `SELECT show_for_transfer, account_holder FROM cash_bank_accounts WHERE id = $1`,
    [preCashBank],
  );
  assert.deepEqual(rows[0], { show_for_transfer: false, account_holder: null });

  for (const f of [F.A1, F.A2, F.B1]) await seedCheckout(f);

  const { rows: rls } = await db.query(
    `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname = ANY($1) AND relkind = 'r' ORDER BY relname`,
    [NEW_TABLES],
  );
  assert.equal(rls.length, NEW_TABLES.length);
  for (const r of rls) {
    assert.equal(r.relrowsecurity && r.relforcerowsecurity, true, `${r.relname}: RLS FORCE`);
  }
  const { rows: quals } = await db.query(
    `SELECT tablename, qual, with_check FROM pg_policies
      WHERE tablename = ANY($1) OR tablename = 'redirects'`,
    [NEW_TABLES],
  );
  const ref = quals.find((q) => q.tablename === 'redirects');
  assert.ok(ref, 'policy 0015 ada');
  for (const t of NEW_TABLES) {
    const q = quals.filter((x) => x.tablename === t);
    assert.equal(q.length, 1, `${t}: satu policy`);
    assert.equal(q[0].qual, ref.qual, `${t}: USING sama dengan 0015`);
    assert.equal(q[0].with_check, ref.qual, `${t}: WITH CHECK = USING`);
  }
});

test('AT-CHK-01 [K]: RLS memisahkan company/tenant; FK komposit menolak data lintas company', async () => {
  const o = await insertOrder(F.A1);
  await insertLine(F.A1, o);
  await db.query(
    `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, to_status, actor_type)
     VALUES ($1, $2, $3, $4, 'PLACED', 'CUSTOMER')`,
    [randomUUID(), F.A1.tenant, F.A1.co, o],
  );
  await db.query(
    `INSERT INTO payments (id, tenant_id, company_id, order_id, method, amount_due,
        unique_code_mode, deadline_at)
     VALUES ($1, $2, $3, $4, 'MANUAL_TRANSFER', 40000, 'NONE', now() + interval '6 hours')`,
    [randomUUID(), F.A1.tenant, F.A1.co, o],
  );
  const cart = await insertCart(F.A1);
  await db.query(
    `INSERT INTO cart_lines (id, tenant_id, company_id, cart_id, sku_id, qty)
     VALUES ($1, $2, $3, $4, $5, 1)`,
    [randomUUID(), F.A1.tenant, F.A1.co, cart, F.A1.sku],
  );

  const counts = async (ctx) =>
    asApp(ctx, async () => {
      const out = {};
      for (const t of NEW_TABLES) {
        const { rows } = await db.query(
          `SELECT count(*)::int AS n FROM ${t} WHERE company_id = $1`,
          [F.A1.co],
        );
        out[t] = rows[0].n;
      }
      return out;
    });
  const own = await counts({ tenant: F.A1.tenant, company: F.A1.co });
  for (const t of NEW_TABLES) assert.ok(own[t] >= 1, `${t}: company sendiri terlihat`);
  for (const ctx of [
    { tenant: F.A2.tenant, company: F.A2.co },
    { tenant: F.B1.tenant, company: F.B1.co },
    {},
  ]) {
    const other = await counts(ctx);
    for (const t of NEW_TABLES)
      assert.equal(other[t], 0, `${t}: tersembunyi dari ${JSON.stringify(ctx)}`);
  }

  // WITH CHECK: app_rw company A2 tidak dapat menulis baris company A1.
  await asApp({ tenant: F.A2.tenant, company: F.A2.co }, async () => {
    await rejectsCode(
      () =>
        db.query(
          `INSERT INTO carts (id, tenant_id, company_id, storefront_id, token_hash, expires_at)
           VALUES ($1, $2, $3, $4, $5, now() + interval '30 days')`,
          [randomUUID(), F.A1.tenant, F.A1.co, F.A1.storefront, hash()],
        ),
      '42501',
      'WITH CHECK carts',
    );
  });

  await inTx(async () => {
    // SKU company lain di cart.
    await rejects(
      () =>
        db.query(
          `INSERT INTO cart_lines (id, tenant_id, company_id, cart_id, sku_id, qty)
           VALUES ($1, $2, $3, $4, $5, 1)`,
          [randomUUID(), F.A1.tenant, F.A1.co, cart, F.A2.sku],
        ),
      'cart_lines_sku_fk',
      'SKU company lain',
    );
    // Storefront + channel tidak cocok (ADR-012).
    await rejects(
      () => insertOrder(F.A1, { channel: F.A1.channel2 }),
      'orders_storefront_fk',
      'channel bukan milik storefront',
    );
    // Metode kirim storefront lain di company yang sama.
    await rejects(
      () => insertOrder(F.A1, { shipping: F.A1.pickup2 }),
      'orders_shipping_method_fk',
      'metode kirim storefront lain',
    );
    // Customer company lain.
    await rejects(
      () => insertOrder(F.A1, { customer: F.A2.customer }),
      'orders_customer_fk',
      'customer company lain',
    );
    // Gudang dan price list company lain di line.
    const o2 = await insertOrder(F.A1);
    await rejects(
      () => insertLine(F.A1, o2, { wh: F.A2.wh }),
      'order_lines_warehouse_fk',
      'gudang company lain',
    );
    await rejects(
      () => insertLine(F.A1, o2, { priceItem: F.A2.priceItem }),
      'order_lines_price_list_item_fk',
      'item price list company lain',
    );
    await rejects(
      () => insertLine(F.A1, o2, { sku: F.A2.sku }),
      'order_lines_sku_fk',
      'SKU company lain',
    );
  });
});

test('AT-CHK-M2: cart — qty, unik SKU, 50 baris, immutable, cascade', async () => {
  await inTx(async () => {
    const cart = await insertCart(F.A1);
    const line = (sku, qty) =>
      db.query(
        `INSERT INTO cart_lines (id, tenant_id, company_id, cart_id, sku_id, qty)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), F.A1.tenant, F.A1.co, cart, sku, qty],
      );
    for (const q of ['0', '1000', '1.5', '-1']) {
      await rejects(() => line(F.A1.sku, q), 'cart_lines_qty_ck', `qty ${q}`);
    }
    await line(F.A1.sku, '999');
    await rejects(() => line(F.A1.sku, '1'), 'cart_lines_sku_uq', 'SKU dua kali');
    await rejects(
      () => insertCart(F.A1, { tokenHash: randomBytes(16) }),
      'carts_token_hash_ck',
      'token hash bukan 32 byte',
    );
    await rejects(
      () =>
        db.query(`UPDATE cart_lines SET sku_id = $1 WHERE cart_id = $2`, [F.A1.skuNoStock, cart]),
      'cart_lines_identity_immutable',
      'ganti SKU baris',
    );
    await rejects(
      () => db.query(`UPDATE carts SET storefront_id = $1 WHERE id = $2`, [F.A1.storefront2, cart]),
      'carts_identity_immutable',
      'pindah storefront',
    );
    await rejects(
      () => db.query(`UPDATE carts SET status = 'CONVERTED' WHERE id = $1`, [cart]),
      'carts_converted_ck',
      'CONVERTED tanpa converted_at',
    );
    const { rows: kept } = await db.query(`SELECT id FROM cart_lines WHERE cart_id = $1`, [cart]);
    await db.query(`UPDATE carts SET status = 'CONVERTED', converted_at = now() WHERE id = $1`, [
      cart,
    ]);
    await rejects(
      () => line(F.A1.skuNoStock, '1'),
      'cart_lines_cart_active',
      'tambah baris cart CONVERTED',
    );
    await rejects(
      () => db.query(`UPDATE cart_lines SET qty = 1 WHERE id = $1`, [kept[0].id]),
      'cart_lines_cart_active',
      'ubah qty cart CONVERTED',
    );
    await rejects(
      () => db.query(`DELETE FROM cart_lines WHERE id = $1`, [kept[0].id]),
      'cart_lines_cart_active',
      'hapus baris cart CONVERTED',
    );
    await rejects(
      () => db.query(`UPDATE carts SET expires_at = now() WHERE id = $1`, [cart]),
      'carts_identity_immutable',
      'cart CONVERTED diubah',
    );
    // Hapus cart (job pembersihan) menghapus barisnya.
    await db.query(`DELETE FROM carts WHERE id = $1`, [cart]);
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM cart_lines WHERE cart_id = $1`,
      [cart],
    );
    assert.equal(rows[0].n, 0);
  });

  // 50 baris maksimum (SKU sintetis tambahan).
  await inTx(async () => {
    const cart = await insertCart(F.A1);
    for (let i = 0; i < 51; i += 1) {
      const s = randomUUID();
      await db.query(
        `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7)`,
        [s, F.A1.tenant, F.A1.co, F.A1.product, `MX-${i}-${s.slice(0, 6)}`, F.A1.uom, ACTOR],
      );
      const ins = () =>
        db.query(
          `INSERT INTO cart_lines (id, tenant_id, company_id, cart_id, sku_id, qty)
           VALUES ($1, $2, $3, $4, $5, 1)`,
          [randomUUID(), F.A1.tenant, F.A1.co, cart, s],
        );
      if (i < 50) await ins();
      else await rejects(ins, 'cart_lines_max_lines', 'baris ke-51');
    }
    // Upsert SKU yang sudah ada di cart penuh tetap lolos (cart.setLine).
    const { rows: one } = await db.query(
      `SELECT sku_id FROM cart_lines WHERE cart_id = $1 LIMIT 1`,
      [cart],
    );
    await db.query(
      `INSERT INTO cart_lines (id, tenant_id, company_id, cart_id, sku_id, qty)
       VALUES ($1, $2, $3, $4, $5, 7)
       ON CONFLICT (tenant_id, company_id, cart_id, sku_id) DO UPDATE SET qty = EXCLUDED.qty`,
      [randomUUID(), F.A1.tenant, F.A1.co, cart, one[0].sku_id],
    );
  });

  // Token cart unik global.
  await inTx(async () => {
    const t = hash();
    await insertCart(F.A1, { tokenHash: t });
    await rejects(
      () => insertCart(F.B1, { tokenHash: t }),
      'carts_token_hash_uq',
      'token cart ganda',
    );
  });

  // Dua insert paralel pada cart berisi 49 baris: hanya satu yang lolos (READ COMMITTED).
  const cart = await insertCart(F.A1);
  const skus = [];
  for (let i = 0; i < 51; i += 1) {
    const s = randomUUID();
    await db.query(
      `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $5, $6, $7)`,
      [s, F.A1.tenant, F.A1.co, F.A1.product, `PX-${i}-${s.slice(0, 6)}`, F.A1.uom, ACTOR],
    );
    skus.push(s);
  }
  for (const s of skus.slice(0, 49)) {
    await db.query(
      `INSERT INTO cart_lines (id, tenant_id, company_id, cart_id, sku_id, qty)
       VALUES ($1, $2, $3, $4, $5, 1)`,
      [randomUUID(), F.A1.tenant, F.A1.co, cart, s],
    );
  }
  const c1 = new Client({ connectionString: dbUrl });
  const c2 = new Client({ connectionString: dbUrl });
  await c1.connect();
  await c2.connect();
  try {
    const add = (c, s) =>
      c.query(
        `INSERT INTO cart_lines (id, tenant_id, company_id, cart_id, sku_id, qty)
         VALUES ($1, $2, $3, $4, $5, 1)`,
        [randomUUID(), F.A1.tenant, F.A1.co, cart, s],
      );
    await c1.query('BEGIN');
    await c2.query('BEGIN');
    await add(c1, skus[49]);
    const second = add(c2, skus[50]).then(
      () => 'ok',
      (e) => e.constraint,
    );
    await new Promise((r) => globalThis.setTimeout(r, 200));
    await c1.query('COMMIT');
    assert.equal(await second, 'cart_lines_max_lines', 'insert paralel kedua ditolak');
    await c2.query('ROLLBACK');
  } finally {
    await c1.end();
    await c2.end();
  }
  const { rows: total } = await db.query(
    `SELECT count(*)::int AS n FROM cart_lines WHERE cart_id = $1`,
    [cart],
  );
  assert.equal(total[0].n, 50);
});

test('AT-CHK-M3: shipping_methods — kode, tipe, tarif, catatan, unik per storefront', async () => {
  await inTx(async () => {
    const ins = (code, type, fee, note, sf = F.A1.storefront) =>
      db.query(
        `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name,
            method_type, flat_fee, pickup_note, created_by)
         VALUES ($1, $2, $3, $4, $5, 'Metode', $6, $7, $8, $9)`,
        [randomUUID(), F.A1.tenant, F.A1.co, sf, code, type, fee, note, ACTOR],
      );
    await rejects(
      () => ins('kecil', 'PICKUP', null, 'x'),
      'shipping_methods_code_ck',
      'kode huruf kecil',
    );
    await rejects(
      () => ins('X1', 'COD', null, null),
      'shipping_methods_type_ck',
      'tipe tidak dikenal',
    );
    await rejects(
      () => ins('X2', 'FLAT_RATE', null, null),
      'shipping_methods_fee_ck',
      'flat tanpa tarif',
    );
    await rejects(
      () => ins('X3', 'FLAT_RATE', '-1', null),
      'shipping_methods_fee_ck',
      'tarif negatif',
    );
    await rejects(
      () => ins('X4', 'PICKUP', '1000', 'x'),
      'shipping_methods_fee_ck',
      'pickup bertarif',
    );
    await rejects(
      () => ins('X5', 'PICKUP', null, ' '),
      'shipping_methods_pickup_note_ck',
      'pickup tanpa catatan',
    );
    await rejects(
      () => ins('PICKUP', 'PICKUP', null, 'x'),
      'shipping_methods_code_uq',
      'kode ganda',
    );
    // Unik per storefront, bukan per company: FLAT dipakai storefront 1, boleh di storefront 2.
    await ins('FLAT', 'FLAT_RATE', '0', null, F.A1.storefront2);
  });
});

test('AT-CHK-M4: orders — total, aktor, hash, immutable, DELETE ditolak', async () => {
  await inTx(async () => {
    // Harga belum termasuk pajak: pajak ditambahkan.
    await insertOrder(F.A1, { tax: '4400', total: '44400' });
    // Harga termasuk pajak: pajak TIDAK ditambahkan lagi (09 §2.4).
    await insertOrder(F.A1, { tax: '3964', includeTax: true, total: '40000' });
    await rejects(
      () => insertOrder(F.A1, { tax: '3964', includeTax: true, total: '43964' }),
      'orders_total_ck',
      'pajak ganda',
    );
    await insertOrder(F.A1, { shipping: F.A1.flat, shippingAmount: '15000', total: '55000' });
    await rejects(
      () => insertOrder(F.A1, { total: '39999' }),
      'orders_total_ck',
      'total tidak cocok',
    );
    await rejects(
      () => insertOrder(F.A1, { subtotal: '0', total: '0' }),
      'orders_customer_total_ck',
      'checkout customer total nol',
    );
    await rejects(() => insertOrder(F.A1, { currency: 'USD' }), 'orders_currency_ck', 'mata uang');
    const tok = hash();
    await insertOrder(F.A1, { token: tok });
    await rejects(() => insertOrder(F.A2, { token: tok }), 'orders_access_token_uq', 'token ganda');
    await rejects(
      () =>
        db.query(
          `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
              customer_account_id, shipping_method_id, status, placed_at, payment_deadline_at,
              subtotal_amount, prices_include_tax, total_amount, snapshot, created_actor_type,
              created_by)
           VALUES ($1, $2, $3, $4, $5, 'SO-2026-800001', $6, $7, 'PLACED', now(), now(),
              1000, false, 1000, '{}', 'STAFF', $8)`,
          [
            randomUUID(),
            F.A1.tenant,
            F.A1.co,
            F.A1.storefront,
            F.A1.channel,
            F.A1.customer,
            F.A1.pickup,
            ACTOR,
          ],
        ),
      'orders_placed_ck',
      'batas waktu tidak setelah placed_at',
    );
    await rejects(
      () => insertOrder(F.A1, { createdBy: ACTOR }),
      'orders_actor_ck',
      'CUSTOMER dengan created_by',
    );
    await rejects(
      () => insertOrder(F.A1, { actorType: 'STAFF' }),
      'orders_actor_ck',
      'STAFF tanpa created_by',
    );
    await rejects(
      () => insertOrder(F.A1, { ipHash: null }),
      'orders_customer_identity_ck',
      'checkout customer tanpa hash IP',
    );
    await rejects(
      () => insertOrder(F.A1, { deviceHash: randomBytes(20) }),
      'orders_hashes_ck',
      'hash bukan 32 byte',
    );
    await rejects(
      () => insertOrder(F.A1, { number: 'SO-26-1' }),
      'orders_number_ck',
      'format nomor',
    );
    const dupNumber = `SO-2026-9${String(orderSeq).padStart(5, '0')}`;
    await insertOrder(F.A1, { number: dupNumber });
    await rejects(
      () => insertOrder(F.A1, { number: dupNumber }),
      'orders_number_uq',
      'nomor ganda di company yang sama',
    );
    // Nomor sama di company lain boleh (unik per company, AT-CHK-09).
    await insertOrder(F.A2, { number: dupNumber });

    const o = await insertOrder(F.A1);
    await rejects(
      () => db.query(`UPDATE orders SET total_amount = 1 WHERE id = $1`, [o]),
      'orders_immutable',
      'ubah total',
    );
    await rejects(
      () => db.query(`UPDATE orders SET snapshot = '{"x":1}' WHERE id = $1`, [o]),
      'orders_immutable',
      'ubah snapshot',
    );
    await rejects(
      () => db.query(`UPDATE orders SET access_token_hash = $1 WHERE id = $2`, [hash(), o]),
      'orders_immutable',
      'ganti token',
    );
    await db.query(`UPDATE orders SET status = 'CONFIRMED', updated_at = now() WHERE id = $1`, [o]);
    await db.query(`UPDATE orders SET access_token_hash = NULL WHERE id = $1`, [o]);
    await rejects(
      () => db.query(`UPDATE orders SET access_token_hash = $1 WHERE id = $2`, [hash(), o]),
      'orders_immutable',
      'pulihkan token yang dicabut',
    );
    await rejects(
      () => db.query(`UPDATE orders SET status = 'SHIPPED' WHERE id = $1`, [o]),
      'orders_status_ck',
      'status tidak dikenal',
    );
    await rejects(
      () => db.query(`DELETE FROM orders WHERE id = $1`, [o]),
      'orders_immutable',
      'DELETE',
    );

    // Order manual (setelah S5): DRAFT mendapat nomor dan waktu saat ditempatkan.
    const draft = randomUUID();
    await db.query(
      `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
          customer_account_id, shipping_method_id, status, subtotal_amount, discount_amount,
          prices_include_tax, total_amount, snapshot, created_actor_type, created_by)
       VALUES ($1, $2, $3, $4, $5, 'SO-2026-700001', $6, $7, 'DRAFT', 1000, 0, false, 1000, '{}',
          'STAFF', $8)`,
      [
        draft,
        F.A1.tenant,
        F.A1.co,
        F.A1.storefront,
        F.A1.channel,
        F.A1.customer,
        F.A1.pickup,
        ACTOR,
      ],
    );
    await rejects(
      () => db.query(`UPDATE orders SET discount_amount = 2000 WHERE id = $1`, [draft]),
      'orders_immutable',
      'ubah diskon DRAFT',
    );
    await rejects(
      () =>
        db.query(
          `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
              customer_account_id, shipping_method_id, status, subtotal_amount, discount_amount,
              prices_include_tax, total_amount, snapshot, created_actor_type, created_by)
           VALUES ($1, $2, $3, $4, $5, 'SO-2026-700009', $6, $7, 'DRAFT', 1000, 2000, false, 0,
              '{}', 'STAFF', $8)`,
          [
            randomUUID(),
            F.A1.tenant,
            F.A1.co,
            F.A1.storefront,
            F.A1.channel,
            F.A1.customer,
            F.A1.pickup,
            ACTOR,
          ],
        ),
      'orders_amounts_ck',
      'diskon melebihi subtotal',
    );
    await db.query(
      `UPDATE orders SET status = 'PLACED', order_number = 'SO-2026-700002', placed_at = now(),
          payment_deadline_at = now() + interval '6 hours'
        WHERE id = $1`,
      [draft],
    );
    await rejects(
      () => db.query(`UPDATE orders SET order_number = 'SO-2026-700003' WHERE id = $1`, [draft]),
      'orders_immutable',
      'nomor order PLACED',
    );

    // Index parsial batas guest (hanya PLACED) dapat dipakai; tabel kecil membuat planner bebas memilih yang mana.
    await db.query('SET LOCAL enable_seqscan = off');
    const { rows } = await db.query(
      `EXPLAIN SELECT count(*) FROM orders
        WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3
          AND checkout_email_hash = $4 AND status = 'PLACED'`,
      [F.A1.tenant, F.A1.co, F.A1.storefront, hash()],
    );
    assert.match(
      rows.map((r) => r['QUERY PLAN']).join('\n'),
      /orders_unpaid_(email|device|ip)_idx/,
    );
  });
});

test('AT-CHK-09: order_lines dan riwayat append-only; price_source; gudang; gross', async () => {
  await inTx(async () => {
    const o = await insertOrder(F.A1);
    const l = await insertLine(F.A1, o);
    await rejects(
      () => db.query(`UPDATE order_lines SET qty = 1 WHERE id = $1`, [l]),
      'order_lines_immutable',
      'ubah line',
    );
    await rejects(
      () => db.query(`DELETE FROM order_lines WHERE id = $1`, [l]),
      'order_lines_immutable',
      'hapus line',
    );
    await rejects(
      () => insertLine(F.A1, o, { lineNo: 1 }),
      'order_lines_line_no_uq',
      'nomor line ganda',
    );
    // Item price list dari list lain (company sama).
    const otherList = randomUUID();
    const otherItem = randomUUID();
    await db.query(
      `INSERT INTO price_lists (id, tenant_id, company_id, channel_id, name, status, activated_at, created_by)
       VALUES ($1, $2, $3, NULL, 'PL2', 'ACTIVE', now(), $4)`,
      [otherList, F.A1.tenant, F.A1.co, ACTOR],
    );
    await db.query(
      `INSERT INTO price_list_items (id, tenant_id, company_id, price_list_id, sku_id, price,
          effective_from, created_by)
       VALUES ($1, $2, $3, $4, $5, 20000, now() - interval '1 day', $6)`,
      [otherItem, F.A1.tenant, F.A1.co, otherList, F.A1.sku, ACTOR],
    );
    await rejects(
      () => insertLine(F.A1, o, { lineNo: 2, priceItem: otherItem }),
      'order_lines_price_list_item_fk',
      'item milik list lain',
    );
    await rejects(
      () => insertLine(F.A1, o, { lineNo: 2, source: 'CHANNEL_LIST' }),
      'order_lines_price_source_ck',
      'enum lama',
    );
    await rejects(
      () => insertLine(F.A1, o, { lineNo: 2, source: 'SKU_BASE' }),
      'order_lines_price_source_ck',
      'SKU_BASE dengan price list',
    );
    await insertLine(F.A1, o, {
      lineNo: 2,
      source: 'SKU_BASE',
      priceList: null,
      priceItem: null,
      unitPrice: '25000',
      qty: '1',
      gross: '25000',
    });
    await rejects(
      () => insertLine(F.A1, o, { lineNo: 3, gross: '39999' }),
      'order_lines_amounts_ck',
      'gross ≠ harga × qty',
    );
    // SKU tanpa stok: tanpa gudang dan tanpa estimasi cost (09 §4.2 butir 11).
    await rejects(
      () => insertLine(F.A1, o, { lineNo: 3, sku: F.A1.skuNoStock, track: false }),
      'order_lines_warehouse_ck',
      'non-stok dengan gudang',
    );
    await rejects(
      () => insertLine(F.A1, o, { lineNo: 3, wh: null }),
      'order_lines_warehouse_ck',
      'stok tanpa gudang',
    );
    await insertLine(F.A1, o, { lineNo: 3, sku: F.A1.skuNoStock, track: false, wh: null });
    await insertLine(F.A1, o, { lineNo: 4, cost: '12000.5' });

    const h = randomUUID();
    await db.query(
      `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, to_status, actor_type)
       VALUES ($1, $2, $3, $4, 'PLACED', 'CUSTOMER')`,
      [h, F.A1.tenant, F.A1.co, o],
    );
    await rejects(
      () => db.query(`UPDATE order_status_history SET reason = 'x' WHERE id = $1`, [h]),
      'order_append_only',
      'ubah riwayat',
    );
    await rejects(
      () => db.query(`DELETE FROM order_status_history WHERE id = $1`, [h]),
      'order_append_only',
      'hapus riwayat',
    );
    const hist = (from, to, actor, actorId = null) =>
      db.query(
        `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, from_status,
            to_status, actor_type, actor_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [randomUUID(), F.A1.tenant, F.A1.co, o, from, to, actor, actorId],
      );
    await rejects(
      () => hist('PLACED', 'PLACED', 'SYSTEM'),
      'order_status_history_status_ck',
      'status sama',
    );
    await rejects(
      () => hist('PLACED', 'EXPIRED', 'STAFF'),
      'order_status_history_actor_ck',
      'STAFF tanpa id',
    );
    await rejects(
      () => hist('PLACED', 'EXPIRED', 'CUSTOMER', ACTOR),
      'order_status_history_actor_ck',
      'CUSTOMER dengan id',
    );
    await hist('PLACED', 'EXPIRED', 'SYSTEM');
  });
});

test('AT-CHK-M5: payments — satu per order, kode unik, kolom jumlah immutable', async () => {
  await inTx(async () => {
    const o = await insertOrder(F.A1);
    const pay = (mode, code, amount = '40000') =>
      db.query(
        `INSERT INTO payments (id, tenant_id, company_id, order_id, method, amount_due,
            unique_code_mode, unique_code, deadline_at)
         VALUES ($1, $2, $3, $4, 'MANUAL_TRANSFER', $5, $6, $7, now() + interval '6 hours')
         RETURNING id`,
        [randomUUID(), F.A1.tenant, F.A1.co, o, amount, mode, code],
      );
    await rejects(() => pay('NONE', 12), 'payments_unique_code_ck', 'NONE dengan kode');
    await rejects(() => pay('ADD_1_999', null), 'payments_unique_code_ck', 'ADD tanpa kode');
    await rejects(() => pay('ADD_1_999', 1000), 'payments_unique_code_ck', 'kode > 999');
    await rejects(() => pay('NONE', null, '0'), 'payments_amount_ck', 'jumlah nol');
    const { rows } = await pay('NONE', null);
    const p = rows[0].id;
    await rejects(() => pay('NONE', null), 'payments_order_uq', 'payment kedua');
    await rejects(
      () => db.query(`UPDATE payments SET amount_due = 1 WHERE id = $1`, [p]),
      'payments_immutable',
      'ubah jumlah',
    );
    for (const [col, val] of [
      ['unique_code_mode', `'ADD_1_999', unique_code = 5`],
      ['deadline_at', `now() + interval '1 day'`],
    ]) {
      await rejects(
        () => db.query(`UPDATE payments SET ${col} = ${val} WHERE id = $1`, [p]),
        'payments_immutable',
        `ubah ${col}`,
      );
    }
    await rejects(
      () => db.query(`UPDATE payments SET method = 'QRIS' WHERE id = $1`, [p]),
      'payments_immutable',
      'ubah metode',
    );
    const o2 = await insertOrder(F.A1);
    await rejects(
      () => db.query(`UPDATE payments SET order_id = $1 WHERE id = $2`, [o2, p]),
      'payments_immutable',
      'pindah order',
    );
    await rejects(
      () => db.query(`UPDATE payments SET status = 'LUNAS' WHERE id = $1`, [p]),
      'payments_status_ck',
      'status tidak dikenal',
    );
    for (const s of [
      'UNDER_REVIEW',
      'PAID',
      'PARTIALLY_REFUNDED',
      'REFUNDED',
      'EXPIRED',
      'CANCELLED',
    ]) {
      await db.query(`UPDATE payments SET status = $1, partially_received = true WHERE id = $2`, [
        s,
        p,
      ]);
    }
    await rejects(
      () => db.query(`DELETE FROM payments WHERE id = $1`, [p]),
      'payments_immutable',
      'DELETE',
    );
  });
});

test('AT-CHK-M6: cash_bank_accounts — tanda transfer hanya untuk BANK ACTIVE lengkap', async () => {
  await inTx(async () => {
    await rejects(
      () =>
        db.query(`UPDATE cash_bank_accounts SET show_for_transfer = true WHERE id = $1`, [
          preCashBank,
        ]),
      'cash_bank_accounts_transfer_ck',
      'tanpa nama pemilik',
    );
    await db.query(
      `UPDATE cash_bank_accounts SET show_for_transfer = true, account_holder = 'PT CHK A1'
        WHERE id = $1`,
      [preCashBank],
    );
    await rejects(
      () =>
        db.query(`UPDATE cash_bank_accounts SET status = 'INACTIVE' WHERE id = $1`, [preCashBank]),
      'cash_bank_accounts_transfer_ck',
      'nonaktif dengan tanda',
    );
    await db.query(
      `UPDATE cash_bank_accounts SET status = 'INACTIVE', show_for_transfer = false WHERE id = $1`,
      [preCashBank],
    );
    const cash = randomUUID();
    await db.query(
      `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, created_by)
       VALUES ($1, $2, $3, 'KAS-1', 'CASH', 'Kas', $4)`,
      [cash, F.A1.tenant, F.A1.co, ACTOR],
    );
    await rejects(
      () =>
        db.query(
          `UPDATE cash_bank_accounts SET show_for_transfer = true, account_holder = 'X' WHERE id = $1`,
          [cash],
        ),
      'cash_bank_accounts_transfer_ck',
      'kas tunai',
    );
  });
});

test('AT-CHK-M7: grant app_rw dan tidak ada SECURITY DEFINER baru', async () => {
  const { rows } = await db.query(
    `SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privs
       FROM information_schema.role_table_grants
      WHERE grantee = 'app_rw' AND table_name = ANY($1)
      GROUP BY table_name`,
    [NEW_TABLES],
  );
  const privs = Object.fromEntries(rows.map((r) => [r.table_name, r.privs]));
  assert.equal(privs.carts, 'DELETE,INSERT,SELECT,UPDATE');
  assert.equal(privs.cart_lines, 'DELETE,INSERT,SELECT,UPDATE');
  assert.equal(privs.shipping_methods, 'INSERT,SELECT,UPDATE');
  for (const t of [
    'customer_accounts',
    'orders',
    'order_lines',
    'order_status_history',
    'payments',
  ]) {
    assert.equal(privs[t], 'INSERT,SELECT', t);
  }

  const { rows: definers } = await db.query(
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef
        AND p.proname IN ('cart_lines_guard', 'carts_identity_immutable',
          'cart_lines_identity_immutable', 'customer_accounts_identity_immutable',
          'orders_immutable', 'order_lines_immutable', 'order_append_only', 'payments_immutable')`,
  );
  assert.deepEqual(definers, []);

  // app_rw: hapus baris cart boleh, hapus order tidak.
  await asApp({ tenant: F.A1.tenant, company: F.A1.co }, async () => {
    const cart = await insertCart(F.A1);
    await db.query(
      `INSERT INTO cart_lines (id, tenant_id, company_id, cart_id, sku_id, qty)
       VALUES ($1, $2, $3, $4, $5, 2)`,
      [randomUUID(), F.A1.tenant, F.A1.co, cart, F.A1.sku],
    );
    const del = await db.query(`DELETE FROM cart_lines WHERE cart_id = $1`, [cart]);
    assert.equal(del.rowCount, 1);
    await rejectsCode(
      () => db.query(`DELETE FROM order_lines`),
      '42501',
      'app_rw DELETE order_lines',
    );
  });
});

test('AT-CHK-M8: customer_accounts — email, telepon, kind, identitas immutable', async () => {
  await inTx(async () => {
    const ins = (email, norm, phone = null, kind = 'GUEST', fx = F.A1) =>
      db.query(
        `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email,
            full_name, phone, kind)
         VALUES ($1, $2, $3, $4, $5, 'Sari Contoh', $6, $7) RETURNING id`,
        [randomUUID(), fx.tenant, fx.co, norm, email, phone, kind],
      );
    await rejects(
      () => ins('Sari@Contoh.Test', 'Sari@Contoh.Test'),
      'customer_accounts_email_ck',
      'tidak dinormalkan',
    );
    await rejects(
      () => ins('bukan-email', 'bukan-email'),
      'customer_accounts_email_ck',
      'format email',
    );
    await rejects(
      () => ins('a@b.test', 'a@b.test', '081234567890'),
      'customer_accounts_phone_ck',
      'telepon lokal',
    );
    await rejects(
      () => ins('a@b.test', 'a@b.test', null, 'REGISTERED'),
      'customer_accounts_kind_ck',
      'kind S2b',
    );
    const { rows } = await ins(' Sari@Contoh.Test ', 'sari@contoh.test', '+6281234567890');
    await rejects(
      () => ins('SARI@contoh.test', 'sari@contoh.test'),
      'customer_accounts_email_uq',
      'email ganda',
    );
    // Email sama di company lain boleh.
    await ins('sari@contoh.test', 'sari@contoh.test', null, 'GUEST', F.A2);
    await rejects(
      () =>
        db.query(
          `UPDATE customer_accounts SET email_normalized = 'lain@contoh.test', email = 'lain@contoh.test'
            WHERE id = $1`,
          [rows[0].id],
        ),
      'customer_accounts_identity_immutable',
      'ganti email',
    );
  });
});
