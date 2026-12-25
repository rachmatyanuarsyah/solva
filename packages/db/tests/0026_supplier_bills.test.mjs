/**
 * R1a S8b — migration 0026 (tagihan kurir, titipan ongkir, pembayaran supplier).
 * Kontrak: docs/contracts/r1a/13-kontrak-purchasing.md §2.2, §2.3, §6. DEC-R1A-65–68, DEF-R1A-110.
 *
 *   (migrasi)      Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent.
 *   AT-BIL-01 [K]  Transisi bill dan isi terkunci; nomor unik kecuali VOID; amount_paid; satu tagihan
 *                  utama per shipment; entri titipan dan pembaliknya; saldo ≥ 0; RLS dan grant.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0026_supplier_bills.test.mjs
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
const FILE = '0026_supplier_bills.sql';
const DB_MAIN = `solva_bil_${process.pid}`;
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
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0026')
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

const TABLES = [
  'supplier_bills',
  'supplier_bill_lines',
  'supplier_payments',
  'shipment_charges',
  'fulfillment_billing_waivers',
];

let billSeq = 0;

async function supplier(f, type = 'COURIER') {
  const id = randomUUID();
  await db.query(
    `INSERT INTO suppliers (id, tenant_id, company_id, supplier_type, name, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, f.tenant, f.co, type, `Supplier ${id}`, ACTOR],
  );
  return id;
}

/** Header jurnal sebagai target FK (isi jurnal diuji di 0012); trigger dan FK dilewati. */
async function journal(f) {
  const id = randomUUID();
  await db.query(`SET session_replication_role = replica`);
  await db.query(
    `INSERT INTO journal_entries (id, tenant_id, company_id, journal_number, entry_type, status,
        effective_period_id, document_date, posted_at, description, source_type, source_id,
        source_version, posting_purpose, policy_version_id, request_hash, correlation_id,
        created_by, accounting_date)
     VALUES ($1, $2, $3, $4, 'SYSTEM', 'POSTED', $1, current_date, now(), 'uji', 'UJI', $1, 1,
        'P-09', $1, repeat('0', 64), $1, $5, current_date)`,
    [id, f.tenant, f.co, `JU-2026-${String((billSeq += 1)).padStart(6, '0')}`, ACTOR],
  );
  await db.query(`SET session_replication_role = DEFAULT`);
  return id;
}

/** Order dengan titipan `collected` dan satu shipment BOOKED. */
async function shipmentOf(f, collected = '20000') {
  const { o, fu } = await handedOver(f);
  const s = await insertShipment(f, o, fu);
  if (collected !== null) await entry(f, o, 'COLLECTED', collected);
  return { o, fu, s };
}

const SOURCE = {
  COLLECTED: 'PAYMENT_RECEIPT',
  REFUNDED: 'REFUND',
  COURIER_BILLED: 'SUPPLIER_BILL_LINE',
  COURIER_BILL_VOIDED: 'SUPPLIER_BILL_LINE',
  SURPLUS_CLOSED: 'PASS_THROUGH_CLOSURE',
  SURPLUS_REOPENED: 'PASS_THROUGH_CLOSURE',
};

async function entry(f, o, type, amount, over = {}) {
  const id = over.id ?? randomUUID();
  const source = over.source ?? randomUUID();
  await db.query(
    `INSERT INTO shipping_pass_through_entries (id, tenant_id, company_id, order_id, shipment_id,
        entry_type, amount, source_type, source_id, reversal_of_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      f.tenant,
      f.co,
      o,
      over.shipment ?? null,
      type,
      amount,
      over.sourceType ?? SOURCE[type],
      source,
      over.reversalOf ?? null,
    ],
  );
  return { id, source };
}

async function insertBill(f, over = {}) {
  const id = randomUUID();
  const b = {
    type: 'COURIER',
    supplierType: 'COURIER',
    number: `B-${String((billSeq += 1))}`,
    date: '2026-01-05',
    due: '2026-01-19',
    total: '10000',
    status: 'DRAFT',
    ...over,
  };
  b.supplier ??= await supplier(f, b.supplierType);
  await db.query(
    `INSERT INTO supplier_bills (id, tenant_id, company_id, bill_type, supplier_id, supplier_type,
        bill_number, bill_date, due_date, total, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      f.tenant,
      f.co,
      b.type,
      b.supplier,
      b.supplierType,
      b.number,
      b.date,
      b.due,
      b.total,
      b.status,
      ACTOR,
    ],
  );
  return { id, f, supplier: b.supplier, number: b.number };
}

