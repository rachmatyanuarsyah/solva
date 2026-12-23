/**
 * R1a S7a — alokasi gudang berprioritas dan pengaturannya (kontrak
 * docs/contracts/r1a/11-kontrak-fulfillment.md §2.7, §3; FR-075, DEC-R1A-39).
 *
 *   AT-FUL-01  Gudang efektif (filter syarat, fallback default); satu gudang cukup → satu
 *              reservasi; dipecah sesuai prioritas; total kurang → INSUFFICIENT_STOCK tanpa
 *              reservasi tertinggal; order manual memakai prioritas storefront internal;
 *              fulfillment.warehousePriority.get/set (permission, validasi, versi, audit, event).
 *
 * Data sintetis. Prasyarat: migration 0001…0021, role app_rw.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  allocateReservations,
  getLiveOffers,
  getWarehousePriority,
  resolveSellableWarehouses,
  setWarehousePriority,
  STRICT_POLICY_GATE,
  configurePolicyGate,
  createManualOrder,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  placeManualOrder,
  seedRegistry,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

const ACTOR = randomUUID();
let admin;
let pool;

async function q(sql, params) {
  return admin.query(sql, params);
}

async function tenant() {
  const id = randomUUID();
  const plan = randomUUID();
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'CO')`, [
    plan,
    `CO-${plan.slice(0, 8)}`,
  ]);
  await q(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [id, `co-${id.slice(0, 8)}`, plan],
  );
  return id;
}

/**
 * Company siap checkout: storefront + channel, gudang default, UOM, rekening transfer,
 * pengesahan kebijakan, metode PICKUP + FLAT_RATE (15000).
 */
async function company({ approve = true, transfer = true } = {}) {
  const tenantId = await tenant();
  const co = randomUUID();
  const channel = randomUUID();
  const sf = randomUUID();
  const uom = randomUUID();
  await q(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, 'PT Co', 'Co', 'ACTIVE', $3)`,
    [co, tenantId, ACTOR],
  );
  await q(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'WEBSITE', 'Web', $4)`,
    [channel, tenantId, co, ACTOR],
  );
  await q(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by)
     VALUES ($1, $2, $3, $4, 'Toko', $5)`,
    [sf, tenantId, co, channel, ACTOR],
  );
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
  if (transfer) {
    await q(
      `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, bank_name,
          account_number, account_holder, show_for_transfer, created_by)
       VALUES ($1, $2, $3, 'BANK-1', 'BANK', 'Bank', 'Bank Contoh', '1234567890', 'PT Co', true, $4)`,
      [randomUUID(), tenantId, co, ACTOR],
    );
  }
  if (approve) await approval(tenantId, co, 'INTERNAL');
  const pickup = randomUUID();
  const flat = randomUUID();
  await q(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name, method_type,
        pickup_note, created_by)
     VALUES ($1, $2, $3, $4, 'AMBIL', 'Ambil', 'PICKUP', 'Jl. Contoh 1', $5)`,
    [pickup, tenantId, co, sf, ACTOR],
  );
  await q(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name, method_type,
        flat_fee, created_by)
     VALUES ($1, $2, $3, $4, 'KURIR', 'Kurir', 'FLAT_RATE', 15000, $5)`,
    [flat, tenantId, co, sf, ACTOR],
  );
  const site = {
    tenantId,
    companyId: co,
    storefrontId: sf,
    channelId: channel,
    isPrimaryHost: true,
  };
  return { tenantId, co, channel, sf, uom, warehouse, pickup, flat, site };
}

async function approval(tenantId, co, kind) {
  await q(
    `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id,
        approval_kind, approved_by, signer_title, build_ref, checklist_ref, created_by)
     SELECT $1, $2, $3, v.id, $4, $5, 'Direktur', 'test', 'C.1 sintetis', $5
       FROM posting_policy_versions v
      WHERE v.effective_from <= now() ORDER BY v.version_no DESC LIMIT 1`,
    [randomUUID(), tenantId, co, kind, ACTOR],
  );
}

async function sku(fx, { price = '25000', track = true, stock = 100, cost = null } = {}) {
  const product = randomUUID();
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
     VALUES ($1, $2, $3, 'Kopi Gayo', $4, 'ACTIVE', $5)`,
    [product, fx.tenantId, fx.co, `kopi-${product.slice(0, 8)}`, ACTOR],
  );
  const id = randomUUID();
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
        base_price, track_inventory, created_by)
     VALUES ($1, $2, $3, $4, $5, '250 g', $6, $7, $8, $9)`,
    [id, fx.tenantId, fx.co, product, `S-${id.slice(0, 8)}`, fx.uom, price, track, ACTOR],
  );
  if (track) {
    await q(
      `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id,
          quantity_on_hand)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), fx.tenantId, fx.co, fx.warehouse, id, stock],
    );
    if (cost !== null) {
      await q(
        `INSERT INTO inventory_cost_balances (id, tenant_id, company_id, warehouse_id, sku_id,
            inventory_value, average_cost)
         VALUES ($1, $2, $3, $4, $5, 0, $6)`,
        [randomUUID(), fx.tenantId, fx.co, fx.warehouse, id, cost],
      );
    }
  }
  return id;
}

