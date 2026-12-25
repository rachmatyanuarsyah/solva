/**
 * R1a S8a — migration 0025 (supplier, PO, penerimaan barang).
 * Kontrak: docs/contracts/r1a/13-kontrak-purchasing.md §2.1, §3.1, §5. DEC-R1A-62–71.
 *
 *   (migrasi)      Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent.
 *   AT-PUR-01 [K]  Setiap pasangan transisi PO; isi terkunci setelah DRAFT; DELETE; FK lintas PO,
 *                  gudang, dan company; base UOM SKU; RLS dan grant kolom app_rw.
 *   AT-PUR-03 [K]  (lapisan DB) quantity_received = Σ penerimaan POSTED dan status PO sesuai.
 *   AT-PUR-04      (lapisan DB) Penerimaan hanya POSTED → REVERSED dengan jejak lengkap.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0025_purchasing.test.mjs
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
const FILE = '0025_purchasing.sql';
const DB_MAIN = `solva_pur_${process.pid}`;
const ACTOR = randomUUID();
const PLAN = randomUUID();
const TABLES = [
  'suppliers',
  'supplier_bank_accounts',
  'purchase_orders',
  'purchase_order_lines',
  'goods_receipts',
  'goods_receipt_lines',
];

let admin;
let db;
let dbUrl;
let user;
let seq = 0;
/** Fixture per company. */
const F = {};

function migrationSql(file) {
  return readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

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

/** Jalankan fn sebagai app_rw dalam konteks company, di-ROLLBACK. */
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
    [tenant, `pur-${key}-${tenant.slice(0, 6)}`, PLAN],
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
    [f.co, tenant, `PT PUR ${key}`, ACTOR],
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
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0025')
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'PUR')`, [
    PLAN,
    `PUR-${PLAN.slice(0, 6)}`,
  ]);
  const tA = await seedTenant('a');
  const tB = await seedTenant('b');
  F.A1 = await seedCompany('A1', tA);
  F.A2 = await seedCompany('A2', tA);
  F.B1 = await seedCompany('B1', tB);
  user = randomUUID();
  await db.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Uji', 'ACTIVE')`,
    [user, `pur-${user.slice(0, 8)}@contoh.test`],
  );
  for (const f of Object.values(F)) {
    await db.query(`SELECT accounting_provision_company($1, $2, $3)`, [f.tenant, f.co, ACTOR]);
    f.period = (
      await db.query(`SELECT id FROM accounting_periods WHERE company_id = $1 LIMIT 1`, [f.co])
    ).rows[0].id;
  }
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

async function supplier(f, type = 'GOODS') {
  const id = randomUUID();
  await db.query(
    `INSERT INTO suppliers (id, tenant_id, company_id, supplier_type, name, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, f.tenant, f.co, type, `Supplier ${id}`, ACTOR],
  );
  return id;
}

async function addLine(f, po, over = {}) {
  const l = {
    id: randomUUID(),
    sku: f.sku,
    wh: f.wh,
    uom: f.uom,
    base: f.uom,
    conversion: '1',
    quantity: '10',
    price: '1000',
    tax: false,
    received: '0',
    ...over,
  };
  await db.query(
    `INSERT INTO purchase_order_lines (id, tenant_id, company_id, purchase_order_id, line_no, sku_id,
        warehouse_id, purchase_uom_id, base_uom_id, conversion_to_base, quantity, unit_price,
        tax_creditable, quantity_received)
     VALUES ($1, $2, $3, $4,
        (SELECT coalesce(max(line_no), 0) + 1 FROM purchase_order_lines WHERE purchase_order_id = $4),
        $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      l.id,
      f.tenant,
      f.co,
      po,
      l.sku,
      l.wh,
      l.uom,
      l.base,
      l.conversion,
      l.quantity,
      l.price,
      l.tax,
      l.received,
    ],
  );
  return l.id;
}

/** PO draf dengan satu baris qty 10. */
async function order(f, over = {}) {
  seq += 1;
  const id = randomUUID();
  await db.query(
    `INSERT INTO purchase_orders (id, tenant_id, company_id, po_number, supplier_id, status,
        order_date, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, current_date, $7)`,
    [
      id,
      f.tenant,
      f.co,
      `PO-2026-${String(seq).padStart(6, '0')}`,
      over.supplier ?? (await supplier(f)),
      over.status ?? 'DRAFT',
      ACTOR,
    ],
  );
  const line = over.empty ? null : await addLine(f, id);
  return { id, line, f };
}

