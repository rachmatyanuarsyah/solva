/**
 * R1a S7a — migration 0021 (fulfillment, cost snapshot, invoice, batal per qty).
 * Kontrak: docs/contracts/r1a/11-kontrak-fulfillment.md §2. DEC-R1A-38–43, DEF-R1A-88.
 *
 *   (migrasi)  Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent.
 *   AT-FUL-03  (lapisan DB) Penjaga transisi fulfillment, kolom handover, terminal immutable;
 *              order_lines hanya qty_cancelled yang naik; edge order baru; refund LINE_CANCELLED.
 *   AT-FUL-04  (lapisan DB) Baris fulfillment: sesuai order line, qty hanya turun lewat pecah
 *              sebelum picking, qty_cancelled hanya naik; append-only riwayat/invoice.
 *   AT-FUL-09  (lapisan DB) RLS company lain; grant kolom app_rw.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0021_fulfillment.test.mjs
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
const FILE = '0021_fulfillment.sql';
const DB_MAIN = `solva_ful_${process.pid}`;
const ACTOR = randomUUID();
const PLAN = randomUUID();

let admin;
let db;
let dbUrl;
/** Fixture per company. */
const F = {};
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
    [f.channel2, 'MARKETPLACE'],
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

let userA;

async function seedUser(label) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $3, 'ACTIVE')`,
    [id, `${label}-${id.slice(0, 8)}@contoh.test`, label],
  );
  return id;
}

async function seedBank(f) {
  f.bank = randomUUID();
  await db.query(
    `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, bank_name,
        account_number, created_by)
     VALUES ($1, $2, $3, $4, 'BANK', 'Bank', 'Bank Contoh', '1234567890', $5)`,
    [f.bank, f.tenant, f.co, `BANK-${f.bank.slice(0, 6).toUpperCase()}`, ACTOR],
  );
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
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0021')
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'FUL')`, [
    PLAN,
    `FUL-${PLAN.slice(0, 6)}`,
  ]);
  const tA = await seedTenant('a');
  const tB = await seedTenant('b');
  F.A1 = await seedCompany('A1', tA);
  F.B1 = await seedCompany('B1', tB);
  for (const f of [F.A1, F.B1]) {
    await seedCheckout(f);
    await seedBank(f);
  }
  userA = await seedUser('finance-a');
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

/** Jalankan fn sebagai app_rw dengan konteks, selalu ROLLBACK. */
async function asApp(ctx, fn) {
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE app_rw');
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenant]);
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [ctx.co]);
    return await fn();
  } finally {
    await db.query('ROLLBACK');
  }
}

let fulSeq = 0;
let invSeq = 0;

/** Order CONFIRMED dengan satu line ber-stok (qty 3). */
async function confirmedOrder(f) {
  const o = await insertOrder(f, { subtotal: '60000', total: '60000' });
  const line = randomUUID();
  await db.query(
    `INSERT INTO order_lines (id, tenant_id, company_id, order_id, line_no, sku_id, product_id,
        sku_code, product_name, sku_name, track_inventory, qty, unit_price, price_source,
        line_gross_amount, line_net_amount, warehouse_id)
     VALUES ($1, $2, $3, $4, 1, $5, $6, 'SKU', 'Kopi', '250 g', true, 3, 20000, 'SKU_BASE',
        60000, 60000, $7)`,
    [line, f.tenant, f.co, o, f.sku, f.product, f.wh],
  );
  await db.query(`UPDATE orders SET status = 'CONFIRMED' WHERE id = $1`, [o]);
  return { o, line };
}

