/**
 * R1a S7a — fulfillment: pembuatan otomatis saat order dikonfirmasi, alokasi, pecah, transisi
 * kerja, daftar dan detail (kontrak docs/contracts/r1a/11-kontrak-fulfillment.md §2.1–§2.3,
 * §4; DEC-R1A-40..42).
 *
 *   AT-FUL-02  Konfirmasi (receipt lunas, late payment) membuat satu fulfillment PENDING per
 *              gudang reservasi; SKU tanpa stok ke fulfillment pertama; order tanpa stok →
 *              gudang pertama; idempotent; Invariant Q.
 *   AT-FUL-03  allocate PENDING → ALLOCATED, order CONFIRMED → IN_FULFILLMENT; transisi kerja
 *              (PICKING, PACKED, EXCEPTION, kembali); status salah; versi basi; replay.
 *   AT-FUL-04  split dari PENDING/ALLOCATED/EXCEPTION: fulfillment PENDING baru, reservasi
 *              sama, qty berpindah, Invariant Q dan R; validasi; status lain ditolak.
 *   AT-FUL-09  Permission dan scope gudang (di luar → NOT_FOUND); list/get (bagian handover,
 *              invoice/COGS di PR handover).
 *
 * Data sintetis. Prasyarat: migration 0001…0021, role app_rw.
 */
/* global process, Buffer */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  allocateFulfillment,
  createOrderFulfillmentsInTx,
  getFulfillment,
  listFulfillments,
  markException,
  markPacked,
  resolveException,
  splitFulfillmentFlow,
  startPicking,
  STRICT_POLICY_GATE,
  configurePolicyGate,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  placeGuestOrder,
  recordReceipt,
  runPaymentExpiryJob,
  cancelOrder,
  seedRegistry,
  setCartLine,
  uploadGuestProof,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

const ACTOR = randomUUID();
const SECRETS = { identityKey: randomBytes(32), orderTokenKey: randomBytes(32) };
let admin;
let pool;
let ipSeq = 0;

async function q(sql, params) {
  return admin.query(sql, params);
}

async function rejectsCode(promise, code, message) {
  let caught;
  await assert.rejects(promise, (err) => {
    caught = err;
    assert.equal(
      err.code,
      code,
      `${message}: ${code} diharapkan, dapat ${err.code} (${err.message})`,
    );
    return true;
  });
  return caught;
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

const sfCall = (site) => ({ pool, site, correlationId: randomUUID() });

function coCall(site, { ip, captcha } = {}) {
  ipSeq += 1;
  return {
    ...sfCall(site),
    secrets: SECRETS,
    clientIp: ip ?? `10.9.${String(Math.floor(ipSeq / 250))}.${String((ipSeq % 250) + 1)}`,
    ...(captcha === undefined ? {} : { captcha }),
  };
}

async function cartWith(fx, lines) {
  let token;
  for (const [skuId, qty] of lines) {
    ({ cartToken: token } = await setCartLine(sfCall(fx.site), {
      ...(token === undefined ? {} : { cartToken: token }),
      skuId,
      qty,
    }));
  }
  return token;
}

/** Input checkout lengkap dengan `expected` dihitung dari harga yang diberikan. */
function checkoutInput(cartToken, lines, over = {}) {
  const shippingAmount = over.shippingAmount ?? '0';
  const total =
    over.total ??
    String(lines.reduce((a, l) => a + Number(l.unitPrice) * l.qty, 0) + Number(shippingAmount));
  return {
    cartToken,
    idempotencyKey: randomUUID(),
    customer: {
      email: `budi-${randomUUID().slice(0, 6)}@contoh.test`,
      fullName: 'Budi Santoso',
      phone: '081234567890',
    },
    shippingMethodId: over.shippingMethodId,
    deviceId: randomUUID(),
    expected: {
      lines: lines.map((l) => ({ skuId: l.skuId, unitPrice: l.unitPrice })),
      shippingAmount,
      total,
    },
    ...over.extra,
  };
}

const ADDRESS = {
  recipientName: 'Budi Santoso',
  phone: '081234567890',
  line1: 'Jl. Melati 5',
  district: 'Coblong',
  city: 'Bandung',
  province: 'Jawa Barat',
  postalCode: '40132',
};

const store = new MemoryObjectStore();
const PERMS = [
  'payment.read@COMPANY',
  'payment.proof.review@COMPANY',
  'payment.recordReceipt@COMPANY',
  'payment.rejectProof@COMPANY',
];

function staff(fx, permissions = PERMS) {
  return {
    pool,
    store,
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

async function order(fx, { flat = false, price = '25000', qty = 1, track = true } = {}) {
  const s = await sku(fx, { price, track });
  const token = await cartWith(fx, [[s, qty]]);
  const res = await placeGuestOrder(
    coCall(fx.site),
    checkoutInput(token, [{ skuId: s, unitPrice: price, qty }], {
      shippingMethodId: flat ? fx.flat : fx.pickup,
      ...(flat ? { shippingAmount: '15000', extra: { address: ADDRESS } } : {}),
    }),
  );
  const p = (await q(`SELECT id FROM payments WHERE order_id = $1`, [res.orderId])).rows[0].id;
  return { ...res, paymentId: p, skuId: s };
}

const jpeg = (seed = randomBytes(64)) =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), seed]);

