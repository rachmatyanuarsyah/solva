/**
 * R1a S7b — migration 0023 (shipment, titipan ongkir, penyelesaian order).
 * Kontrak: docs/contracts/r1a/11-kontrak-fulfillment.md §8. DEC-R1A-46–50.
 *
 *   (migrasi)  Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent.
 *   AT-SHP-01  (lapisan DB) Fulfillment wajib HANDED_OVER; satu shipment aktif; kurir dan resi.
 *   AT-SHP-02  (lapisan DB) Setiap pasangan transisi: hanya edge §8.1 yang lolos; kurir/resi
 *              immutable; insert berstatus lain dan DELETE ditolak.
 *   AT-SHP-07  (lapisan DB) Backfill COLLECTED dari jurnal P-01, aman diulang; append-only.
 *   AT-SHP-09  (lapisan DB) RLS company lain; grant kolom app_rw.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0023_shipments.test.mjs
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
const FILE = '0023_shipments.sql';
const DB_MAIN = `solva_shp_${process.pid}`;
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
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0023')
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

test('migrasi 0023: migrator wajib superuser; idempotent', async () => {
  const role = `shp_plain_${process.pid}`;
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
    [['shipments', 'shipment_events', 'shipping_pass_through_entries']],
  );
  assert.equal(rows[0].n, 3, 'RLS aktif di tiga tabel baru');
});

/** Order dengan satu fulfillment; `HANDED_OVER` lewat transisi yang sah. */
async function handedOver(f, { done = true } = {}) {
  const { o, line } = await confirmedOrder(f);
  const fu = await insertFulfillment(f, o);
  await insertFulfillmentLine(f, fu, o, line);
  if (done) {
    const inv = await insertInvoice(f, o, fu);
    await db.query(`UPDATE fulfillments SET status = 'ALLOCATED' WHERE id = $1`, [fu]);
    await db.query(
      `UPDATE fulfillments SET status = 'HANDED_OVER', handed_over_at = now(), handed_over_by = $2,
          sales_invoice_id = $3 WHERE id = $1`,
      [fu, userA, inv],
    );
  }
  return { o, fu };
}

async function insertShipment(f, o, fu, over = {}) {
  const id = randomUUID();
  const s = {
    status: 'BOOKED',
    courier: 'JNE',
    name: null,
    tracking: 'JNE0001',
    basis: null,
    on: null,
    reason: null,
    ...over,
  };
  const booked = s.status !== 'DRAFT';
  await db.query(
    `INSERT INTO shipments (id, tenant_id, company_id, order_id, fulfillment_id, status,
        courier_code, courier_name, tracking_number, booked_at, booked_by, delivery_basis,
        delivered_on, status_reason, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, clock_timestamp())`,
    [
      id,
      f.tenant,
      f.co,
      o,
      fu,
      s.status,
      s.courier,
      s.name,
      s.tracking,
      booked ? new Date() : null,
      booked ? userA : null,
      s.basis,
      s.on,
      s.reason,
      ACTOR,
    ],
  );
  return id;
}

const STATES = {
  DRAFT: {},
  BOOKED: {},
  IN_TRANSIT: {},
  'DELIVERED:ACTUAL': { basis: 'ACTUAL', on: '2026-01-02' },
  'DELIVERED:ASSUMED': { basis: 'ASSUMED', on: '2026-01-02' },
  FAILED: { reason: 'gagal antar' },
  CANCELLED: { reason: 'resi salah' },
  RETURN_TO_SENDER: { reason: 'ditolak' },
};

const move = (id, state) => {
  const v = STATES[state];
  return db.query(
    `UPDATE shipments SET status = $2, delivery_basis = $3, delivered_on = $4, status_reason = $5,
        booked_at = CASE WHEN status = 'DRAFT' AND $2 = 'BOOKED' THEN now() ELSE booked_at END,
        booked_by = CASE WHEN status = 'DRAFT' AND $2 = 'BOOKED' THEN $6::uuid ELSE booked_by END
      WHERE id = $1`,
    [id, state.split(':')[0], v.basis ?? null, v.on ?? null, v.reason ?? null, userA],
  );
};

/** Shipment baru dipaksa ke `state` tanpa trigger. */
async function inState(f, o, fu, state) {
  await db.query(`SET LOCAL session_replication_role = replica`);
  const id = await insertShipment(f, o, fu, { status: state.split(':')[0], ...STATES[state] });
  await db.query(`SET LOCAL session_replication_role = origin`);
  return id;
}