async function insertFulfillment(f, orderId, over = {}) {
  fulSeq += 1;
  const id = over.id ?? randomUUID();
  await db.query(
    `INSERT INTO fulfillments (id, tenant_id, company_id, order_id, warehouse_id,
        fulfillment_number, status, split_from_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      f.tenant,
      f.co,
      orderId,
      over.warehouse ?? f.wh,
      `FUL-2026-${String(fulSeq).padStart(6, '0')}`,
      over.status ?? 'PENDING',
      over.splitFrom ?? null,
      ACTOR,
    ],
  );
  return id;
}

async function insertFulfillmentLine(f, fulfillmentId, orderId, lineId, over = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO fulfillment_lines (id, tenant_id, company_id, fulfillment_id, order_id,
        order_line_id, sku_id, qty)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, f.tenant, f.co, fulfillmentId, orderId, lineId, over.sku ?? f.sku, over.qty ?? '3'],
  );
  return id;
}

async function insertInvoice(f, orderId, fulfillmentId, over = {}) {
  invSeq += 1;
  const id = randomUUID();
  await db.query(
    `INSERT INTO sales_invoices (id, tenant_id, company_id, invoice_number, order_id,
        fulfillment_id, invoice_date, subtotal_net, shipping_reimbursement, total, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, current_date, $7, $8, $9, $10)`,
    [
      id,
      f.tenant,
      f.co,
      `INV-2026-${String(invSeq).padStart(6, '0')}`,
      orderId,
      fulfillmentId,
      over.subtotal ?? '60000',
      over.shipping ?? '0',
      over.total ?? '60000',
      ACTOR,
    ],
  );
  return id;
}

test('migrasi 0021: migrator wajib superuser; idempotent', async () => {
  const role = `ful_plain_${process.pid}`;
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
    `SELECT count(*)::int AS n FROM pg_tables WHERE tablename = ANY($1::text[]) AND rowsecurity`,
    [
      [
        'fulfillments',
        'fulfillment_lines',
        'fulfillment_events',
        'cost_snapshots',
        'sales_invoices',
        'sales_invoice_lines',
      ],
    ],
  );
  assert.equal(rows[0].n, 6, 'RLS aktif di enam tabel baru');
});

test('AT-FUL-03 (DB): order_lines qty_cancelled, edge order, refund LINE_CANCELLED', async () => {
  const f = F.A1;
  const { o, line } = await confirmedOrder(f);
  await inTx(async () => {
    await db.query(`UPDATE order_lines SET qty_cancelled = 1 WHERE id = $1`, [line]);
    await rejects(
      () => db.query(`UPDATE order_lines SET qty_cancelled = 0 WHERE id = $1`, [line]),
      'order_lines_immutable',
      'qty_cancelled turun',
    );
    await rejects(
      () => db.query(`UPDATE order_lines SET qty_cancelled = 4 WHERE id = $1`, [line]),
      'order_lines_qty_cancelled_ck',
      'qty_cancelled > qty',
    );
    await rejects(
      () => db.query(`UPDATE order_lines SET unit_price = 1 WHERE id = $1`, [line]),
      'order_lines_immutable',
      'kolom lain',
    );
  });
  await inTx(async () => {
    await db.query(`UPDATE orders SET status = 'IN_FULFILLMENT' WHERE id = $1`, [o]);
    await db.query(`UPDATE orders SET status = 'PARTIALLY_FULFILLED' WHERE id = $1`, [o]);
    await db.query(`UPDATE orders SET status = 'FULFILLED' WHERE id = $1`, [o]);
    await rejects(
      () => db.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = $1`, [o]),
      'orders_transition',
      'FULFILLED → CANCELLED',
    );
  });
  await inTx(async () => {
    await db.query(`UPDATE orders SET status = 'IN_FULFILLMENT' WHERE id = $1`, [o]);
    await db.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = $1`, [o]);
  });
  await inTx(async () => {
    await db.query(`UPDATE orders SET status = 'IN_FULFILLMENT' WHERE id = $1`, [o]);
    await rejects(
      () => db.query(`UPDATE orders SET status = 'CONFIRMED' WHERE id = $1`, [o]),
      'orders_transition',
      'IN_FULFILLMENT → CONFIRMED',
    );
  });
  const { rows } = await db.query(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'refunds_reason_ck'`,
  );
  assert.match(rows[0].def, /LINE_CANCELLED/);
});