const STAMP = {
  APPROVED: { approved_by: () => user, approved_at: () => new Date() },
  CANCELLED: {
    cancelled_by: () => user,
    cancelled_at: () => new Date(),
    status_reason: () => 'alasan',
  },
  CLOSED: { closed_by: () => user, closed_at: () => new Date(), status_reason: () => 'alasan' },
};

async function update(table, id, set) {
  const keys = Object.keys(set).filter((k) => set[k] !== undefined);
  await db.query(
    `UPDATE ${table} SET ${keys.map((k, i) => `${k} = $${String(i + 2)}`).join(', ')} WHERE id = $1`,
    [id, ...keys.map((k) => set[k])],
  );
}

/** Transisi balik ke APPROVED tidak menyentuh jejak persetujuan. */
const STAMP_KEEP = { approved_by: undefined, approved_at: undefined };

const move = (po, status, extra = {}) =>
  update('purchase_orders', po.id, {
    status,
    ...Object.fromEntries(Object.entries(STAMP[status] ?? {}).map(([k, v]) => [k, v()])),
    ...extra,
  });

/** Posting inventory minimal sebagai target FK (isi mesin posting diuji di paket domain). */
async function posting(f, reversalOf = null) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO inventory_postings (id, tenant_id, company_id, posting_type, source_type, source_id,
        idempotency_key, request_hash, occurred_at, document_date, effective_period_id,
        reversal_of_posting_id, created_by, correlation_id)
     VALUES ($1::uuid, $2, $3, $4, 'GOODS_RECEIPT', $1, $1::text, repeat('0', 64), now(), current_date,
        $5, $6, $7, $1)`,
    [id, f.tenant, f.co, reversalOf === null ? 'RECEIPT' : 'REVERSAL', f.period, reversalOf, ACTOR],
  );
  await db.query(
    `INSERT INTO inventory_posting_gl_links (id, tenant_id, company_id, inventory_posting_id,
        posting_purpose, skip_reason, created_by)
     VALUES ($1, $2, $3, $4, 'P-08', 'NO_GL_IMPACT', $5)`,
    [randomUUID(), f.tenant, f.co, id, ACTOR],
  );
  return id;
}

async function receiptLine(po, id, { line, wh, qty, value }) {
  const f = po.f;
  await db.query(
    `INSERT INTO goods_receipt_lines (id, tenant_id, company_id, goods_receipt_id, purchase_order_id,
        purchase_order_line_id, warehouse_id, location_id, line_no, quantity, quantity_base,
        unit_cost_base, value)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
        (SELECT coalesce(max(line_no), 0) + 1 FROM goods_receipt_lines WHERE goods_receipt_id = $4), $9, $9, 1000, $10)`,
    [randomUUID(), f.tenant, f.co, id, po.id, line ?? po.line, wh ?? f.wh, f.loc, qty, value],
  );
}

async function receipt(po, { qty = '4', value = '4000', total = value, line, wh, status } = {}) {
  const f = po.f;
  seq += 1;
  const id = randomUUID();
  const post = await posting(f);
  await db.query(
    `INSERT INTO goods_receipts (id, tenant_id, company_id, receipt_number, purchase_order_id,
        warehouse_id, status, document_date, total_value, inventory_posting_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, current_date, $8, $9, $10)`,
    [
      id,
      f.tenant,
      f.co,
      `GR-${String(seq)}`,
      po.id,
      wh ?? f.wh,
      status ?? 'POSTED',
      total,
      post,
      ACTOR,
    ],
  );
  await receiptLine(po, id, { line, wh, qty, value });
  return { id, post };
}

/** PO dengan penerimaan `qty` dan status yang sesuai, di-commit. */
async function received(f, qty) {
  const po = await order(f);
  await move(po, 'APPROVED');
  await db.query('BEGIN');
  po.receipt = await receipt(po, { qty, value: '1000' });
  await update('purchase_order_lines', po.line, { quantity_received: qty });
  await move(po, Number(qty) >= 10 ? 'RECEIVED' : 'PARTIALLY_RECEIVED');
  await db.query('COMMIT');
  return po;
}

/** PO dua baris dengan penerimaan baris pertama saja. */
async function addLineTo(f) {
  const po = await order(f);
  po.line2 = await addLine(f, po.id);
  await move(po, 'APPROVED');
  await db.query('BEGIN');
  po.receipt = await receipt(po, { qty: '4', value: '1000' });
  await update('purchase_order_lines', po.line, { quantity_received: '4' });
  await move(po, 'PARTIALLY_RECEIVED');
  await db.query('COMMIT');
  return po;
}

const immediate = () => db.query('SET CONSTRAINTS ALL IMMEDIATE');

test('0025: migrator wajib superuser; idempotent; RLS FORCE', async () => {
  const role = `pur_plain_${process.pid}`;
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

test('AT-PUR-01 [K]: transisi PO hanya sesuai 13 §3.1; DELETE ditolak', async () => {
  const f = F.A1;
  const make = {
    DRAFT: () => order(f),
    APPROVED: async () => {
      const po = await order(f);
      await move(po, 'APPROVED');
      return po;
    },
    PARTIALLY_RECEIVED: () => received(f, '4'),
    RECEIVED: () => received(f, '10'),
    CLOSED: async () => {
      const po = await received(f, '10');
      await move(po, 'CLOSED');
      return po;
    },
    CANCELLED: async () => {
      const po = await order(f);
      await move(po, 'CANCELLED');
      return po;
    },
  };
  const goods = ['APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED'];
  const allowed = new Set([
    'DRAFT>APPROVED',
    'DRAFT>CANCELLED',
    'APPROVED>CANCELLED',
    'PARTIALLY_RECEIVED>CLOSED',
    'RECEIVED>CLOSED',
    ...goods.flatMap((a) => goods.filter((b) => b !== a).map((b) => `${a}>${b}`)),
  ]);
  for (const from of Object.keys(make)) {
    const po = await make[from]();
    for (const to of Object.keys(make)) {
      if (to === from) continue;
      const go = () => move(po, to, from !== 'DRAFT' && to === 'APPROVED' ? STAMP_KEEP : {});
      await db.query('BEGIN');
      // Status penerimaan yang tidak sesuai qty ditolak saat commit; di sini hanya transisinya.
      if (allowed.has(`${from}>${to}`)) await go();
      else await rejects(go, 'purchase_orders_guard', `${from} → ${to}`);
      await db.query('ROLLBACK');
    }
    await db.query('BEGIN');
    await rejects(
      () => db.query(`DELETE FROM purchase_orders WHERE id = $1`, [po.id]),
      'purchase_orders_guard',
      `DELETE ${from}`,
    );
    await db.query('ROLLBACK');
  }
  await inTx(async () => {
    await rejects(
      () => order(f, { status: 'APPROVED', empty: true }),
      'purchase_orders_guard',
      'INSERT non-DRAFT',
    );
    const empty = await order(f, { empty: true });
    await rejects(() => move(empty, 'APPROVED'), 'purchase_orders_guard', 'tanpa baris');
    const po = await make.APPROVED();
    await rejects(
      () => move(po, 'CANCELLED', { status_reason: null }),
      'purchase_orders_reason_ck',
      'batal APPROVED tanpa alasan',
    );
  });
});

test('AT-PUR-01 [K]: isi PO terkunci setelah DRAFT; CHECK baris; FK tipe, UOM, company', async () => {
  const f = F.A1;
  await inTx(async () => {
    const po = await order(f);
    const other = await supplier(f);
    await update('purchase_orders', po.id, { supplier_id: other, note: 'ubah saat draf' });
    for (const [over, constraint] of [
      [{ quantity: '0' }, 'purchase_order_lines_quantity_ck'],
      [{ price: '-1' }, 'purchase_order_lines_price_ck'],
      [{ tax: true }, 'purchase_order_lines_tax_ck'],
      [{ conversion: '2' }, 'purchase_order_lines_conversion_ck'],
      [{ received: '1' }, 'purchase_order_lines_guard'],
      [{ base: randomUUID() }, 'purchase_order_lines_sku_fk'],
      [{ wh: F.A2.wh }, 'purchase_order_lines_warehouse_fk'],
      [{ sku: F.B1.sku, base: F.B1.uom, uom: f.uom }, 'purchase_order_lines_sku_fk'],
    ])
      await rejects(() => addLine(f, po.id, over), constraint, JSON.stringify(over));
    await rejects(
      () => db.query(`UPDATE skus SET base_uom_id = $2 WHERE id = $1`, [f.sku, randomUUID()]),
      'purchase_order_lines_sku_fk',
      'INV-C2',
    );
    await rejects(
      async () => order(f, { supplier: await supplier(f, 'COURIER') }),
      'purchase_orders_supplier_fk',
      'supplier kurir',
    );
    await rejects(
      async () => order(f, { supplier: await supplier(F.A2) }),
      'purchase_orders_supplier_fk',
      'supplier company lain',
    );
    await move(po, 'APPROVED');
    for (const [fn, constraint, label] of [
      [() => addLine(f, po.id), 'purchase_order_lines_guard', 'tambah baris'],
      [
        () => update('purchase_order_lines', po.line, { quantity: '11' }),
        'purchase_order_lines_guard',
        'ubah qty',
      ],
      [
        () => db.query(`DELETE FROM purchase_order_lines WHERE id = $1`, [po.line]),
        'purchase_order_lines_guard',
        'hapus baris',
      ],
      [() => update('purchase_orders', po.id, { note: 'x' }), 'purchase_orders_guard', 'catatan'],
      [
        async () =>
          update('purchase_orders', po.id, { supplier_id: await supplier(f), status: 'RECEIVED' }),
        'purchase_orders_guard',
        'status + supplier',
      ],
    ])
      await rejects(fn, constraint, label);
  });
});

test('AT-PUR-03 [K]: qty diterima = Σ penerimaan POSTED, nilai = Σ baris, status sesuai', async () => {
  const f = F.A1;
  const cases = [
    [
      'qty tanpa penerimaan',
      (po) => update('purchase_order_lines', po.line, { quantity_received: '4' }),
    ],
    ['penerimaan tanpa qty', (po) => receipt(po)],
    [
      'status tidak ikut',
      async (po) => {
        await receipt(po);
        await update('purchase_order_lines', po.line, { quantity_received: '4' });
      },
    ],
    [
      'RECEIVED padahal sebagian',
      async (po) => {
        await receipt(po);
        await update('purchase_order_lines', po.line, { quantity_received: '4' });
        await move(po, 'RECEIVED');
      },
    ],
  ];
  for (const [label, fn] of cases) {
    await inTx(async () => {
      const po = await order(f);
      await move(po, 'APPROVED');
      await immediate();
      await db.query('SET CONSTRAINTS ALL DEFERRED');
      await rejects(
        async () => {
          await fn(po);
          await immediate();
        },
        'purchase_order_received_consistent',
        label,
      );
    });
  }
  await inTx(async () => {
    const po = await order(f);
    await move(po, 'APPROVED');
    await rejects(
      () => receipt(po, { total: '4001' }),
      'goods_receipt_lines_total',
      'total ≠ baris',
    );
  });
  const po = await received(f, '4');
  // Sebagai app_rw: baris tambahan di penerimaan lama ditolak, walau nilainya 0 dan qty PO ikut.
  const extra = await addLineTo(f);
  await asApp(f, async () => {
    await rejects(
      () => receiptLine(extra, extra.receipt.id, { line: extra.line2, qty: '5', value: '0' }),
      'goods_receipt_lines_total',
      'baris susulan',
    );
  });
  await inTx(async () => {
    await rejects(
      async () => {
        await receipt(extra, { line: extra.line2, value: '4000' });
        await immediate();
      },
      'purchase_order_received_consistent',
      'penerimaan baris lain tanpa qty',
    );
  });
  await inTx(async () => {
    await rejects(
      async () => {
        await move(po, 'CANCELLED');
      },
      'purchase_orders_guard',
      'batal setelah penerimaan',
    );
  });
});

test('AT-PUR-04: penerimaan hanya POSTED → REVERSED lengkap; append-only; FK PO dan gudang', async () => {
  const f = F.A1;
  const po = await received(f, '4');
  const other = await received(f, '4');
  await inTx(async () => {
    const id = po.receipt.id;
    const rev = await posting(f, po.receipt.post);
    const full = {
      status: 'REVERSED',
      reversal_posting_id: rev,
      reversed_by: user,
      reversed_at: new Date(),
      reversal_reason: 'salah input',
    };
    await rejects(
      () => update('goods_receipts', id, { ...full, reversal_reason: null }),
      'goods_receipts_reversed_ck',
      'tanpa alasan',
    );
    await rejects(
      () => update('goods_receipts', id, { ...full, total_value: '1' }),
      'goods_receipts_guard',
      'nilai berubah',
    );
    await rejects(
      () => update('goods_receipts', id, { note: 'x' }),
      'goods_receipts_guard',
      'catatan',
    );
    await rejects(
      () => db.query(`DELETE FROM goods_receipts WHERE id = $1`, [id]),
      'goods_receipts_guard',
      'DELETE',
    );
    await rejects(
      () => db.query(`UPDATE goods_receipt_lines SET value = 0 WHERE goods_receipt_id = $1`, [id]),
      'goods_receipt_lines_append_only',
      'baris',
    );
    await rejects(
      () => receipt(po, { line: other.line }),
      'goods_receipt_lines_order_line_fk',
      'baris PO lain',
    );
    await rejects(
      async () => {
        await update('goods_receipts', id, full);
        await immediate();
      },
      'purchase_order_received_consistent',
      'dibalik tanpa mengurangi qty',
    );
    await update('goods_receipts', id, full);
    await update('purchase_order_lines', po.line, { quantity_received: '0' });
    await move(po, 'APPROVED', STAMP_KEEP);
    await immediate();
    await rejects(
      () => update('goods_receipts', id, { status: 'POSTED' }),
      'goods_receipts_guard',
      'kembali POSTED',
    );
  });
});

test('AT-PUR-01 [K]: RLS company lain; grant app_rw; supplier dan rekening', async () => {
  const f = F.A1;
  const po = await received(f, '4');
  await db.query(
    `INSERT INTO supplier_bank_accounts (id, tenant_id, company_id, supplier_id, version, bank_name,
        account_number, account_holder, set_by)
     SELECT $1, tenant_id, company_id, supplier_id, 1, 'Bank Uji', '1234567', 'PT Uji', $2
       FROM purchase_orders WHERE id = $3`,
    [randomUUID(), user, po.id],
  );
  for (const t of TABLES) {
    await asApp(f, async () => {
      const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${t}`);
      assert.ok(rows[0].n > 0, `${t} terbaca company sendiri`);
    });
    for (const other of [F.A2, F.B1])
      await asApp(other, async () => {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${t}`);
        assert.equal(rows[0].n, 0, `${t} bocor`);
      });
  }
  for (const sql of [
    `UPDATE purchase_order_lines SET unit_price = 1`,
    `UPDATE goods_receipts SET total_value = 1`,
    `UPDATE goods_receipt_lines SET value = 1`,
    `UPDATE supplier_bank_accounts SET account_number = '99999'`,
    `UPDATE suppliers SET supplier_type = 'COURIER'`,
    `UPDATE purchase_orders SET po_number = 'x'`,
    `DELETE FROM goods_receipts`,
    `DELETE FROM suppliers`,
    `DELETE FROM purchase_orders`,
  ])
    await asApp(f, () =>
      assert.rejects(db.query(sql), (e) => e.code === '42501', `${sql} harus 42501`),
    );
  await asApp(F.A2, () =>
    assert.rejects(
      db.query(
        `INSERT INTO suppliers (id, tenant_id, company_id, supplier_type, name, created_by)
         VALUES ($1, $2, $3, 'GOODS', 'Lintas', $4)`,
        [randomUUID(), f.tenant, f.co, ACTOR],
      ),
      (e) => e.code === '42501',
    ),
  );
  await inTx(async () => {
    const s = await supplier(f);
    await rejects(
      () => update('suppliers', s, { supplier_type: 'COURIER' }),
      'suppliers_guard',
      'ganti tipe',
    );
    await rejects(
      () => db.query(`DELETE FROM suppliers WHERE id = $1`, [s]),
      'suppliers_guard',
      'hapus supplier',
    );
    await update('suppliers', s, { name: 'Nama Sama' });
    await rejects(
      async () => update('suppliers', await supplier(f), { name: 'NAMA SAMA' }),
      'suppliers_name_uq',
      'nama ganda',
    );
    await rejects(
      () => db.query(`DELETE FROM supplier_bank_accounts`),
      'supplier_bank_accounts_append_only',
      'rekening',
    );
  });
});