async function billLine(b, x, over = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO supplier_bill_lines (id, tenant_id, company_id, supplier_bill_id, line_no,
        shipment_id, order_id, charge_kind, amount, pass_through_amount, seller_amount)
     VALUES ($1, $2, $3, $4,
        (SELECT coalesce(max(line_no), 0) + 1 FROM supplier_bill_lines WHERE supplier_bill_id = $4),
        $5, $6, $7, $8, $9, $10)`,
    [
      id,
      b.f.tenant,
      b.f.co,
      b.id,
      x.s,
      x.o,
      over.kind ?? 'MAIN',
      over.amount ?? '10000',
      over.pass ?? null,
      over.seller ?? null,
    ],
  );
  return id;
}

async function update(table, id, set) {
  const keys = Object.keys(set);
  await db.query(
    `UPDATE ${table} SET ${keys.map((k, i) => `${k} = $${String(i + 2)}`).join(', ')} WHERE id = $1`,
    [id, ...keys.map((k) => set[k])],
  );
}

const split = (line, pass, seller) =>
  update('supplier_bill_lines', line, { pass_through_amount: pass, seller_amount: seller });

const POSTED = async (f) => ({
  status: 'POSTED',
  journal_entry_id: await journal(f),
  posted_by: userA,
  posted_at: new Date(),
});
const VOIDED = async (f, posted = true) => ({
  status: 'VOID',
  void_journal_id: posted ? await journal(f) : null,
  voided_by: userA,
  voided_at: new Date(),
  void_reason: 'salah input',
});

/** Bill 10.000 satu baris, sudah diposting. */
async function postedBill(f, over) {
  const x = await shipmentOf(f);
  const b = await insertBill(f, over);
  b.line = await billLine(b, x);
  b.x = x;
  await split(b.line, '10000', '0');
  if (over?.charged !== false) b.charge = await charge(b);
  await update('supplier_bills', b.id, await POSTED(f));
  return b;
}

async function payment(b, amount, over = {}) {
  const id = randomUUID();
  const f = b.f;
  await db.query(
    `INSERT INTO supplier_payments (id, tenant_id, company_id, supplier_bill_id,
        cash_bank_account_id, paid_on, amount, reference, status, journal_entry_id, created_by)
     VALUES ($1, $2, $3, $4, $5, current_date, $6, 'TRF', $7, $8, $9)`,
    [
      id,
      f.tenant,
      f.co,
      b.id,
      over.bank ?? f.bank,
      amount,
      over.status ?? 'POSTED',
      await journal(f),
      ACTOR,
    ],
  );
  return id;
}

const immediate = () => db.query('SET CONSTRAINTS ALL IMMEDIATE');

test('0026: migrator wajib superuser; idempotent; RLS FORCE', async () => {
  const role = `bil_plain_${process.pid}`;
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
    `SELECT count(*)::int AS n FROM pg_class
      WHERE relname = ANY($1) AND relrowsecurity AND relforcerowsecurity`,
    [TABLES],
  );
  assert.equal(rows[0].n, TABLES.length);
});

test('AT-BIL-01 [K]: transisi bill, isi terkunci setelah DRAFT, nomor unik kecuali VOID', async () => {
  const f = F.A1;
  await inTx(async () => {
    const x = await shipmentOf(f);
    const b = await insertBill(f);
    await rejects(() => insertBill(f, { status: 'POSTED' }), 'supplier_bills_guard', 'INSERT');
    await rejects(
      () => insertBill(f, { supplierType: 'GOODS' }),
      'supplier_bills_type_ck',
      'COURIER untuk supplier barang',
    );
    await rejects(
      async () => insertBill(f, { supplier: await supplier(f, 'GOODS') }),
      'supplier_bills_supplier_fk',
      'tipe supplier dipalsukan',
    );
    await rejects(
      () => insertBill(f, { supplier: b.supplier, number: b.number.toLowerCase() }),
      'supplier_bills_number_uq',
      'nomor sama',
    );
    await rejects(() => insertBill(f, { due: '2026-01-04' }), 'supplier_bills_due_ck', 'tempo');
    await rejects(() => insertBill(f, { total: '0' }), 'supplier_bills_paid_ck', 'total 0');

    const go = await POSTED(f);
    await rejects(() => update('supplier_bills', b.id, go), 'supplier_bills_guard', 'tanpa baris');
    await rejects(
      () => billLine(b, x, { pass: '10000', seller: '0' }),
      'supplier_bill_lines_guard',
      'baris baru sudah terbagi',
    );
    b.line = await billLine(b, x);
    await rejects(() => billLine(b, x), 'supplier_bill_lines_shipment_uq', 'jenis ganda');
    await rejects(
      async () => billLine(b, { s: x.s, o: (await handedOver(f)).o }, { kind: 'RETURN' }),
      'supplier_bill_lines_shipment_fk',
      'shipment order lain',
    );
    await rejects(() => update('supplier_bills', b.id, go), 'supplier_bills_guard', 'belum dibagi');
    await rejects(() => split(b.line, '9000', '0'), 'supplier_bill_lines_split_ck', 'Σ porsi');
    await split(b.line, '10000', '0');
    await rejects(() => split(b.line, '0', '10000'), 'supplier_bill_lines_guard', 'bagi ulang');
    await rejects(
      async () => {
        await update('supplier_bills', b.id, { total: '9000' });
        await update('supplier_bills', b.id, go);
      },
      'supplier_bills_guard',
      'total ≠ baris',
    );
    await rejects(
      () => update('supplier_bills', b.id, { ...go, journal_entry_id: null }),
      'supplier_bills_posted_ck',
      'tanpa jurnal',
    );
    await rejects(
      () => update('supplier_bills', b.id, { ...go, total: '10001' }),
      'supplier_bills_guard',
      'posting sambil mengubah total',
    );
    await update('supplier_bills', b.id, go);
    for (const [fn, constraint, label] of [
      [() => billLine(b, x, { kind: 'RETURN' }), 'supplier_bill_lines_guard', 'baris susulan'],
      [
        () => db.query(`DELETE FROM supplier_bill_lines WHERE id = $1`, [b.line]),
        'supplier_bill_lines_guard',
        'hapus baris',
      ],
      [
        () => update('supplier_bills', b.id, { bill_number: 'X' }),
        'supplier_bills_guard',
        'nomor setelah posting',
      ],
      [
        () => update('supplier_bills', b.id, { status: 'DRAFT' }),
        'supplier_bills_guard',
        'kembali DRAFT',
      ],
      [
        () => db.query(`DELETE FROM supplier_bills WHERE id = $1`, [b.id]),
        'supplier_bills_guard',
        'DELETE',
      ],
      [
        async () => update('supplier_bills', b.id, { ...(await VOIDED(f)), void_journal_id: null }),
        'supplier_bills_void_ck',
        'VOID tanpa jurnal',
      ],
    ])
      await rejects(fn, constraint, label);
    await rejects(
      async () => {
        const v = await VOIDED(f);
        await update('supplier_bills', b.id, { ...v, void_journal_id: go.journal_entry_id });
      },
      'supplier_bills_void_ck',
      'jurnal pembalik = jurnal asal',
    );
    await update('supplier_bills', b.id, await VOIDED(f));
    await rejects(
      () => update('supplier_bills', b.id, { status: 'POSTED' }),
      'supplier_bills_guard',
      'VOID terminal',
    );
    // Nomor aslinya dapat dipakai lagi (DEF-R1A-110).
    const again = await insertBill(f, { supplier: b.supplier, number: b.number });
    await update('supplier_bills', again.id, await VOIDED(f, false));
    const line = await insertBill(f);
    await rejects(
      async () => split(await billLine(line, x, { kind: 'RETURN' }), '1', '9999'),
      'supplier_bill_lines_split_ck',
      'retur memakai titipan',
    );
  });
});

test('AT-BIL-01 [K]: amount_paid = Σ pembayaran POSTED; status mengikutinya; pembayaran terkunci', async () => {
  const f = F.A1;
  await inTx(async () => {
    const b = await postedBill(f);
    const paid = (amount_paid, status) => update('supplier_bills', b.id, { amount_paid, status });
    const consistent = async (fn, label) =>
      rejects(
        async () => {
          await fn();
          await immediate();
        },
        'supplier_bill_paid_consistent',
        label,
      );
    await consistent(() => paid('4000', 'PARTIALLY_PAID'), 'tanpa pembayaran');
    await consistent(() => payment(b, '4000'), 'pembayaran tanpa amount_paid');
    for (const [amount, status] of [
      ['4000', 'POSTED'],
      ['4000', 'PAID'],
      ['10000', 'PARTIALLY_PAID'],
      ['0', 'PAID'],
      ['10001', 'PAID'],
    ])
      await rejects(() => paid(amount, status), 'supplier_bills_paid_ck', `${amount} ${status}`);
    const p = await payment(b, '4000');
    await paid('4000', 'PARTIALLY_PAID');
    const p2 = await payment(b, '6000');
    await paid('10000', 'PAID');
    await immediate();
    await db.query('SET CONSTRAINTS ALL DEFERRED');
    await rejects(
      async () => update('supplier_bills', b.id, await VOIDED(f)),
      'supplier_bills_guard',
      'VOID setelah dibayar',
    );
    const reversal = {
      status: 'REVERSED',
      reversal_journal_id: await journal(f),
      reversed_by: userA,
      reversed_at: new Date(),
      reversal_reason: 'transfer kembali',
    };
    await rejects(
      () => update('supplier_payments', p2, { ...reversal, reversal_reason: null }),
      'supplier_payments_reversed_ck',
      'tanpa alasan',
    );
    await rejects(
      () => update('supplier_payments', p2, { ...reversal, amount: '1' }),
      'supplier_payments_guard',
      'jumlah berubah',
    );
    await rejects(
      () => update('supplier_payments', p, { reference: 'X' }),
      'supplier_payments_guard',
      'referensi',
    );
    await rejects(
      () => db.query(`DELETE FROM supplier_payments WHERE id = $1`, [p]),
      'supplier_payments_guard',
      'DELETE',
    );
    await rejects(
      () => payment(b, '1', { bank: F.B1.bank }),
      'supplier_payments_cash_bank_fk',
      'rekening company lain',
    );
    await consistent(() => update('supplier_payments', p2, reversal), 'balik tanpa amount_paid');
    await update('supplier_payments', p2, reversal);
    await paid('4000', 'PARTIALLY_PAID');
    await immediate();
    await rejects(
      () => update('supplier_payments', p2, { status: 'POSTED' }),
      'supplier_payments_guard',
      'kembali POSTED',
    );
  });
});

async function charge(b, over = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO shipment_charges (id, tenant_id, company_id, shipment_id, order_id, bill_line_id,
        bill_number, charge_kind, pass_through_amount, voided_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      b.f.tenant,
      b.f.co,
      b.x.s,
      b.x.o,
      b.line,
      b.number,
      over.kind ?? 'MAIN',
      over.pass ?? '10000',
      over.voidedAt ?? null,
    ],
  );
  return id;
}

test('AT-BIL-01 [K]: satu tagihan utama aktif per shipment; void sekali; tanda append-only', async () => {
  const f = F.A1;
  const matches = (fn, label) =>
    inTx(() =>
      rejects(
        async () => {
          await fn();
          await immediate();
        },
        'shipment_charges_match_bill',
        label,
      ),
    );
  await matches(() => postedBill(f, { charged: false }), 'bill diposting tanpa tagihan shipment');
  await matches(async () => {
    const b = await insertBill(f);
    b.x = await shipmentOf(f);
    b.line = await billLine(b, b.x);
    await charge(b);
  }, 'tagihan shipment untuk draf');
  await matches(async () => {
    const b = await postedBill(f, { charged: false });
    await charge(b, { pass: '1' });
  }, 'porsi berbeda');
  await matches(async () => {
    const b = await postedBill(f);
    await update('supplier_bills', b.id, await VOIDED(f));
  }, 'bill VOID dengan tagihan aktif');
  await inTx(async () => {
    const b = await postedBill(f, { charged: false });
    await rejects(
      () => charge(b, { voidedAt: new Date() }),
      'shipment_charges_guard',
      'lahir void',
    );
    await rejects(() => charge(b, { kind: 'RETURN' }), 'shipment_charges_line_fk', 'jenis lain');
    const c = await charge(b);
    const second = await insertBill(f);
    second.line = await billLine(second, b.x);
    second.x = b.x;
    await rejects(() => charge(second), 'shipment_charges_main_uq', 'MAIN kedua');
    await rejects(
      () => update('shipment_charges', c, { pass_through_amount: '1' }),
      'shipment_charges_guard',
      'ubah jumlah',
    );
    await update('shipment_charges', c, { voided_at: new Date() });
    await rejects(
      () => update('shipment_charges', c, { voided_at: null }),
      'shipment_charges_guard',
      'batal void',
    );
    await charge(second);

    const waive = (fulfillment, order, reason = 'diantar rekan') =>
      db.query(
        `INSERT INTO fulfillment_billing_waivers (id, tenant_id, company_id, fulfillment_id,
            order_id, reason, waived_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [randomUUID(), f.tenant, f.co, fulfillment, order, reason, userA],
      );
    await rejects(
      () => waive(b.x.fu, b.x.o, 'x'),
      'fulfillment_billing_waivers_reason_ck',
      'alasan',
    );
    await waive(b.x.fu, b.x.o);
    await rejects(
      () => waive(b.x.fu, b.x.o),
      'fulfillment_billing_waivers_fulfillment_uq',
      'dua kali',
    );
    const other = await handedOver(f);
    await rejects(
      () => waive(other.fu, b.x.o),
      'fulfillment_billing_waivers_fulfillment_fk',
      'order lain',
    );
    await assert.rejects(db.query(`DELETE FROM fulfillment_billing_waivers`), /append-only/);
  });
});