test('AT-FUL-03/04 (DB): transisi fulfillment, kolom handover, baris, append-only', async () => {
  const f = F.A1;
  const { o, line } = await confirmedOrder(f);
  const fu = await insertFulfillment(f, o);
  const fl = await insertFulfillmentLine(f, fu, o, line);
  await inTx(async () => {
    await rejects(
      () => db.query(`UPDATE fulfillments SET status = 'PICKING' WHERE id = $1`, [fu]),
      'fulfillments_transition',
      'PENDING → PICKING',
    );
    await rejects(
      () => db.query(`UPDATE fulfillments SET warehouse_id = $2 WHERE id = $1`, [fu, randomUUID()]),
      'fulfillments_transition',
      'gudang tetap',
    );
    await rejects(
      () => db.query(`UPDATE fulfillments SET status = 'EXCEPTION' WHERE id = $1`, [fu]),
      'fulfillments_transition',
      'PENDING → EXCEPTION',
    );
    await rejects(
      () => db.query(`DELETE FROM fulfillments WHERE id = $1`, [fu]),
      'fulfillments_transition',
      'DELETE',
    );
  });
  // Baris: SKU lain / order lain ditolak; qty hanya turun sebelum picking.
  await inTx(async () => {
    const other = await confirmedOrder(f);
    await rejects(
      () => insertFulfillmentLine(f, fu, o, other.line),
      'fulfillment_lines_guard',
      'order line milik order lain',
    );
    await rejects(
      () => insertFulfillmentLine(f, fu, o, line, { sku: f.skuNoStock }),
      'fulfillment_lines_guard',
      'SKU berbeda',
    );
    await db.query(`UPDATE fulfillment_lines SET qty = 2 WHERE id = $1`, [fl]);
    await rejects(
      () => db.query(`UPDATE fulfillment_lines SET qty = 3 WHERE id = $1`, [fl]),
      'fulfillment_lines_guard',
      'qty naik',
    );
    await db.query(`UPDATE fulfillment_lines SET qty_cancelled = 1 WHERE id = $1`, [fl]);
    await rejects(
      () => db.query(`UPDATE fulfillment_lines SET qty_cancelled = 0 WHERE id = $1`, [fl]),
      'fulfillment_lines_guard',
      'qty_cancelled turun',
    );
    await rejects(
      () => db.query(`DELETE FROM fulfillment_lines WHERE id = $1`, [fl]),
      'fulfillment_lines_guard',
      'DELETE baris',
    );
    await db.query(`UPDATE fulfillments SET status = 'ALLOCATED' WHERE id = $1`, [fu]);
    await db.query(`UPDATE fulfillments SET status = 'PICKING' WHERE id = $1`, [fu]);
    await rejects(
      () => db.query(`UPDATE fulfillment_lines SET qty = 1 WHERE id = $1`, [fl]),
      'fulfillment_lines_guard',
      'qty turun saat PICKING',
    );
    await rejects(
      () => db.query(`UPDATE fulfillments SET status = 'EXCEPTION' WHERE id = $1`, [fu]),
      'fulfillments_exception_ck',
      'EXCEPTION tanpa alasan',
    );
    await db.query(
      `UPDATE fulfillments SET status = 'EXCEPTION', exception_reason = 'Barang kurang' WHERE id = $1`,
      [fu],
    );
    await db.query(`UPDATE fulfillment_lines SET qty = 1 WHERE id = $1`, [fl]);
    await rejects(
      () => db.query(`UPDATE fulfillments SET exception_reason = 'Lain' WHERE id = $1`, [fu]),
      'fulfillments_transition',
      'alasan tanpa transisi',
    );
    await db.query(
      `UPDATE fulfillments SET status = 'PACKED', exception_reason = NULL WHERE id = $1`,
      [fu],
    );
  });
  // Handover: kolom handover wajib bersama HANDED_OVER; terminal immutable.
  await inTx(async () => {
    await db.query(`UPDATE fulfillments SET status = 'ALLOCATED' WHERE id = $1`, [fu]);
    await rejects(
      () => db.query(`UPDATE fulfillments SET status = 'HANDED_OVER' WHERE id = $1`, [fu]),
      'fulfillments_handover_ck',
      'tanpa invoice',
    );
    const inv = await insertInvoice(f, o, fu);
    await rejects(
      () => db.query(`UPDATE fulfillments SET sales_invoice_id = $2 WHERE id = $1`, [fu, inv]),
      'fulfillments_transition',
      'invoice tanpa HANDED_OVER',
    );
    await db.query(
      `UPDATE fulfillments SET status = 'HANDED_OVER', sales_invoice_id = $2,
          handed_over_at = now(), handed_over_by = $3 WHERE id = $1`,
      [fu, inv, userA],
    );
    await rejects(
      () => db.query(`UPDATE fulfillments SET updated_at = now() WHERE id = $1`, [fu]),
      'fulfillments_transition',
      'terminal',
    );
    await rejects(
      () => db.query(`UPDATE fulfillment_lines SET qty_cancelled = 2 WHERE id = $1`, [fl]),
      'fulfillment_lines_guard',
      'baris terminal',
    );
    await rejects(
      () => insertFulfillmentLine(f, fu, o, line),
      'fulfillment_lines_guard',
      'baris baru di fulfillment terminal',
    );
    await rejects(
      () => db.query(`UPDATE sales_invoices SET total = 1 WHERE id = $1`, [inv]),
      'fulfillment_append_only',
      'invoice append-only',
    );
    await rejects(
      () => insertInvoice(f, o, fu),
      'sales_invoices_fulfillment_uq',
      'satu invoice per fulfillment',
    );
  });
  await inTx(async () => {
    await rejects(
      () => insertInvoice(f, o, fu, { subtotal: '60000', shipping: '10000', total: '60000' }),
      'sales_invoices_amounts_ck',
      'total tidak sama',
    );
  });
  await inTx(async () => {
    const inv = await insertInvoice(f, o, fu);
    await rejects(
      () =>
        db.query(
          `INSERT INTO sales_invoice_lines (id, tenant_id, company_id, sales_invoice_id, order_id,
              fulfillment_id, line_kind, description, qty, unit_price, line_net_amount)
           VALUES ($1, $2, $3, $4, $5, $6, 'GOODS', 'Kopi', 1, 1, 1)`,
          [randomUUID(), f.tenant, f.co, inv, o, fu],
        ),
      'sales_invoice_lines_kind_ck',
      'baris barang tanpa order line',
    );
  });
  // Riwayat append-only; pemecahan memakai order yang sama; satu fulfillment asal per gudang.
  await inTx(async () => {
    const ev = randomUUID();
    await db.query(
      `INSERT INTO fulfillment_events (id, tenant_id, company_id, fulfillment_id, event_type,
          from_status, to_status, actor_type, actor_id)
       VALUES ($1, $2, $3, $4, 'STATUS', 'PENDING', 'ALLOCATED', 'USER', $5)`,
      [ev, f.tenant, f.co, fu, userA],
    );
    await rejects(
      () => db.query(`DELETE FROM fulfillment_events WHERE id = $1`, [ev]),
      'fulfillment_append_only',
      'riwayat append-only',
    );
  });
  await inTx(async () => {
    await rejects(
      () => insertFulfillment(f, o),
      'fulfillments_auto_uq',
      'fulfillment asal kedua di gudang sama',
    );
    await insertFulfillment(f, o, { splitFrom: fu });
    const other = await confirmedOrder(f);
    await rejects(
      () => insertFulfillment(f, other.o, { splitFrom: fu }),
      'fulfillments_split_fk',
      'pecahan order lain',
    );
  });
});