const PERMS = [
  'payment.read@COMPANY',
  'payment.proof.review@COMPANY',
  'payment.recordReceipt@COMPANY',
  'payment.rejectProof@COMPANY',
];

function staff(fx, permissions = PERMS) {
  return {
    pool,
    ctx: {
      correlationId: randomUUID(),
      audience: 'STAFF',
      userId: fx.userId,
      tenantId: fx.tenantId,
      companyId: fx.co,
      storefrontId: null,
      customerAccountId: null,
      permissions: new Set(permissions),
      platformRoles: new Set(),
      mfaSatisfied: true,
    },
  };
}

/** Company siap checkout + akuntansi (COA, BANK-1) + user staf nyata. */
async function payCompany() {
  const fx = await company({ transfer: false });
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await ensureCompanyAccounting(c, { tenantId: fx.tenantId, companyId: fx.co, createdBy: ACTOR });
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  const { rows } = await q(
    `UPDATE cash_bank_accounts SET show_for_transfer = true, account_holder = 'PT Co',
        bank_name = 'Bank Contoh', account_number = '1234567890'
      WHERE company_id = $1 AND kind = 'BANK' RETURNING id`,
    [fx.co],
  );
  fx.bank = rows[0].id;
  fx.userId = randomUUID();
  await q(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Fin', 'ACTIVE')`,
    [fx.userId, `fin-${fx.userId.slice(0, 8)}@contoh.test`],
  );
  return fx;
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 3 });
  pool = new Pool({ connectionString: APP_URL, max: 6 });
  const c = await admin.connect();
  try {
    await seedRegistry(c);
  } finally {
    c.release();
  }
  configurePolicyGate(STRICT_POLICY_GATE);
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

const MANUAL = ['order.createManual@COMPANY'];