test('AT-BIL-01 [K]: entri titipan: bentuk per tipe, pembalik tepat, saldo ≥ 0', async () => {
  const f = F.A1;
  await inTx(async () => {
    const x = await shipmentOf(f, '20000');
    const y = await shipmentOf(f, '20000');
    const bad = (type, over, constraint, label, amount = '1000') =>
      rejects(() => entry(f, x.o, type, amount, over), constraint, label);
    const PFX = 'shipping_pass_through_entries';
    await bad('COURIER_BILLED', {}, `${PFX}_shape_ck`, 'tanpa shipment');
    await bad(
      'COURIER_BILLED',
      { shipment: x.s, sourceType: 'REFUND' },
      `${PFX}_shape_ck`,
      'sumber salah',
    );
    await bad('SURPLUS_CLOSED', { shipment: x.s }, `${PFX}_shape_ck`, 'closure + shipment');
    await bad('COURIER_BILL_VOIDED', { shipment: x.s }, `${PFX}_reversal_ck`, 'tanpa entri asal');
    const billed = await entry(f, x.o, 'COURIER_BILLED', '9000', { shipment: x.s });
    const closed = await entry(f, x.o, 'SURPLUS_CLOSED', '11000');
    await immediate();
    await db.query('SET CONSTRAINTS ALL DEFERRED');
    await rejects(
      async () => {
        await entry(f, x.o, 'COURIER_BILLED', '0.0001', { shipment: x.s });
        await immediate();
      },
      'shipping_pass_through_balance',
      'saldo negatif',
    );
    const undo = { shipment: x.s, reversalOf: billed.id, source: billed.source };
    await bad('SURPLUS_CLOSED', { reversalOf: closed.id }, `${PFX}_reversal_ck`, 'bukan pembalik');
    await bad('COURIER_BILL_VOIDED', undo, `${PFX}_reversal_fk`, 'jumlah lain', '8000');
    await bad(
      'COURIER_BILL_VOIDED',
      { ...undo, source: randomUUID() },
      `${PFX}_reversal_fk`,
      'sumber lain',
      '9000',
    );
    await bad(
      'SURPLUS_REOPENED',
      { reversalOf: billed.id, source: billed.source },
      `${PFX}_reversal_fk`,
      'tipe pasangan salah',
      '9000',
    );
    await rejects(
      () => entry(f, y.o, 'COURIER_BILL_VOIDED', '9000', { ...undo, shipment: y.s }),
      `${PFX}_reversal_fk`,
      'order lain',
    );
    const self = randomUUID();
    await bad(
      'SURPLUS_REOPENED',
      { id: self, reversalOf: self },
      `${PFX}_reversal_ck`,
      'membalik dirinya',
    );
    const v = await entry(f, x.o, 'COURIER_BILL_VOIDED', '9000', undo);
    await rejects(
      () =>
        entry(f, x.o, 'COURIER_BILL_VOIDED', '9000', {
          ...undo,
          reversalOf: v.id,
        }),
      `${PFX}_source_uq`,
      'pembalik atas pembalik',
    );
    await entry(f, x.o, 'SURPLUS_REOPENED', '11000', {
      reversalOf: closed.id,
      source: closed.source,
    });
    await immediate();
  });
});