test('AT-FUL-03/04 (DB): fulfillment lahir PENDING, pecahan gudang sama, reservasi milik baris, P-03', async () => {
  const f = F.A1;
  const { o, line } = await confirmedOrder(f);
  await inTx(async () => {
    await rejects(
      () => insertFulfillment(f, o, { status: 'PACKED' }),
      'fulfillments_warehouse',
      'lahir PACKED',
    );
  });
  const fu = await insertFulfillment(f, o);
  await inTx(async () => {
    const w2 = randomUUID();
    await db.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type, is_sellable,
          created_by)
       VALUES ($1, $2, $3, $4, 'W2', 'PHYSICAL', true, $5)`,
      [w2, f.tenant, f.co, `W2-${w2.slice(0, 6)}`, ACTOR],
    );
    await rejects(
      () => insertFulfillment(f, o, { splitFrom: fu, warehouse: w2 }),
      'fulfillments_split_fk',
      'pecahan gudang lain',
    );
  });
  // Reservasi: milik order line, SKU, dan gudang fulfillment.
  const other = await confirmedOrder(f);
  const resv = randomUUID();
  await db.query(
    `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id,
        quantity_on_hand)
     VALUES ($1, $2, $3, $4, $5, 10)
     ON CONFLICT DO NOTHING`,
    [randomUUID(), f.tenant, f.co, f.wh, f.sku],
  );
  await db.query(
    `INSERT INTO inventory_reservations (id, tenant_id, company_id, warehouse_id, sku_id,
        source_type, source_id, quantity, status, created_by)
     VALUES ($1, $2, $3, $4, $5, 'ORDER_LINE', $6, 3, 'ACTIVE', $7)`,
    [resv, f.tenant, f.co, f.wh, f.sku, other.line, ACTOR],
  );
  await inTx(async () => {
    await rejects(
      () =>
        db.query(
          `INSERT INTO fulfillment_lines (id, tenant_id, company_id, fulfillment_id, order_id,
              order_line_id, sku_id, qty, reservation_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 3, $8)`,
          [randomUUID(), f.tenant, f.co, fu, o, line, f.sku, resv],
        ),
      'fulfillment_lines_guard',
      'reservasi order line lain',
    );
  });
  // Baris hanya ke fulfillment PENDING.
  await inTx(async () => {
    await db.query(`UPDATE fulfillments SET status = 'ALLOCATED' WHERE id = $1`, [fu]);
    await rejects(
      () => insertFulfillmentLine(f, fu, o, line),
      'fulfillment_lines_guard',
      'baris ke ALLOCATED',
    );
  });
  // qty batal order line hanya saat order dipenuhi; baris baru tanpa qty batal.
  await inTx(async () => {
    const placed = await insertOrder(f);
    const l2 = randomUUID();
    await rejects(
      () =>
        db.query(
          `INSERT INTO order_lines (id, tenant_id, company_id, order_id, line_no, sku_id,
              product_id, sku_code, product_name, sku_name, track_inventory, qty, unit_price,
              price_source, line_gross_amount, line_net_amount, qty_cancelled, warehouse_id)
           VALUES ($1, $2, $3, $4, 1, $5, $6, 'SKU', 'Kopi', '250 g', true, 2, 20000, 'SKU_BASE',
              40000, 40000, 1, $7)`,
          [l2, f.tenant, f.co, placed, f.sku, f.product, f.wh],
        ),
      'order_lines_immutable',
      'baris baru dengan qty batal',
    );
    await db.query(
      `INSERT INTO order_lines (id, tenant_id, company_id, order_id, line_no, sku_id,
          product_id, sku_code, product_name, sku_name, track_inventory, qty, unit_price,
          price_source, line_gross_amount, line_net_amount, warehouse_id)
       VALUES ($1, $2, $3, $4, 1, $5, $6, 'SKU', 'Kopi', '250 g', true, 2, 20000, 'SKU_BASE',
          40000, 40000, $7)`,
      [l2, f.tenant, f.co, placed, f.sku, f.product, f.wh],
    );
    await rejects(
      () => db.query(`UPDATE order_lines SET qty_cancelled = 1 WHERE id = $1`, [l2]),
      'order_lines_immutable',
      'qty batal saat PLACED',
    );
  });
  // Ongkir sekali per order.
  await inTx(async () => {
    const inv = await insertInvoice(f, o, fu, { shipping: '10000', total: '70000' });
    const ship = () =>
      db.query(
        `INSERT INTO sales_invoice_lines (id, tenant_id, company_id, sales_invoice_id, order_id,
            fulfillment_id, line_kind, description, qty, unit_price, line_net_amount)
         VALUES ($1, $2, $3, $4, $5, $6, 'SHIPPING_REIMBURSEMENT', 'Penggantian ongkos kirim',
            1, 10000, 10000)`,
        [randomUUID(), f.tenant, f.co, inv, o, fu],
      );
    await ship();
    await rejects(ship, 'sales_invoice_lines_shipping_uq', 'ongkir kedua');
  });
  const { rows } = await db.query(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname = 'inventory_posting_gl_links_purpose_ck'`,
  );
  assert.match(rows[0].def, /P-03/);
});