async function upload(fx, token, bytes, { key = randomUUID(), onBody } = {}) {
  return uploadGuestProof(
    { pool, site: fx.site, correlationId: randomUUID(), store },
    {
      orderToken: token,
      idempotencyKey: key,
      readBody: async () => {
        onBody?.();
        return bytes;
      },
    },
  );
}

function receiptInput(o, proofId, fx, over = {}) {
  return {
    paymentId: o.paymentId,
    proofId,
    amount: over.amount ?? '25000',
    cashBankAccountId: fx.bank,
    transferDate: new Date().toISOString().slice(0, 10),
    senderName: 'Budi Santoso',
    checklist: { amount: true, date: true, account: true, sender: true },
    idempotencyKey: randomUUID(),
    ...over.extra,
  };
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

/** Gudang PHYSICAL tambahan dengan lokasi default (satu transaksi: constraint deferred). */
async function extraWarehouse(fx) {
  const id = randomUUID();
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type, is_sellable,
          status, created_by)
       VALUES ($1, $2, $3, $4, $4, 'PHYSICAL', true, 'ACTIVE', $5)`,
      [id, fx.tenantId, fx.co, `W-${id.slice(0, 6)}`, ACTOR],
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

async function setStock(fx, warehouseId, skuId, qty) {
  await q(
    `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id,
        quantity_on_hand)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, company_id, warehouse_id, sku_id)
       DO UPDATE SET quantity_on_hand = EXCLUDED.quantity_on_hand`,
    [randomUUID(), fx.tenantId, fx.co, warehouseId, skuId, qty],
  );
}

async function setPriority(fx, warehouseIds) {
  await q(
    `INSERT INTO config_parameters (id, tenant_id, company_id, storefront_id, parameter_key,
        value, version, created_by)
     VALUES ($1, $2, $3, $4, 'fulfillment.warehouse_priority', $5::jsonb, 1, $6)`,
    [randomUUID(), fx.tenantId, fx.co, fx.sf, JSON.stringify(warehouseIds), ACTOR],
  );
}

/** Role dengan grant `key@SCOPE`, di-assign WAREHOUSE (gudang tertentu). */
async function assignWarehouse(fx, userId, grants, warehouseId) {
  const roleId = randomUUID();
  await q(`INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`, [
    roleId,
    fx.tenantId,
    `FW_${roleId.slice(0, 8)}`,
    ACTOR,
  ]);
  for (const g of grants) {
    const [key, scope] = g.split('@');
    await q(
      `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), fx.tenantId, roleId, key, scope, ACTOR],
    );
  }
  await q(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type,
        warehouse_id, created_by)
     VALUES ($1, $2, $3, $4, $5, 'WAREHOUSE', $6, $7)`,
    [randomUUID(), fx.tenantId, fx.co, userId, roleId, warehouseId, ACTOR],
  );
}

const FUL = [
  'fulfillment.read@COMPANY',
  'fulfillment.allocate@COMPANY',
  'fulfillment.pack@COMPANY',
];

/** Order (beberapa line) dibuat lalu dibayar lunas → CONFIRMED. */
async function paidOrder(fx, lines) {
  let token;
  for (const [skuId, qty] of lines.map((l) => [l.skuId, l.qty])) {
    ({ cartToken: token } = await setCartLine(sfCall(fx.site), {
      ...(token === undefined ? {} : { cartToken: token }),
      skuId,
      qty,
    }));
  }
  const res = await placeGuestOrder(
    coCall(fx.site),
    checkoutInput(
      token,
      lines.map((l) => ({ skuId: l.skuId, unitPrice: l.price, qty: l.qty })),
      { shippingMethodId: fx.pickup },
    ),
  );
  const paymentId = (await q(`SELECT id FROM payments WHERE order_id = $1`, [res.orderId])).rows[0]
    .id;
  const o = { ...res, paymentId };
  const up = await upload(fx, res.orderToken, jpeg());
  const total = lines.reduce((a, l) => a + Number(l.price) * l.qty, 0);
  const r = await recordReceipt(
    staff(fx),
    receiptInput(o, up.proofId, fx, { amount: String(total) }),
  );
  assert.equal(r.orderStatus, 'CONFIRMED');
  return o;
}

async function fulfillmentsOf(orderId) {
  return (
    await q(
      `SELECT f.id, f.warehouse_id, f.status, f.fulfillment_number, f.split_from_id,
              coalesce(json_agg(json_build_object('sku', l.sku_id, 'qty', l.qty::float8,
                'reservation', l.reservation_id) ORDER BY l.sku_id)
                FILTER (WHERE l.id IS NOT NULL), '[]') AS lines
         FROM fulfillments f LEFT JOIN fulfillment_lines l ON l.fulfillment_id = f.id
        WHERE f.order_id = $1 GROUP BY f.id ORDER BY f.created_at, f.id`,
      [orderId],
    )
  ).rows;
}

/** Invariant R: per reservasi, Σ qty efektif baris non-terminal = sisa reservasi. */
async function assertInvariantR(orderId) {
  const { rows } = await q(
    `SELECT r.id, r.quantity_remaining::float8 AS remaining,
            coalesce(sum(l.qty - l.qty_cancelled) FILTER (
              WHERE f.status NOT IN ('HANDED_OVER', 'CANCELLED')), 0)::float8 AS lines
       FROM fulfillment_lines l
       JOIN fulfillments f ON f.id = l.fulfillment_id
       JOIN inventory_reservations r ON r.id = l.reservation_id
      WHERE l.order_id = $1 GROUP BY r.id, r.quantity_remaining`,
    [orderId],
  );
  assert.ok(rows.length > 0);
  for (const r of rows) assert.equal(r.lines, r.remaining, `Invariant R reservasi ${r.id}`);
}

/** Transaksi app_rw berkonteks company, selalu ROLLBACK. */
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

async function rejectsSql(sql, params, constraint) {
  await assert.rejects(q(sql, params), (err) => {
    assert.equal(err.constraint, constraint, `${sql}: ${err.message}`);
    return true;
  });
}

const auditCount = async (resourceId, action) =>
  (
    await q(`SELECT count(*)::int AS n FROM audit_logs WHERE resource_id = $1 AND action = $2`, [
      resourceId,
      action,
    ])
  ).rows[0].n;

const mut = (f, over = {}) => ({
  fulfillmentId: f.id,
  expectedUpdatedAt: f.updatedAt,
  idempotencyKey: randomUUID(),
  ...over,
});

describe('S7a fulfillment', () => {
  it('AT-FUL-02 [K]: konfirmasi membuat fulfillment per gudang reservasi; idempotent', async () => {
    const fx = await payCompany();
    const w2 = await extraWarehouse(fx);
    const a = await sku(fx, { price: '10000', stock: 1 });
    await setStock(fx, w2, a, 2);
    const b = await sku(fx, { price: '5000', stock: 9 });
    const svc = await sku(fx, { price: '2000', track: false });
    await setPriority(fx, [fx.warehouse, w2]);
    // a: 3 > stok default (1) → 1 di default + 2 di w2; b: default; svc: tanpa stok.
    const o = await paidOrder(fx, [
      { skuId: a, qty: 3, price: '10000' },
      { skuId: b, qty: 2, price: '5000' },
      { skuId: svc, qty: 1, price: '2000' },
    ]);
    const fs = await fulfillmentsOf(o.orderId);
    assert.equal(fs.length, 2);
    const [first, second] = fs;
    assert.equal(first.warehouse_id, fx.warehouse, 'urut prioritas');
    assert.equal(second.warehouse_id, w2);
    assert.ok(fs.every((f) => f.status === 'PENDING' && f.split_from_id === null));
    assert.match(first.fulfillment_number, /^FUL-\d{4}-\d{6}$/);
    assert.notEqual(first.fulfillment_number, second.fulfillment_number);
    const qtyOf = (f, s) => f.lines.find((l) => l.sku === s)?.qty;
    assert.equal(qtyOf(first, a), 1);
    assert.equal(qtyOf(first, b), 2);
    assert.equal(qtyOf(first, svc), 1, 'SKU tanpa stok ke fulfillment pertama');
    assert.equal(first.lines.find((l) => l.sku === svc).reservation, null);
    assert.equal(qtyOf(second, a), 2);
    assert.equal(second.lines.length, 1);
    const ev = await q(
      `SELECT count(*)::int AS n FROM fulfillment_events e JOIN fulfillments f ON f.id = e.fulfillment_id
        WHERE f.order_id = $1 AND e.to_status = 'PENDING'`,
      [o.orderId],
    );
    assert.equal(ev.rows[0].n, 2);
    const hist = await q(`SELECT to_status FROM order_status_history WHERE order_id = $1`, [
      o.orderId,
    ]);
    assert.ok(hist.rows.some((r) => r.to_status === 'CONFIRMED'));

    // Order seluruhnya tanpa stok → satu fulfillment di gudang pertama daftar efektif.
    const fy = await payCompany();
    const s = await sku(fy, { price: '7000', track: false });
    const o2 = await paidOrder(fy, [{ skuId: s, qty: 2, price: '7000' }]);
    const fs2 = await fulfillmentsOf(o2.orderId);
    assert.equal(fs2.length, 1);
    assert.equal(fs2[0].warehouse_id, fy.warehouse);
    assert.equal(fs2[0].lines[0].qty, 2);

    // Idempotent: dipanggil lagi untuk order yang sudah punya fulfillment → tanpa yang baru.
    await inCompany(fx, async (tx) => {
      assert.deepEqual(
        await createOrderFulfillmentsInTx(tx, { orderId: o.orderId, actor: { type: 'SYSTEM' } }),
        [],
      );
      const n = await tx.query(`SELECT count(*)::int AS n FROM fulfillments WHERE order_id = $1`, [
        o.orderId,
      ]);
      assert.equal(n.rows[0].n, 2);
    });
  });

  it('AT-FUL-02: order tanpa stok saat gudang sellable habis — receipt tetap, late payment refund', async () => {
    // Receipt normal: gudang fisik aktif (bukan sellable) dipakai, uang tetap dapat dicatat.
    const fx = await payCompany();
    const placed = await order(fx, { price: '7000', track: false });
    await q(`UPDATE warehouses SET is_default = false, is_sellable = false WHERE company_id = $1`, [
      fx.co,
    ]);
    const up = await upload(fx, placed.orderToken, jpeg());
    const r = await recordReceipt(
      staff(fx),
      receiptInput(placed, up.proofId, fx, { amount: '7000' }),
    );
    assert.equal(r.orderStatus, 'CONFIRMED');
    const fs = await fulfillmentsOf(placed.orderId);
    assert.equal(fs.length, 1);
    assert.equal(fs[0].warehouse_id, fx.warehouse);

    // Late payment: tanpa gudang sellable → tidak dipulihkan, refund.
    const fy = await payCompany();
    const late = await order(fy, { price: '7000', track: false });
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`);
      await c.query(`UPDATE payments SET deadline_at = now() - interval '1 minute' WHERE id = $1`, [
        late.paymentId,
      ]);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await runPaymentExpiryJob(pool);
    const upL = await upload(fy, late.orderToken, jpeg());
    await q(`UPDATE warehouses SET is_default = false, is_sellable = false WHERE company_id = $1`, [
      fy.co,
    ]);
    const rl = await recordReceipt(
      staff(fy),
      receiptInput(late, upL.proofId, fy, { amount: '7000' }),
    );
    assert.equal(rl.orderStatus, 'EXPIRED');
    const ref = await q(`SELECT reason FROM refunds WHERE payment_id = $1`, [late.paymentId]);
    assert.deepEqual(
      ref.rows.map((x) => x.reason),
      ['LATE_PAYMENT_UNRESERVABLE'],
    );
    assert.equal((await fulfillmentsOf(late.orderId)).length, 0);
  });

  it('AT-FUL-02: late payment yang dipulihkan juga membuat fulfillment', async () => {
    const fx = await payCompany();
    const o = await order(fx, { qty: 2 });
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`);
      await c.query(`UPDATE payments SET deadline_at = now() - interval '1 minute' WHERE id = $1`, [
        o.paymentId,
      ]);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await runPaymentExpiryJob(pool);
    const up = await upload(fx, o.orderToken, jpeg());
    const r = await recordReceipt(staff(fx), receiptInput(o, up.proofId, fx, { amount: '50000' }));
    assert.equal(r.orderStatus, 'CONFIRMED');
    const fs = await fulfillmentsOf(o.orderId);
    assert.equal(fs.length, 1);
    assert.equal(fs[0].lines[0].qty, 2);
    assert.notEqual(fs[0].lines[0].reservation, null);
  });

  it('AT-FUL-03: allocate, transisi kerja, exception, versi basi, replay', async () => {
    const fx = await payCompany();
    const a = await sku(fx, { price: '10000', stock: 10 });
    const o = await paidOrder(fx, [{ skuId: a, qty: 2, price: '10000' }]);
    const call = staff(fx, FUL);
    const [row] = await fulfillmentsOf(o.orderId);
    let f = await getFulfillment(call, { fulfillmentId: row.id });
    assert.equal(f.status, 'PENDING');
    assert.equal(f.orderNumber, o.orderNumber);
    assert.equal(f.lines[0].qtyEffective, '2.000000');
    assert.equal(f.lines[0].tracked, true);

    const st = await rejectsCode(
      startPicking(call, mut(f)),
      'INVALID_STATE_TRANSITION',
      'belum alokasi',
    );
    assert.equal(st.details.reason, 'FULFILLMENT_STATE');

    const key = randomUUID();
    const allocated = await allocateFulfillment(call, mut(f, { idempotencyKey: key }));
    assert.equal(allocated.status, 'ALLOCATED');
    assert.equal(allocated.orderStatus, 'IN_FULFILLMENT');
    const replay = await allocateFulfillment(call, mut(f, { idempotencyKey: key }));
    assert.deepEqual(replay, allocated, 'replay → hasil asal');
    const stale = await rejectsCode(startPicking(call, mut(f)), 'CONFLICT', 'versi lama');
    assert.equal(stale.details.reason, 'STALE_FULFILLMENT');

    f = await startPicking(call, mut(allocated));
    assert.equal(f.status, 'PICKING');
    await rejectsCode(
      markException(call, mut(f, { reason: 'x' })),
      'VALIDATION_FAILED',
      'alasan pendek',
    );
    f = await markException(call, mut(f, { reason: '  Barang rusak di rak  ' }));
    assert.equal(f.status, 'EXCEPTION');
    assert.equal(f.exceptionReason, 'Barang rusak di rak');
    f = await resolveException(call, mut(f, { to: 'PACKED' }));
    assert.equal(f.status, 'PACKED');
    assert.equal(f.exceptionReason, null);
    await rejectsCode(markPacked(call, mut(f)), 'INVALID_STATE_TRANSITION', 'sudah PACKED');
    assert.deepEqual(
      f.history.filter((h) => h.eventType === 'STATUS').map((h) => h.toStatus),
      ['PENDING', 'ALLOCATED', 'PICKING', 'EXCEPTION', 'PACKED'],
    );
    const os = await q(`SELECT status, updated_at FROM orders WHERE id = $1`, [o.orderId]);
    assert.equal(os.rows[0].status, 'IN_FULFILLMENT');
    assert.equal(await auditCount(f.id, 'fulfillment.allocated'), 1);
    assert.equal(await auditCount(f.id, 'fulfillment.exception'), 1);
    // Setiap perubahan fulfillment menaikkan versi order (11 §6).
    const before = os.rows[0].updated_at.getTime();
    await rejectsCode(
      startPicking(call, mut(f, { expectedUpdatedAt: '2026-01-01T00:00:00' })),
      'VALIDATION_FAILED',
      'waktu tanpa zona',
    );
    const ex = await markException(call, mut(f, { reason: 'Kemasan sobek' }));
    const after = (await q(`SELECT updated_at FROM orders WHERE id = $1`, [o.orderId])).rows[0]
      .updated_at;
    assert.ok(after.getTime() > before, 'orders.updated_at naik');
    assert.equal(ex.status, 'EXCEPTION');
  });

  it('AT-FUL-03 [K]: penjaga DB — edge lain, terminal, order_lines', async () => {
    const fx = await payCompany();
    const a = await sku(fx, { price: '10000', stock: 10 });
    const o = await paidOrder(fx, [{ skuId: a, qty: 2, price: '10000' }]);
    const [row] = await fulfillmentsOf(o.orderId);
    await rejectsSql(
      `UPDATE fulfillments SET status = 'PICKING' WHERE id = $1`,
      [row.id],
      'fulfillments_transition',
    );
    await rejectsSql(
      `UPDATE fulfillments SET status = 'PACKED' WHERE id = $1`,
      [row.id],
      'fulfillments_transition',
    );
    await rejectsSql(
      `UPDATE order_lines SET qty = qty + 1 WHERE order_id = $1`,
      [o.orderId],
      'order_lines_immutable',
    );
    await rejectsSql(
      `DELETE FROM fulfillment_lines WHERE order_id = $1`,
      [o.orderId],
      'fulfillment_lines_guard',
    );
    await q(`UPDATE fulfillments SET status = 'CANCELLED' WHERE id = $1`, [row.id]);
    await rejectsSql(
      `UPDATE fulfillments SET status = 'ALLOCATED' WHERE id = $1`,
      [row.id],
      'fulfillments_transition',
    );
    await rejectsSql(
      `UPDATE fulfillment_lines SET qty_cancelled = 1 WHERE fulfillment_id = $1`,
      [row.id],
      'fulfillment_lines_guard',
    );
  });

  it('AT-FUL-03: alokasi fulfillment kedua tidak mengubah order lagi; batal IN_FULFILLMENT', async () => {
    const fx = await payCompany();
    const w2 = await extraWarehouse(fx);
    const a = await sku(fx, { price: '10000', stock: 1 });
    await setStock(fx, w2, a, 2);
    await setPriority(fx, [fx.warehouse, w2]);
    const o = await paidOrder(fx, [{ skuId: a, qty: 3, price: '10000' }]);
    const call = staff(fx, FUL);
    const fs = await fulfillmentsOf(o.orderId);
    for (const row of fs) {
      const f = await getFulfillment(call, { fulfillmentId: row.id });
      await allocateFulfillment(call, mut(f));
    }
    const hist = await q(
      `SELECT count(*)::int AS n FROM order_status_history WHERE order_id = $1 AND to_status = 'IN_FULFILLMENT'`,
      [o.orderId],
    );
    assert.equal(hist.rows[0].n, 1);
    const res = await cancelOrder(staff(fx, [...PERMS, 'order.cancel@COMPANY']), {
      orderId: o.orderId,
      reason: 'Batal oleh admin',
      idempotencyKey: randomUUID(),
    });
    assert.equal(res.orderStatus, 'CANCELLED');
    const after = await fulfillmentsOf(o.orderId);
    assert.ok(after.every((f) => f.status === 'CANCELLED'));
    const rsv = await q(
      `SELECT count(*)::int AS n FROM inventory_reservations r JOIN order_lines l ON l.id = r.source_id
        WHERE l.order_id = $1 AND r.status = 'ACTIVE'`,
      [o.orderId],
    );
    assert.equal(rsv.rows[0].n, 0, 'reservasi dilepas');
  });

  it('AT-FUL-03: order CONFIRMED dibatalkan → fulfillment CANCELLED, tidak dapat dialokasi', async () => {
    const fx = await payCompany();
    const a = await sku(fx, { price: '10000', stock: 10 });
    const o = await paidOrder(fx, [{ skuId: a, qty: 1, price: '10000' }]);
    const [row] = await fulfillmentsOf(o.orderId);
    const before = await getFulfillment(staff(fx, FUL), { fulfillmentId: row.id });
    await cancelOrder(staff(fx, [...PERMS, 'order.cancel@COMPANY']), {
      orderId: o.orderId,
      reason: 'Batal oleh admin',
      idempotencyKey: randomUUID(),
    });
    const after = await getFulfillment(staff(fx, FUL), { fulfillmentId: row.id });
    assert.equal(after.status, 'CANCELLED');
    const err = await rejectsCode(
      allocateFulfillment(staff(fx, FUL), mut(after)),
      'INVALID_STATE_TRANSITION',
      'order batal',
    );
    assert.equal(err.details.reason, 'ORDER_NOT_FULFILLABLE');
    assert.notEqual(before.updatedAt, after.updatedAt);
  });

  it('AT-FUL-04 [K]: split memindahkan qty ke fulfillment PENDING baru', async () => {
    const fx = await payCompany();
    const a = await sku(fx, { price: '10000', stock: 10 });
    const b = await sku(fx, { price: '5000', stock: 10 });
    const o = await paidOrder(fx, [
      { skuId: a, qty: 5, price: '10000' },
      { skuId: b, qty: 1, price: '5000' },
    ]);
    const call = staff(fx, FUL);
    const [row] = await fulfillmentsOf(o.orderId);
    let f = await getFulfillment(call, { fulfillmentId: row.id });
    const la = f.lines.find((l) => l.skuId === a);
    const lb = f.lines.find((l) => l.skuId === b);
    await rejectsCode(
      splitFulfillmentFlow(call, mut(f, { lines: [{ fulfillmentLineId: lb.id, qty: '1' }] })),
      'VALIDATION_FAILED',
      'seluruh qty baris',
    );
    await rejectsCode(
      splitFulfillmentFlow(
        call,
        mut(f, { lines: [{ fulfillmentLineId: la.id, qty: '0.0000001' }] }),
      ),
      'VALIDATION_FAILED',
      'lebih dari 6 desimal',
    );
    await rejectsCode(
      splitFulfillmentFlow(
        call,
        mut(f, { lines: [{ fulfillmentLineId: randomUUID(), qty: '1' }] }),
      ),
      'VALIDATION_FAILED',
      'baris bukan milik',
    );
    // Dari PENDING.
    const fromPending = await splitFulfillmentFlow(
      call,
      mut(f, { lines: [{ fulfillmentLineId: la.id, qty: '0.5' }] }),
    );
    assert.equal(fromPending.status, 'PENDING');
    assert.equal(fromPending.lines.find((l) => l.skuId === a).qty, '4.500000');
    assert.equal(await auditCount(f.id, 'fulfillment.split'), 1);
    await assertInvariantR(o.orderId);
    f = await allocateFulfillment(call, mut(fromPending));
    const res = await splitFulfillmentFlow(
      call,
      mut(f, { lines: [{ fulfillmentLineId: la.id, qty: '2' }] }),
    );
    assert.equal(res.status, 'ALLOCATED', 'asal tetap ALLOCATED');
    assert.equal(res.splitInto.length, 2);
    assert.equal(res.lines.find((l) => l.skuId === a).qty, '2.500000');
    await assertInvariantR(o.orderId);
    const child = await getFulfillment(call, { fulfillmentId: res.splitInto[1] });
    assert.equal(child.status, 'PENDING');
    assert.equal(child.splitFromId, f.id);
    assert.equal(child.warehouseId, f.warehouseId);
    assert.equal(child.lines.length, 1);
    assert.equal(child.lines[0].qty, '2.000000');
    const rs = await q(
      `SELECT DISTINCT reservation_id FROM fulfillment_lines WHERE order_id = $1 AND sku_id = $2`,
      [o.orderId, a],
    );
    assert.equal(rs.rowCount, 1, 'reservasi tidak dipecah');
    assert.ok(
      child.history.some((h) => h.eventType === 'SPLIT' && h.data.fromFulfillmentId === f.id),
    );
    assert.ok(
      res.history.some((h) => h.eventType === 'SPLIT' && h.data.toFulfillmentId === child.id),
    );
    // Dari EXCEPTION: asal tetap EXCEPTION.
    const picking0 = await startPicking(call, mut(res));
    const exc = await markException(call, mut(picking0, { reason: 'Stok rak kurang' }));
    const fromEx = await splitFulfillmentFlow(
      call,
      mut(exc, { lines: [{ fulfillmentLineId: la.id, qty: '1' }] }),
    );
    assert.equal(fromEx.status, 'EXCEPTION');
    await assertInvariantR(o.orderId);
    // Fulfillment PICKING tidak dapat dipecah.
    const picking = await resolveException(call, mut(fromEx, { to: 'PICKING' }));
    await rejectsCode(
      splitFulfillmentFlow(call, mut(picking, { lines: [{ fulfillmentLineId: la.id, qty: '1' }] })),
      'INVALID_STATE_TRANSITION',
      'PICKING',
    );
    // Invariant Q: Σ qty efektif = qty order line.
    const sum = await q(
      `SELECT sum(qty - qty_cancelled)::float8 AS s FROM fulfillment_lines
        WHERE order_id = $1 AND sku_id = $2`,
      [o.orderId, a],
    );
    assert.equal(sum.rows[0].s, 5);
    await assertInvariantR(o.orderId);
  });

  it('AT-FUL-09: permission, scope gudang, list', async () => {
    const fx = await payCompany();
    const w2 = await extraWarehouse(fx);
    const a = await sku(fx, { price: '10000', stock: 1 });
    await setStock(fx, w2, a, 2);
    await setPriority(fx, [fx.warehouse, w2]);
    const o = await paidOrder(fx, [{ skuId: a, qty: 3, price: '10000' }]);
    const fs = await fulfillmentsOf(o.orderId);
    const inW2 = fs.find((f) => f.warehouse_id === w2);
    const inDefault = fs.find((f) => f.warehouse_id === fx.warehouse);

    await rejectsCode(
      getFulfillment(staff(fx, ['fulfillment.pack@COMPANY']), { fulfillmentId: inW2.id }),
      'FORBIDDEN',
      'tanpa fulfillment.read',
    );
    const full = await getFulfillment(staff(fx, FUL), { fulfillmentId: inW2.id });
    await rejectsCode(
      allocateFulfillment(staff(fx, ['fulfillment.read@COMPANY']), mut(full)),
      'FORBIDDEN',
      'tanpa fulfillment.allocate',
    );

    // Operator gudang w2.
    const op = randomUUID();
    await q(
      `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Op', 'ACTIVE')`,
      [op, `op-${op.slice(0, 8)}@contoh.test`],
    );
    await assignWarehouse(
      fx,
      op,
      ['fulfillment.read@WAREHOUSE', 'fulfillment.allocate@WAREHOUSE'],
      w2,
    );
    const opCall = staff({ ...fx, userId: op }, []);
    const seen = await getFulfillment(opCall, { fulfillmentId: inW2.id });
    assert.equal(seen.warehouseId, w2);
    await rejectsCode(
      getFulfillment(opCall, { fulfillmentId: inDefault.id }),
      'NOT_FOUND',
      'gudang lain',
    );
    const other = await getFulfillment(staff(fx, FUL), { fulfillmentId: inDefault.id });
    await rejectsCode(allocateFulfillment(opCall, mut(other)), 'NOT_FOUND', 'alokasi gudang lain');
    await rejectsCode(
      allocateFulfillment(opCall, mut(other, { expectedUpdatedAt: 'bukan-waktu' })),
      'NOT_FOUND',
      'di luar scope + payload salah → NOT_FOUND sebelum validasi',
    );
    const ok = await allocateFulfillment(opCall, mut(seen));
    assert.equal(ok.status, 'ALLOCATED');
    const listOp = await listFulfillments(opCall, {});
    assert.deepEqual(
      listOp.items.map((i) => i.id),
      [inW2.id],
    );

    const list = await listFulfillments(staff(fx, FUL), { orderNumber: o.orderNumber });
    assert.equal(list.items.length, 2);
    assert.ok(list.items.every((i) => i.orderNumber === o.orderNumber && i.lineCount === 1));
    const pending = await listFulfillments(staff(fx, FUL), { status: 'PENDING', limit: 1 });
    assert.equal(pending.items.length, 1);
    assert.equal(pending.items[0].id, inDefault.id);
    await rejectsCode(
      listFulfillments(staff(fx, FUL), { status: 'X' }),
      'VALIDATION_FAILED',
      'status',
    );
  });
});