test('AT-BIL-01 [K]: RLS company lain dan grant kolom app_rw', async () => {
  const f = F.A1;
  await db.query('BEGIN');
  const b = await postedBill(f);
  await db.query('COMMIT');
  await db.query('BEGIN');
  await payment(b, '10000');
  await update('supplier_bills', b.id, { amount_paid: '10000', status: 'PAID' });
  await db.query('COMMIT');
  await db.query(
    `INSERT INTO fulfillment_billing_waivers (id, tenant_id, company_id, fulfillment_id, order_id,
        reason, waived_by) VALUES ($1, $2, $3, $4, $5, 'uji RLS', $6)`,
    [randomUUID(), f.tenant, f.co, b.x.fu, b.x.o, userA],
  );
  for (const t of TABLES) {
    await asApp(f, async () => {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${t}`);
      assert.ok(rows[0].n > 0, `${t} terbaca company sendiri`);
    });
    await asApp(F.B1, async () => {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${t}`);
      assert.equal(rows[0].n, 0, `${t} bocor`);
    });
  }
  for (const sql of [
    `UPDATE supplier_bills SET bill_type = 'OPENING'`,
    `UPDATE supplier_bill_lines SET amount = 1`,
    `UPDATE supplier_payments SET amount = 1`,
    `UPDATE shipment_charges SET pass_through_amount = 0`,
    `UPDATE fulfillment_billing_waivers SET reason = 'lain'`,
    `UPDATE shipping_pass_through_entries SET amount = 1`,
    `DELETE FROM supplier_bills`,
    `DELETE FROM supplier_payments`,
    `DELETE FROM shipment_charges`,
    `DELETE FROM fulfillment_billing_waivers`,
  ])
    await asApp(f, () =>
      assert.rejects(db.query(sql), (e) => e.code === '42501', `${sql} harus 42501`),
    );
  await asApp(F.B1, () =>
    assert.rejects(
      insertBill(f, { supplier: b.supplier }),
      (e) => e.code === '42501',
      'INSERT lintas company',
    ),
  );
});

test('AT-BIL-01 [K]: dua transaksi bersamaan tidak membuat saldo titipan negatif', async () => {
  const f = F.A1;
  const { o } = await shipmentOf(f, '20000');
  const two = [new Client({ connectionString: dbUrl }), new Client({ connectionString: dbUrl })];
  const close = async (c) => {
    await c.connect();
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO shipping_pass_through_entries (id, tenant_id, company_id, order_id, entry_type,
          amount, source_type, source_id)
       VALUES ($1, $2, $3, $4, 'SURPLUS_CLOSED', 20000, 'PASS_THROUGH_CLOSURE', $1)`,
      [randomUUID(), f.tenant, f.co, o],
    );
  };
  try {
    for (const c of two) await close(c);
    const r = await Promise.allSettled(two.map((c) => c.query('COMMIT')));
    assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(
      r.find((x) => x.status === 'rejected').reason.constraint,
      'shipping_pass_through_balance',
    );
  } finally {
    for (const c of two) await c.end();
  }
});