test('AT-FUL-09 (DB): RLS company lain dan grant kolom app_rw', async () => {
  const f = F.A1;
  const { o, line } = await confirmedOrder(f);
  const fu = await insertFulfillment(f, o);
  await insertFulfillmentLine(f, fu, o, line);
  await asApp(F.B1, async () => {
    const { rows } = await db.query(`SELECT id FROM fulfillments WHERE id = $1`, [fu]);
    assert.equal(rows.length, 0, 'company lain tidak melihat');
  });
  await asApp(f, async () => {
    const { rows } = await db.query(`SELECT id FROM fulfillments WHERE id = $1`, [fu]);
    assert.equal(rows.length, 1);
    await db.query(
      `UPDATE fulfillments SET status = 'ALLOCATED', updated_at = now() WHERE id = $1`,
      [fu],
    );
    await db.query('SAVEPOINT t');
    await assert.rejects(
      db.query(`UPDATE fulfillments SET fulfillment_number = 'FUL-2026-999999' WHERE id = $1`, [
        fu,
      ]),
      /permission denied/,
    );
    await db.query('ROLLBACK TO SAVEPOINT t');
    await assert.rejects(
      db.query(`DELETE FROM fulfillments WHERE id = $1`, [fu]),
      /permission denied/,
    );
  });
  await asApp(f, async () => {
    // Grant kolom DRAFT (0019) ada; trigger menolak untuk order non-DRAFT.
    await assert.rejects(
      db.query(`UPDATE order_lines SET unit_price = 1 WHERE id = $1`, [line]),
      /baris order tidak dapat diubah/,
    );
  });
  await asApp(f, async () => {
    await db.query(`UPDATE order_lines SET qty_cancelled = 1 WHERE id = $1`, [line]);
  });
});