/** Channel MANUAL + storefront internal + metode ambil di toko (seperti migration 0020). */
async function manualStorefront(fx) {
  const channel = randomUUID();
  const sf = randomUUID();
  const method = randomUUID();
  await q(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'MANUAL', 'Order manual', $4)`,
    [channel, fx.tenantId, fx.co, ACTOR],
  );
  await q(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, kind, created_by)
     VALUES ($1, $2, $3, $4, 'Order manual', 'MANUAL_ORDER', $5)`,
    [sf, fx.tenantId, fx.co, channel, ACTOR],
  );
  await q(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name, method_type,
        pickup_note, created_by)
     VALUES ($1, $2, $3, $4, 'AMBIL', 'Ambil', 'PICKUP', 'Gudang', $5)`,
    [method, fx.tenantId, fx.co, sf, ACTOR],
  );
  Object.assign(fx, { manualChannel: channel, manualSf: sf, manualMethod: method });
  return fx;
}

async function manualCompany() {
  return manualStorefront(await payCompany());
}

const CUSTOMER = () => ({
  email: `ani-${randomUUID().slice(0, 6)}@contoh.test`,
  fullName: 'Ani Lestari',
  phone: '081234567891',
});

function draftInput(fx, lines, over = {}) {
  return {
    customer: CUSTOMER(),
    shippingMethodId: fx.manualMethod,
    lines,
    idempotencyKey: randomUUID(),
    ...over,
  };
}

async function rejectsCode(fn, code, label) {
  await assert.rejects(fn, (e) => {
    assert.equal(e.code, code, `${label}: ${e.code} ${e.message}`);
    return true;
  });
}

/** Gudang PHYSICAL tambahan (dengan lokasi default) + stok satu SKU. */
async function warehouse(fx, { sellable = true, status = 'ACTIVE' } = {}) {
  const id = randomUUID();
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type, is_sellable,
          status, created_by)
       VALUES ($1, $2, $3, $4, $4, 'PHYSICAL', $5, $6, $7)`,
      [id, fx.tenantId, fx.co, `W-${id.slice(0, 6)}`, sellable, status, ACTOR],
    );
    await c.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
          is_default, is_system, created_by)
       VALUES ($1, $2, $3, $4, 'MAIN', 'MAIN', true, false, $5)`,
      [randomUUID(), fx.tenantId, fx.co, id, ACTOR],
    );
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  return id;
}

async function stock(fx, warehouseId, skuId, qty) {
  await q(
    `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id,
        quantity_on_hand)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, company_id, warehouse_id, sku_id)
       DO UPDATE SET quantity_on_hand = EXCLUDED.quantity_on_hand`,
    [randomUUID(), fx.tenantId, fx.co, warehouseId, skuId, qty],
  );
}

/** Transaksi berkonteks company (app_rw), selalu ROLLBACK. */
async function inCompany(fx, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [fx.tenantId]);
    await c.query(`SELECT set_config('app.company_id', $1, true)`, [fx.co]);
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
  }
}

const scopeOf = (fx) => ({
  tenantId: fx.tenantId,
  companyId: fx.co,
  userId: null,
  correlationId: randomUUID(),
});

const PRIORITY = ['config.read@COMPANY', 'config.manage@COMPANY'];

describe('S7a alokasi gudang berprioritas (AT-FUL-01)', () => {
  it('gudang efektif: filter syarat, urutan, fallback default', async () => {
    const fx = await company();
    const w2 = await warehouse(fx);
    const off = await warehouse(fx, { sellable: false });
    const inactive = await warehouse(fx, { status: 'INACTIVE' });
    await inCompany(fx, async (tx) => {
      assert.deepEqual(await resolveSellableWarehouses(tx, [off, w2, inactive, fx.warehouse]), [
        w2,
        fx.warehouse,
      ]);
      assert.deepEqual(await resolveSellableWarehouses(tx, []), [fx.warehouse]);
      assert.deepEqual(await resolveSellableWarehouses(tx, [off, inactive]), [fx.warehouse]);
    });
    // Gudang company lain di daftar tersimpan dilewati (RLS + predikat company).
    const other = await company();
    await inCompany(fx, async (tx) => {
      assert.deepEqual(await resolveSellableWarehouses(tx, [other.warehouse, w2]), [w2]);
    });
  });

  it('ketersediaan storefront = gudang dalam daftar efektif', async () => {
    const fx = await company();
    const w2 = await warehouse(fx);
    const s = await sku(fx, { stock: 0 });
    await stock(fx, w2, s, 4);
    const offer = async () =>
      (
        await getLiveOffers({ pool, site: fx.site, correlationId: randomUUID() }, { skuIds: [s] })
      )[0]?.status;
    assert.equal(await offer(), 'OUT_OF_STOCK', 'default: hanya gudang default');
    await q(
      `INSERT INTO config_parameters (id, tenant_id, company_id, storefront_id, parameter_key,
          value, version, created_by)
       VALUES ($1, $2, $3, $4, 'fulfillment.warehouse_priority', $5::jsonb, 1, $6)`,
      [randomUUID(), fx.tenantId, fx.co, fx.sf, JSON.stringify([fx.warehouse, w2]), ACTOR],
    );
    assert.equal(await offer(), 'IN_STOCK', 'stok di gudang kedua daftar');
    await q(
      `UPDATE inventory_balances SET quantity_on_hand = 0 WHERE warehouse_id = $1 AND sku_id = $2`,
      [w2, s],
    );
    assert.equal(await offer(), 'OUT_OF_STOCK', 'stok gudang kedua habis');
  });

  it('satu gudang cukup → satu reservasi; dipecah; kurang → INSUFFICIENT_STOCK atomik', async () => {
    const fx = await company();
    const w2 = await warehouse(fx);
    const s = await sku(fx, { stock: 2 });
    const t = await sku(fx, { stock: 0 });
    await stock(fx, w2, s, 5);
    await stock(fx, w2, t, 1);
    await inCompany(fx, async (tx) => {
      const [l1, l2] = [randomUUID(), randomUUID()];
      const r = await allocateReservations(tx, scopeOf(fx), {
        sourceType: 'ORDER_LINE',
        warehouseIds: [fx.warehouse, w2],
        lines: [
          { sourceId: l1, skuId: s, qty: '2' },
          { sourceId: l2, skuId: s, qty: '4' },
        ],
      });
      // l1 utuh di gudang pertama; l2 tidak muat di gudang pertama (sisa 0) → utuh di w2.
      assert.deepEqual(
        r.refs.map((x) => [x.sourceId, x.warehouseId, Number(x.qty)]),
        [
          [l1, fx.warehouse, 2],
          [l2, w2, 4],
        ],
      );
      assert.equal(r.firstWarehouse.get(l2), w2);
    });
    await inCompany(fx, async (tx) => {
      const l = randomUUID();
      const r = await allocateReservations(tx, scopeOf(fx), {
        sourceType: 'ORDER_LINE',
        warehouseIds: [fx.warehouse, w2],
        lines: [{ sourceId: l, skuId: s, qty: '6' }],
      });
      assert.deepEqual(
        r.refs.map((x) => [x.warehouseId, Number(x.qty)]),
        [
          [fx.warehouse, 2],
          [w2, 4],
        ],
        'dipecah mengikuti prioritas',
      );
      assert.equal(r.firstWarehouse.get(l), fx.warehouse);
    });
    await inCompany(fx, async (tx) => {
      await tx.query('SAVEPOINT a');
      await assert.rejects(
        allocateReservations(tx, scopeOf(fx), {
          sourceType: 'ORDER_LINE',
          warehouseIds: [fx.warehouse, w2],
          lines: [
            { sourceId: randomUUID(), skuId: s, qty: '1' },
            { sourceId: randomUUID(), skuId: t, qty: '2' },
          ],
        }),
        (e) => e.code === 'INSUFFICIENT_STOCK' && e.details.skuId === t,
      );
      await tx.query('ROLLBACK TO SAVEPOINT a');
      const { rows } = await tx.query(
        `SELECT count(*)::int AS n FROM inventory_reservations WHERE company_id = $1`,
        [fx.co],
      );
      assert.equal(rows[0].n, 0, 'tanpa reservasi tertinggal');
    });
  });

  it('warehousePriority.get/set: permission, validasi, versi, audit, event, kosong = default', async () => {
    const fx = await payCompany();
    const w2 = await warehouse(fx);
    const off = await warehouse(fx, { sellable: false });
    const call = staff(fx, PRIORITY);
    await rejectsCode(
      () => getWarehousePriority(staff(fx, []), { storefrontId: fx.sf }),
      'FORBIDDEN',
      'tanpa config.read',
    );
    assert.deepEqual(await getWarehousePriority(call, { storefrontId: fx.sf }), {
      storefrontId: fx.sf,
      warehouseIds: [],
      version: 0,
    });
    await rejectsCode(
      () =>
        setWarehousePriority(call, {
          storefrontId: fx.sf,
          warehouseIds: [w2, off],
          expectedVersion: 0,
          idempotencyKey: randomUUID(),
        }),
      'VALIDATION_FAILED',
      'gudang tidak dapat dijual',
    );
    await rejectsCode(
      () =>
        setWarehousePriority(call, {
          storefrontId: fx.sf,
          warehouseIds: [w2, w2],
          expectedVersion: 0,
          idempotencyKey: randomUUID(),
        }),
      'VALIDATION_FAILED',
      'ganda',
    );
    await rejectsCode(
      () =>
        setWarehousePriority(call, {
          storefrontId: randomUUID(),
          warehouseIds: [w2],
          expectedVersion: 0,
          idempotencyKey: randomUUID(),
        }),
      'NOT_FOUND',
      'storefront lain',
    );
    const saved = await setWarehousePriority(call, {
      storefrontId: fx.sf,
      warehouseIds: [w2, fx.warehouse],
      expectedVersion: 0,
      idempotencyKey: randomUUID(),
    });
    assert.deepEqual(saved.warehouseIds, [w2, fx.warehouse]);
    assert.equal(saved.version, 1);
    await rejectsCode(
      () =>
        setWarehousePriority(call, {
          storefrontId: fx.sf,
          warehouseIds: [fx.warehouse],
          expectedVersion: 0,
          idempotencyKey: randomUUID(),
        }),
      'CONFLICT',
      'versi lama',
    );
    const audit = await q(
      `SELECT action FROM audit_logs WHERE resource_id = $1 AND action = 'config.parameter.updated'`,
      [fx.sf],
    );
    assert.equal(audit.rowCount, 1);
    const ev = await q(
      `SELECT 1 FROM outbox_events WHERE event_type = 'config.parameter_changed' AND aggregate_id = $1`,
      [fx.sf],
    );
    assert.equal(ev.rowCount, 1);
    const cleared = await setWarehousePriority(call, {
      storefrontId: fx.sf,
      warehouseIds: [],
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    });
    // Kosong disimpan sebagai [] dan versi tetap naik: versi lama tidak pernah dipakai ulang.
    assert.deepEqual(cleared, { storefrontId: fx.sf, warehouseIds: [], version: 2 });
    await rejectsCode(
      () =>
        setWarehousePriority(call, {
          storefrontId: fx.sf,
          warehouseIds: [w2],
          expectedVersion: 1,
          idempotencyKey: randomUUID(),
        }),
      'CONFLICT',
      'versi sebelum dikosongkan',
    );
    // Tanpa perubahan → tanpa versi baru, audit, atau event.
    const same = await setWarehousePriority(call, {
      storefrontId: fx.sf,
      warehouseIds: [],
      expectedVersion: 2,
      idempotencyKey: randomUUID(),
    });
    assert.equal(same.version, 2);
    const audits = await q(
      `SELECT 1 FROM audit_logs WHERE resource_id = $1 AND action = 'config.parameter.updated'`,
      [fx.sf],
    );
    assert.equal(audits.rowCount, 2);
    await inCompany(fx, async (tx) => {
      assert.deepEqual(await resolveSellableWarehouses(tx, []), [fx.warehouse], 'kosong = default');
    });
  });

  it('order manual ditempatkan sesuai prioritas storefront internal', async () => {
    const fx = await manualCompany();
    const w2 = await warehouse(fx);
    const s = await sku(fx, { price: '10000', stock: 1 });
    await stock(fx, w2, s, 5);
    await setWarehousePriority(staff(fx, PRIORITY), {
      storefrontId: fx.manualSf,
      warehouseIds: [w2],
      expectedVersion: 0,
      idempotencyKey: randomUUID(),
    });
    const d = await createManualOrder(staff(fx, MANUAL), draftInput(fx, [{ skuId: s, qty: 3 }]));
    const draftLine = await q(`SELECT warehouse_id FROM order_lines WHERE order_id = $1`, [
      d.orderId,
    ]);
    assert.equal(draftLine.rows[0].warehouse_id, w2, 'gudang draft = prioritas pertama');
    await placeManualOrder(staff(fx, MANUAL), {
      orderId: d.orderId,
      expectedTotal: '30000',
      idempotencyKey: randomUUID(),
    });
    const res = await q(
      `SELECT r.warehouse_id, r.quantity::text AS qty, l.warehouse_id AS line_wh
         FROM inventory_reservations r JOIN order_lines l ON l.id = r.source_id
        WHERE l.order_id = $1`,
      [d.orderId],
    );
    assert.deepEqual(
      res.rows.map((r) => [r.warehouse_id, Number(r.qty), r.line_wh]),
      [[w2, 3, w2]],
    );
  });
});
