/**
 * R1a S4a — order admin (kontrak docs/contracts/r1a/09-kontrak-checkout.md §3.2, AT-CHK-10).
 *
 *   AT-CHK-10 order.list/get butuh order.read (TENANT/COMPANY: semua order company; scope
 *             WAREHOUSE: hanya order dengan line di gudangnya, gudang lain → kosong/NOT_FOUND);
 *             payment tersembunyi tanpa payment.read; PII disamarkan tanpa customer.read;
 *             estimasi cost hanya dengan inventory.cost.read; order company lain → NOT_FOUND;
 *             filter status/nomor/tanggal (zona waktu company); paginasi kursor; scope gudang
 *             tanpa total dan dengan hiddenLineCount untuk line gudang lain; grant sempit tanpa
 *             assignment gudang → FORBIDDEN; input bukan string → VALIDATION_FAILED.
 *
 * Data sintetis. Prasyarat: migration 0001…0016, role app_rw.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  STRICT_POLICY_GATE,
  configurePolicyGate,
  ensureCompanyWarehouses,
  getOrder,
  listOrders,
  placeGuestOrder,
  seedRegistry,
  setCartLine,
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

async function user() {
  const id = randomUUID();
  await q(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $2, 'ACTIVE')`,
    [id, `oa-${id.slice(0, 8)}@contoh.test`],
  );
  return id;
}

/** Role dengan grant `key@SCOPE`, di-assign WAREHOUSE (gudang tertentu). */
async function assignWarehouse(fx, userId, grants, warehouseId) {
  const roleId = randomUUID();
  await q(`INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`, [
    roleId,
    fx.tenantId,
    `OA_${roleId.slice(0, 8)}`,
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

async function secondWarehouse(fx) {
  const w = randomUUID();
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type, is_sellable,
          is_default, created_by)
       VALUES ($1, $2, $3, 'W2', 'W2', 'PHYSICAL', true, false, $4)`,
      [w, fx.tenantId, fx.co, ACTOR],
    );
    await c.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
          is_default, is_system, created_by)
       VALUES ($1, $2, $3, $4, 'MAIN', 'MAIN', true, false, $5)`,
      [randomUUID(), fx.tenantId, fx.co, w, ACTOR],
    );
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  return w;
}

function staff(fx, permissions, userId = ACTOR) {
  return {
    pool,
    ctx: {
      correlationId: randomUUID(),
      audience: 'STAFF',
      userId,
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

async function placeOrder(
  fx,
  skuId,
  price,
  { email, fullName = 'Rina Amelia', phone = '081298765432' } = {},
) {
  const token = await cartWith(fx, [[skuId, 1]]);
  const input = checkoutInput(token, [{ skuId, unitPrice: price, qty: 1 }], {
    shippingMethodId: fx.flat,
    shippingAmount: '15000',
    total: String(Number(price) + 15000),
    extra: { address: ADDRESS },
  });
  input.customer = { email: email ?? `oa-${randomUUID().slice(0, 6)}@gmail.com`, fullName, phone };
  return placeGuestOrder(coCall(fx.site), input);
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 3 });
  pool = new Pool({ connectionString: APP_URL, max: 4 });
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

const FULL = [
  'order.read@COMPANY',
  'payment.read@COMPANY',
  'customer.read@COMPANY',
  'inventory.cost.read@COMPANY',
];

describe('S4a order admin', () => {
  it('AT-CHK-10: permission, scope gudang, penyamaran, payment, cost', async () => {
    const fx = await company();
    const other = await company();
    const tracked = await sku(fx, { price: '20000' });
    const svc = await sku(fx, { price: '5000', track: false });
    const o1 = await placeOrder(fx, tracked, '20000', { email: 'rahasia@gmail.com' });
    const o2 = await placeOrder(fx, svc, '5000');
    const foreign = await placeOrder(
      other,
      await sku(other, { price: '1000', track: false }),
      '1000',
    );

    // Tanpa order.read → FORBIDDEN.
    await assert.rejects(listOrders(staff(fx, []), {}), (e) => e.code === 'FORBIDDEN');
    await assert.rejects(
      getOrder(staff(fx, []), { orderId: o1.orderId }),
      (e) => e.code === 'FORBIDDEN',
    );

    // Penuh: semua order company, terbaru dulu, PII asli, payment, cost.
    const all = await listOrders(staff(fx, FULL), {});
    assert.deepEqual(
      all.items.map((i) => i.id),
      [o2.orderId, o1.orderId],
    );
    assert.equal(all.items[1].customerName, 'Rina Amelia');
    assert.equal(all.items[1].paymentStatus, 'PENDING');
    assert.equal(all.items[1].totalAmount, '35000.0000');
    const d = await getOrder(staff(fx, FULL), { orderId: o1.orderId });
    assert.equal(d.customer.email, 'rahasia@gmail.com');
    assert.equal(d.customer.unmasked, true);
    assert.equal(d.address.line1, 'Jl. Melati 5');
    assert.equal(d.payment.status, 'PENDING');
    assert.equal(d.lines[0].estimatedUnitCost, null, 'kunci ada (boleh lihat), nilai null');
    assert.ok('estimatedUnitCost' in d.lines[0]);
    assert.deepEqual(
      d.history.map((h) => h.toStatus),
      ['PLACED'],
    );

    // Hanya order.read: payment null, PII disamarkan, alamat hanya kota/provinsi, tanpa cost.
    const thin = await getOrder(staff(fx, ['order.read@COMPANY']), { orderId: o1.orderId });
    assert.equal(thin.payment, null);
    assert.deepEqual(thin.customer, {
      fullName: 'Rina A.',
      email: 'ra***@gmail.com',
      phone: '+62***5432',
      unmasked: false,
    });
    assert.deepEqual(thin.address, { city: 'Bandung', province: 'Jawa Barat' });
    assert.equal('estimatedUnitCost' in thin.lines[0], false);
    const thinList = await listOrders(staff(fx, ['order.read@COMPANY']), {});
    assert.equal(thinList.items[0].paymentStatus, null);
    assert.equal(thinList.items[1].customerName, 'Rina A.');

    // Order company lain → NOT_FOUND.
    await assert.rejects(
      getOrder(staff(fx, FULL), { orderId: foreign.orderId }),
      (e) => e.code === 'NOT_FOUND',
    );
    await assert.rejects(
      getOrder(staff(fx, FULL), { orderId: 'x' }),
      (e) => e.code === 'NOT_FOUND',
    );

    // Scope WAREHOUSE: gudang default (line ber-stok) melihat o1 saja; gudang lain tidak melihat.
    const w2 = await secondWarehouse(fx);
    const op1 = await user();
    await assignWarehouse(fx, op1, ['order.read@WAREHOUSE'], fx.warehouse);
    const listW1 = await listOrders(staff(fx, [], op1), {});
    assert.deepEqual(
      listW1.items.map((i) => i.id),
      [o1.orderId],
      'order tanpa line di gudangnya tidak terlihat',
    );
    const gotW1 = await getOrder(staff(fx, [], op1), { orderId: o1.orderId });
    assert.equal(gotW1.lines.length, 1);
    assert.equal(gotW1.payment, null);
    assert.equal(gotW1.customer.unmasked, false);
    await assert.rejects(
      getOrder(staff(fx, [], op1), { orderId: o2.orderId }),
      (e) => e.code === 'NOT_FOUND',
    );
    const op2 = await user();
    await assignWarehouse(fx, op2, ['order.read@WAREHOUSE'], w2);
    assert.deepEqual((await listOrders(staff(fx, [], op2), {})).items, []);
    await assert.rejects(
      getOrder(staff(fx, [], op2), { orderId: o1.orderId }),
      (e) => e.code === 'NOT_FOUND',
    );
    // Cost per gudang: inventory.cost.read@WAREHOUSE gudang lain → tanpa cost.
    const op3 = await user();
    await assignWarehouse(fx, op3, ['order.read@WAREHOUSE'], fx.warehouse);
    await assignWarehouse(fx, op3, ['inventory.cost.read@WAREHOUSE'], w2);
    const gotW3 = await getOrder(staff(fx, [], op3), { orderId: o1.orderId });
    assert.equal('estimatedUnitCost' in gotW3.lines[0], false);

    // Order dengan line di dua gudang: scope gudang melihat line gudangnya saja, tanpa total.
    const { rows: base } = await q(`SELECT * FROM order_lines WHERE order_id = $1`, [o1.orderId]);
    const b = base[0];
    await q(
      `INSERT INTO order_lines (id, tenant_id, company_id, order_id, line_no, sku_id, product_id,
          sku_code, product_name, sku_name, track_inventory, qty, unit_price, price_source,
          line_gross_amount, line_net_amount, warehouse_id)
       VALUES ($1, $2, $3, $4, 2, $5, $6, $7, 'Lain', 'Lain', true, 1, 1000, 'SKU_BASE', 1000,
          1000, $8)`,
      [randomUUID(), fx.tenantId, fx.co, o1.orderId, b.sku_id, b.product_id, b.sku_code, w2],
    );
    const mixed = await getOrder(staff(fx, [], op1), { orderId: o1.orderId });
    assert.equal(mixed.lines.length, 1);
    assert.equal(mixed.hiddenLineCount, 1);
    assert.equal(mixed.totals, null, 'total disembunyikan untuk scope gudang');
    assert.equal(mixed.paymentVisible, false);
    const op2Sees = await getOrder(staff(fx, [], op2), { orderId: o1.orderId });
    assert.deepEqual(
      op2Sees.lines.map((l) => l.lineNo),
      [2],
    );
    const listW = await listOrders(staff(fx, [], op1), {});
    assert.equal(listW.items[0].totalAmount, null);
    assert.equal(listW.items[0].paymentStatus, null);
    assert.equal(listW.items[0].customerName, 'Rina A.');
    assert.equal((await getOrder(staff(fx, FULL), { orderId: o1.orderId })).hiddenLineCount, 0);

    // Grant sempit lewat assignment COMPANY (ada di ctx.permissions) tanpa assignment gudang:
    // gagal tertutup.
    const narrow = await user();
    await assert.rejects(
      listOrders(staff(fx, ['order.read@WAREHOUSE'], narrow), {}),
      (e) => e.code === 'FORBIDDEN',
    );
  });

  it('AT-CHK-10b: filter dan paginasi', async () => {
    const fx = await company();
    const s1 = await sku(fx, { price: '1000', track: false });
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push((await placeOrder(fx, s1, '1000')).orderId);
    const p1 = await listOrders(staff(fx, FULL), { limit: 2 });
    assert.equal(p1.items.length, 2);
    assert.ok(p1.nextCursor);
    const p2 = await listOrders(staff(fx, FULL), { limit: 2, cursor: p1.nextCursor });
    assert.equal(p2.items.length, 1);
    assert.equal(p2.nextCursor, null);
    assert.deepEqual(
      [...p1.items, ...p2.items].map((i) => i.id),
      [...ids].reverse(),
    );
    const first = await getOrder(staff(fx, FULL), { orderId: ids[0] });
    const byNumber = await listOrders(staff(fx, FULL), { orderNumber: first.orderNumber });
    assert.deepEqual(
      byNumber.items.map((i) => i.id),
      [ids[0]],
    );
    assert.equal((await listOrders(staff(fx, FULL), { status: 'CANCELLED' })).items.length, 0);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
    assert.equal((await listOrders(staff(fx, FULL), { from: today, to: today })).items.length, 3);
    assert.equal((await listOrders(staff(fx, FULL), { to: '2000-01-01' })).items.length, 0);
    await assert.rejects(
      listOrders(staff(fx, FULL), { status: 'X', limit: 0 }),
      (e) =>
        e.code === 'VALIDATION_FAILED' &&
        'status' in e.details.fieldErrors &&
        'limit' in e.details.fieldErrors,
    );
    // Input bukan string (mis. array) → VALIDATION_FAILED, bukan 500.
    await assert.rejects(
      listOrders(staff(fx, FULL), { cursor: [ids[0]], storefrontId: [fx.sf] }),
      (e) =>
        e.code === 'VALIDATION_FAILED' &&
        'cursor' in e.details.fieldErrors &&
        'storefrontId' in e.details.fieldErrors,
    );
    // Filter tanggal memakai zona waktu company.
    await q(`UPDATE companies SET timezone = 'Pacific/Kiritimati' WHERE id = $1`, [fx.co]);
    const kiri = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Kiritimati' }).format(
      new Date(),
    );
    assert.equal((await listOrders(staff(fx, FULL), { from: kiri, to: kiri })).items.length, 3);
    // Validasi setelah permission: tanpa hak → FORBIDDEN, bukan VALIDATION_FAILED.
    await assert.rejects(listOrders(staff(fx, []), { status: 'X' }), (e) => e.code === 'FORBIDDEN');
  });
});