test('AT-SHP-01: fulfillment wajib HANDED_OVER; satu shipment aktif; kurir dan resi', async () => {
  const f = F.A1;
  await inTx(async () => {
    const open = await handedOver(f, { done: false });
    await rejects(
      () => insertShipment(f, open.o, open.fu),
      'shipments_insert_guard',
      'belum handover',
    );
    const { o, fu } = await handedOver(f);
    for (const st of ['DELIVERED:ACTUAL', 'FAILED', 'IN_TRANSIT']) {
      await rejects(
        () => insertShipment(f, o, fu, { status: st.split(':')[0], ...STATES[st] }),
        'shipments_insert_guard',
        `insert ${st}`,
      );
    }
    for (const [over, constraint] of [
      [{ tracking: null }, 'shipments_tracking_ck'],
      [{ tracking: 'A B C' }, 'shipments_tracking_ck'],
      [{ courier: 'OTHER' }, 'shipments_courier_ck'],
      [{ name: 'X Kurir' }, 'shipments_courier_ck'],
      [{ reason: 'tanpa sebab' }, 'shipments_reason_ck'],
    ]) {
      await rejects(() => insertShipment(f, o, fu, over), constraint, JSON.stringify(over));
    }
    // Order fulfillment lain.
    const lain = await handedOver(f);
    await rejects(
      () => insertShipment(f, lain.o, fu),
      'shipments_fulfillment_fk',
      'order dan fulfillment berbeda',
    );
    const a = await insertShipment(f, o, fu);
    await rejects(() => insertShipment(f, o, fu), 'shipments_active_uq', 'aktif kedua');
    await move(a, 'FAILED');
    await insertShipment(f, o, fu, { courier: 'SELF', tracking: null });
  });
});

test('AT-SHP-02: hanya edge kontrak yang lolos; identitas immutable; DELETE ditolak', async () => {
  const f = F.A1;
  const allowed = new Set([
    'DRAFT>BOOKED',
    'BOOKED>IN_TRANSIT',
    'BOOKED>DELIVERED:ACTUAL',
    'BOOKED>DELIVERED:ASSUMED',
    'BOOKED>FAILED',
    'BOOKED>CANCELLED',
    'BOOKED>RETURN_TO_SENDER',
    'IN_TRANSIT>DELIVERED:ACTUAL',
    'IN_TRANSIT>DELIVERED:ASSUMED',
    'IN_TRANSIT>FAILED',
    'IN_TRANSIT>RETURN_TO_SENDER',
    'DELIVERED:ASSUMED>FAILED',
    'DELIVERED:ASSUMED>RETURN_TO_SENDER',
    'FAILED>RETURN_TO_SENDER',
  ]);
  await inTx(async () => {
    const { o, fu } = await handedOver(f);
    for (const from of Object.keys(STATES)) {
      for (const to of Object.keys(STATES)) {
        if (from === to) continue;
        await db.query('SAVEPOINT m');
        const id = await inState(f, o, fu, from);
        let error = null;
        try {
          await move(id, to);
        } catch (e) {
          error = e;
        }
        await db.query('ROLLBACK TO SAVEPOINT m');
        if (allowed.has(`${from}>${to}`)) assert.equal(error, null, `${from} → ${to}`);
        else assert.ok(error !== null && error.code === '23514', `${from} → ${to} harus ditolak`);
      }
    }
    // FAILED → RETURN_TO_SENDER hanya untuk shipment terakhir yang bukan CANCELLED.
    const a = await inState(f, o, fu, 'FAILED');
    const b = await inState(f, o, fu, 'FAILED');
    await inState(f, o, fu, 'CANCELLED');
    await rejects(() => move(a, 'RETURN_TO_SENDER'), 'shipments_transition', 'bukan yang terakhir');
    await move(b, 'RETURN_TO_SENDER');

    const two = await handedOver(f);
    const s = await insertShipment(f, two.o, two.fu);
    for (const set of [
      `tracking_number = 'LAIN001'`,
      `courier_code = 'JNT'`,
      `booked_at = now() - interval '9 days'`,
      `delivered_on = NULL, tracking_number = NULL, courier_code = 'SELF'`,
    ]) {
      await rejects(
        () => db.query(`UPDATE shipments SET ${set} WHERE id = $1`, [s]),
        'shipments_transition',
        set,
      );
    }
    await rejects(
      () => db.query(`DELETE FROM shipments WHERE id = $1`, [s]),
      'shipments_transition',
      'DELETE',
    );
    await move(s, 'DELIVERED:ASSUMED');
    await rejects(
      () => db.query(`UPDATE shipments SET delivered_on = '2026-01-09' WHERE id = $1`, [s]),
      'shipments_transition',
      'isi status tanpa transisi',
    );
  });
});

test('orders: FULFILLED → COMPLETED saja; COMPLETED tidak mundur', async () => {
  const f = F.A1;
  await inTx(async () => {
    const { o } = await confirmedOrder(f);
    const set = (st) => db.query(`UPDATE orders SET status = $2 WHERE id = $1`, [o, st]);
    await rejects(() => set('COMPLETED'), 'orders_transition', 'CONFIRMED → COMPLETED');
    await set('IN_FULFILLMENT');
    await set('PARTIALLY_FULFILLED');
    await rejects(() => set('COMPLETED'), 'orders_transition', 'PARTIALLY_FULFILLED → COMPLETED');
    await set('FULFILLED');
    await set('COMPLETED');
    for (const st of ['FULFILLED', 'CANCELLED', 'IN_FULFILLMENT']) {
      await rejects(() => set(st), 'orders_transition', `COMPLETED → ${st}`);
    }
  });
});

test('AT-SHP-07/09: titipan dan riwayat append-only; RLS company lain; grant app_rw', async () => {
  const f = F.A1;
  const { o, fu } = await handedOver(f);
  const s = await insertShipment(f, o, fu);
  const receipt = randomUUID();
  const entry = (over = {}) => {
    const e = { type: 'COLLECTED', amount: '15000', src: 'PAYMENT_RECEIPT', ship: null, ...over };
    return db.query(
      `INSERT INTO shipping_pass_through_entries (id, tenant_id, company_id, order_id, shipment_id,
          entry_type, amount, source_type, source_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [randomUUID(), f.tenant, f.co, o, e.ship, e.type, e.amount, e.src, receipt],
    );
  };
  await asApp(f, async () => {
    await entry();
    await rejects(() => entry(), 'shipping_pass_through_entries_source_uq', 'sumber ganda');
    await rejects(
      () => entry({ amount: '0', type: 'REFUNDED', src: 'REFUND' }),
      'shipping_pass_through_entries_amount_ck',
      'nol',
    );
    await db.query(
      `INSERT INTO shipment_events (id, tenant_id, company_id, shipment_id, to_status, actor_type)
       VALUES ($1, $2, $3, $4, 'BOOKED', 'SYSTEM')`,
      [randomUUID(), f.tenant, f.co, s],
    );
    for (const sql of [
      `UPDATE shipping_pass_through_entries SET amount = 1`,
      `DELETE FROM shipping_pass_through_entries`,
      `UPDATE shipment_events SET reason = 'ubah'`,
      `UPDATE shipments SET tracking_number = 'LAIN001'`,
      `DELETE FROM shipments`,
    ]) {
      await db.query('SAVEPOINT g');
      await assert.rejects(db.query(sql), /permission denied/, sql);
      await db.query('ROLLBACK TO SAVEPOINT g');
    }
    await db.query(`UPDATE shipments SET status = 'IN_TRANSIT' WHERE id = $1`, [s]);
  });
  await inTx(async () => {
    await entry();
    await rejects(
      () => db.query(`UPDATE shipping_pass_through_entries SET amount = 1`),
      'fulfillment_append_only',
      'append-only titipan',
    );
  });
  await asApp(F.B1, async () => {
    const { rows } = await db.query(`SELECT id FROM shipments WHERE id = $1`, [s]);
    assert.equal(rows.length, 0, 'company lain tidak melihat shipment');
    await db.query('SAVEPOINT g');
    await assert.rejects(insertShipment(f, o, fu), /row-level security|shipments/);
    await db.query('ROLLBACK TO SAVEPOINT g');
  });
  // Email per paket wajib menunjuk shipment (11 §8.8).
  await inTx(async () => {
    const h = randomBytes(32);
    await rejects(
      () =>
        db.query(
          `INSERT INTO notification_deliveries (id, tenant_id, company_id, event_id, template_key,
              recipient_type, recipient_id, recipient_hash, recipient_ref, order_id)
           VALUES ($1, $2, $3, $4, 'order_shipped', 'CUSTOMER', $5::uuid, $6,
              'customer:' || ($5::uuid)::text || ':' || encode($6, 'hex'), $7)`,
          [randomUUID(), f.tenant, f.co, randomUUID(), f.customer, h, o],
        ),
      'notification_deliveries_shipment_ck',
      'order_shipped tanpa shipment',
    );
  });
});
