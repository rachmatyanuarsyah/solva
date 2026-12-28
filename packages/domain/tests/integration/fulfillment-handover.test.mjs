/**
 * R1a S7a — handover: issue WAC, P-03, cost_snapshots, sales invoice, P-02, status order
 * (kontrak docs/contracts/r1a/11-kontrak-fulfillment.md §2.5–§2.6, §5; US-010, FR-074, FR-108).
 *
 *   US-010 [K]  Satu transaksi: reservasi, movement, snapshot, invoice, P-02/P-03; kegagalan di
 *               akhir → tanpa sisa, lalu diulang dengan kunci yang sama.
 *   AT-FUL-05   Nilai WAC (stok habis = sisa nilai), baris ongkir hanya invoice pertama, order
 *               PARTIALLY_FULFILLED/FULFILLED, replay tanpa posting kedua; SKU tanpa stok.
 *   AT-FUL-06   Pembagian nilai kumulatif tepat; sisa deposit (±) ke ROUNDING_DIFFERENCE.
 *   AT-FUL-07   INSUFFICIENT_STOCK, RESERVATION_MISMATCH, kebijakan belum disahkan → tanpa sisa.
 *   AT-FUL-08   Batal per qty (§6): urutan gudang, reservasi, refund, ongkir, status order.
 *   AT-FUL-09   Permission, scope gudang, nilai invoice/COGS tersembunyi, RLS company lain [K].
 *   AT-FUL-10   Handover bersamaan: fulfillment sama, dua fulfillment order sama; late payment vs
 *               posting stok (#179).
 *
 * Data sintetis. Prasyarat: migration 0001…0022, role app_rw.
 */
/* global process, Buffer, setTimeout */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  allocateFulfillment,
  getFulfillment,
  getOrder,
  handOverFulfillment,
  listFulfillments,
  listOrders,
  lineEventValue,
  markException,
  markPacked,
  postInventory,
  splitFulfillmentFlow,
  startPicking,
  STRICT_POLICY_GATE,
  configurePolicyGate,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  placeGuestOrder,
  previewCancelOrderLines,
  recordReceipt,
  runPaymentExpiryJob,
  lockMappingKeyForChange,
  cancelOrder,
  cancelOrderLines,
  seedRegistry,
  setCartLine,
  updateSku,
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

/** Input checkout lengkap dengan `expected` dihitung dari harga yang diberikan. */
function checkoutInput(cartToken, lines, over = {}) {
  const shippingAmount = over.shippingAmount ?? '0';
  const total =
    over.total ??
    String(
      Number(
        (
          lines.reduce((a, l) => a + Number(l.unitPrice) * l.qty, 0) + Number(shippingAmount)
        ).toFixed(4),
      ),
    );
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

async function setPriority(fx, warehouseIds) {
  await q(
    `INSERT INTO config_parameters (id, tenant_id, company_id, storefront_id, parameter_key,
        value, version, created_by)
     VALUES ($1, $2, $3, $4, 'fulfillment.warehouse_priority', $5::jsonb, 1, $6)`,
    [randomUUID(), fx.tenantId, fx.co, fx.sf, JSON.stringify(warehouseIds), ACTOR],
  );
}

/** Ganti prioritas yang sudah ada. */
async function replacePriority(fx, warehouseIds) {
  await q(
    `UPDATE config_parameters SET value = $2::jsonb, version = version + 1
      WHERE storefront_id = $1 AND parameter_key = 'fulfillment.warehouse_priority'`,
    [fx.sf, JSON.stringify(warehouseIds)],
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
  'fulfillment.handOver@COMPANY',
  'inventory.cost.read@COMPANY',
];

/** Order (beberapa line) dibuat lalu dibayar lunas → CONFIRMED. */
async function paidOrder(fx, lines, { flat = false, receipts = null, late = false } = {}) {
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
      {
        shippingMethodId: flat ? fx.flat : fx.pickup,
        ...(flat ? { shippingAmount: '15000', extra: { address: ADDRESS } } : {}),
      },
    ),
  );
  const paymentId = (await q(`SELECT id FROM payments WHERE order_id = $1`, [res.orderId])).rows[0]
    .id;
  const o = { ...res, paymentId };
  // Tagihan dibulatkan ke atas ke rupiah penuh (DEC-R1A-33).
  const total = Math.ceil(
    Number(lines.reduce((a, l) => a + Number(l.price) * l.qty, flat ? 15000 : 0).toFixed(4)),
  );
  if (late) {
    await force(`UPDATE payments SET deadline_at = now() - interval '1 minute' WHERE id = $1`, [
      paymentId,
    ]);
    await runPaymentExpiryJob(pool);
  }
  let r;
  for (const amount of receipts ?? [total]) {
    const up = await upload(fx, res.orderToken, jpeg());
    r = await recordReceipt(staff(fx), receiptInput(o, up.proofId, fx, { amount: String(amount) }));
  }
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

/** Stok masuk lewat mesin posting (nilai dan lokasi konsisten). */
async function receive(fx, skuId, qty, unitCost, warehouseId = fx.warehouse, locationId) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [fx.tenantId]);
    await c.query(`SELECT set_config('app.company_id', $1, true)`, [fx.co]);
    await postInventory(
      c,
      {
        tenantId: fx.tenantId,
        companyId: fx.co,
        userId: fx.userId,
        correlationId: randomUUID(),
      },
      {
        postingType: 'ADJUSTMENT',
        sourceType: 'TEST',
        sourceId: randomUUID(),
        idempotencyKey: randomUUID(),
        documentDate: new Date().toISOString().slice(0, 10),
        occurredAt: new Date().toISOString(),
        lines: [
          {
            warehouseId,
            skuId,
            movementType: 'ADJUSTMENT_IN',
            ...(locationId === undefined ? {} : { locationId }),
            quantity: qty,
            fallbackUnitCost: unitCost,
          },
        ],
      },
    );
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

async function stocked(fx, { price, qty, cost }) {
  const id = await sku(fx, { price, stock: 0 });
  await receive(fx, id, qty, cost);
  return id;
}

const get = (fx, id) => getFulfillment(staff(fx, FUL), { fulfillmentId: id });

/** Fulfillment order (urut pembuatan) sudah ALLOCATED. */
async function allocated(fx, orderId) {
  const out = [];
  for (const row of await fulfillmentsOf(orderId)) {
    const f = await get(fx, row.id);
    out.push(f.status === 'PENDING' ? await allocateFulfillment(staff(fx, FUL), mut(f)) : f);
  }
  return out;
}

const handOver = (fx, f, over) => handOverFulfillment(staff(fx, FUL), mut(f, over));

/** Pecah `qty` baris pertama ke fulfillment baru, lalu alokasikan; hasil [asal, baru]. */
async function splitOff(fx, f, qty) {
  const origin = await splitFulfillmentFlow(
    staff(fx, FUL),
    mut(f, { lines: [{ fulfillmentLineId: f.lines[0].id, qty }] }),
  );
  const child = await get(fx, origin.splitInto.at(-1));
  return [origin, await allocateFulfillment(staff(fx, FUL), mut(child))];
}

async function journal(sourceId, purpose) {
  const { rows } = await q(
    `SELECT l.posting_purpose_line AS purpose, l.debit::text, l.credit::text
       FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id
      WHERE e.source_id = $1 AND e.posting_purpose = $2 ORDER BY l.line_no`,
    [sourceId, purpose],
  );
  return Object.fromEntries(rows.map((r) => [r.purpose, Number(r.debit) - Number(r.credit)]));
}

const invoicesOf = async (orderId) =>
  (
    await q(
      `SELECT id, invoice_number, subtotal_net::text AS net, shipping_reimbursement::text AS ship,
              rounding_settlement::text AS rounding, total::text, journal_entry_id
         FROM sales_invoices WHERE order_id = $1 ORDER BY invoice_number`,
      [orderId],
    )
  ).rows;

/** Saldo deposit customer order menurut GL (kredit − debit): P-01 lalu P-02. */
async function depositBalance(orderId) {
  const { rows } = await q(
    `SELECT coalesce(sum(l.credit - l.debit), 0)::text AS v
       FROM journal_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE l.posting_purpose_line = 'CUSTOMER_DEPOSIT' AND (
        e.source_id IN (SELECT id FROM sales_invoices WHERE order_id = $1)
        OR e.id IN (SELECT r.journal_entry_id FROM payment_receipts r
                      JOIN payments p ON p.id = r.payment_id WHERE p.order_id = $1))`,
    [orderId],
  );
  return Number(rows[0].v);
}

const orderStatus = async (orderId) =>
  (await q(`SELECT status FROM orders WHERE id = $1`, [orderId])).rows[0].status;

/** Jumlah baris yang ditulis handover, per company. */
async function traces(fx) {
  const { rows } = await q(
    `SELECT (SELECT count(*) FROM inventory_movements WHERE company_id = $1
              AND movement_type = 'ISSUE_OUT')::int AS movements,
            (SELECT count(*) FROM cost_snapshots WHERE company_id = $1)::int AS snapshots,
            (SELECT count(*) FROM sales_invoices WHERE company_id = $1)::int AS invoices,
            (SELECT count(*) FROM journal_entries WHERE company_id = $1
              AND posting_purpose IN ('P-02', 'P-03'))::int AS journals,
            (SELECT count(*) FROM fulfillments WHERE company_id = $1
              AND status = 'HANDED_OVER')::int AS handed_over,
            (SELECT coalesce(sum(quantity_consumed), 0) FROM inventory_reservations
              WHERE company_id = $1)::float8 AS consumed`,
    [fx.co],
  );
  return rows[0];
}
const NONE = { movements: 0, snapshots: 0, invoices: 0, journals: 0, handed_over: 0, consumed: 0 };

/** Ubah data sebagai superuser tanpa trigger (menyiapkan keadaan rusak/lampau). */
async function force(sql, params) {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    await c.query(sql, params);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
}

const CANCEL = [...PERMS, 'order.cancel@COMPANY'];

const orderVersion = async (orderId) =>
  (
    await q(`SELECT updated_at FROM orders WHERE id = $1`, [orderId])
  ).rows[0].updated_at.toISOString();

const orderLine = async (orderId, skuId) =>
  (await q(`SELECT id FROM order_lines WHERE order_id = $1 AND sku_id = $2`, [orderId, skuId]))
    .rows[0].id;

const hasShipping = async (orderId) =>
  (await q(`SELECT shipping_amount > 0 AS s FROM orders WHERE id = $1`, [orderId])).rows[0].s;

/**
 * `order.cancelLines` dengan versi order terbaru; `lines` = [[orderLineId, qty]]. Setiap
 * pembatalan yang berhasil dibandingkan dengan pratinjaunya.
 */
async function cancelLines(fx, orderId, lines, over = {}) {
  const input = { orderId, lines: lines.map(([orderLineId, qty]) => ({ orderLineId, qty })) };
  const expectedUpdatedAt = await orderVersion(orderId);
  const preview = await previewCancelOrderLines(staff(fx, CANCEL), input).catch(() => null);
  const r = await cancelOrderLines(staff(fx, CANCEL), {
    ...input,
    expectedUpdatedAt,
    reason: 'Stok rusak',
    idempotencyKey: randomUUID(),
    ...over,
  });
  assert.deepEqual(
    [preview?.orderStatus, preview?.refundAmount],
    [r.orderStatus, r.refundAmount],
    'pratinjau = hasil',
  );
  assert.equal(
    preview.refundsShipping,
    r.orderStatus === 'CANCELLED' && (await hasShipping(orderId)),
    'ongkir hanya bila seluruh order batal',
  );
  return r;
}

const refundsOf = async (orderId) =>
  (
    await q(
      `SELECT reason, amount::float8 AS amount FROM refunds WHERE order_id = $1
        ORDER BY created_at, id`,
      [orderId],
    )
  ).rows.map((r) => [r.reason, r.amount]);

describe('S7a handover', () => {
  it('US-010 [K]: PACKED 2 unit @11.000 → reservasi, movement, snapshot, invoice, P-02/P-03', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '25000', qty: '10', cost: '11000' });
    const o = await paidOrder(fx, [{ skuId: a, qty: 2, price: '25000' }]);
    let [f] = await allocated(fx, o.orderId);
    f = await markPacked(staff(fx, FUL), mut(await startPicking(staff(fx, FUL), mut(f))));
    const key = randomUUID();
    const r = await handOver(fx, f, { idempotencyKey: key });
    assert.equal(r.status, 'HANDED_OVER');
    assert.equal(r.orderStatus, 'FULFILLED');
    assert.equal(r.cogs, '22000.0000');
    assert.match(r.invoiceNumber, /^INV-\d{4}-\d{6}$/);
    assert.equal(await orderStatus(o.orderId), 'FULFILLED');

    const bal = await q(
      `SELECT b.quantity_on_hand::float8 AS on_hand, b.quantity_reserved::float8 AS reserved,
              c.inventory_value::float8 AS value
         FROM inventory_balances b JOIN inventory_cost_balances c
           ON c.warehouse_id = b.warehouse_id AND c.sku_id = b.sku_id WHERE b.sku_id = $1`,
      [a],
    );
    assert.deepEqual(bal.rows[0], { on_hand: 8, reserved: 0, value: 88000 });
    const rsv = await q(
      `SELECT r.status, r.quantity_consumed::float8 AS consumed
         FROM inventory_reservations r JOIN order_lines l ON l.id = r.source_id
        WHERE l.order_id = $1`,
      [o.orderId],
    );
    assert.deepEqual(rsv.rows, [{ status: 'CLOSED', consumed: 2 }]);
    const snap = await q(
      `SELECT s.qty::float8 AS qty, s.unit_cost::float8 AS unit_cost, s.issue_value::float8 AS value,
              m.quantity_delta::float8 AS delta, m.movement_type, c.value_delta::float8 AS ledger,
              m.inventory_posting_id
         FROM cost_snapshots s JOIN inventory_movements m ON m.id = s.inventory_movement_id
         JOIN inventory_cost_ledger c ON c.id = s.cost_ledger_id WHERE s.fulfillment_id = $1`,
      [f.id],
    );
    const { inventory_posting_id: postingId, ...s } = snap.rows[0];
    assert.equal(snap.rowCount, 1);
    assert.deepEqual(s, {
      qty: 2,
      unit_cost: 11000,
      value: 22000,
      delta: -2,
      movement_type: 'ISSUE_OUT',
      ledger: -22000,
    });
    assert.deepEqual(await journal(postingId, 'P-03'), { COGS: 22000, INVENTORY: -22000 });
    assert.deepEqual(await journal(r.invoiceId, 'P-02'), {
      CUSTOMER_DEPOSIT: 50000,
      SALES_REVENUE: -50000,
    });
    assert.equal(await depositBalance(o.orderId), 0);
    const row = (await q(`SELECT * FROM fulfillments WHERE id = $1`, [f.id])).rows[0];
    assert.equal(row.inventory_posting_id, postingId);
    assert.equal(row.sales_invoice_id, r.invoiceId);
    assert.equal(row.handed_over_by, fx.userId);
    const line = await q(`SELECT * FROM sales_invoice_lines WHERE sales_invoice_id = $1`, [
      r.invoiceId,
    ]);
    assert.equal(line.rowCount, 1, 'pickup: tanpa baris ongkir');
    assert.equal(line.rows[0].description, 'Kopi Gayo - 250 g');
    assert.equal(line.rows[0].line_net_amount, '50000.0000');

    const ev = await q(
      `SELECT event_type AS event_name, payload->'payload' AS payload FROM outbox_events WHERE company_id = $1
          AND event_type IN ('fulfillment.handed_over', 'order.fulfilled') ORDER BY event_type`,
      [fx.co],
    );
    assert.deepEqual(
      ev.rows.map((e) => [e.event_name, e.payload]),
      [
        [
          'fulfillment.handed_over',
          { fulfillmentId: f.id, orderId: o.orderId, invoiceId: r.invoiceId },
        ],
        ['order.fulfilled', { orderId: o.orderId }],
      ],
    );
    assert.equal(await auditCount(f.id, 'fulfillment.handed_over'), 1);

    // Replay: hasil asal, tanpa posting kedua. Kunci baru: order sudah selesai.
    const before = await traces(fx);
    assert.deepEqual(await handOver(fx, f, { idempotencyKey: key }), r);
    const again = await get(fx, f.id);
    assert.equal(again.invoiceNumber, r.invoiceNumber);
    assert.equal(again.invoiceTotal, '50000.0000');
    assert.equal(again.cogs, '22000.0000');
    const done = await rejectsCode(handOver(fx, again), 'INVALID_STATE_TRANSITION', 'selesai');
    assert.equal(done.details.reason, 'ORDER_NOT_FULFILLABLE');
    assert.deepEqual(await traces(fx), before);
    await rejectsCode(
      cancelOrder(staff(fx, [...PERMS, 'order.cancel@COMPANY']), {
        orderId: o.orderId,
        reason: 'Batal oleh admin',
        idempotencyKey: randomUUID(),
      }),
      'INVALID_STATE_TRANSITION',
      'order FULFILLED tidak dapat dibatalkan',
    );
  });

  it('US-010 [K]: kegagalan setelah movement dan jurnal → tanpa sisa, diulang dengan kunci sama', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '25000', qty: '5', cost: '11000' });
    const o = await paidOrder(fx, [{ skuId: a, qty: 2, price: '25000' }]);
    const [f] = await allocated(fx, o.orderId);
    const key = randomUUID();
    // Baris invoice ditulis setelah movement, P-03, snapshot, dan P-02.
    await q(`CREATE FUNCTION test_fail_invoice_line() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'gagal dipaksa' USING ERRCODE = 'check_violation'; END $$`);
    try {
      await q(`CREATE TRIGGER test_fail_invoice_line BEFORE INSERT ON sales_invoice_lines
        FOR EACH ROW WHEN (NEW.company_id = '${fx.co}') EXECUTE FUNCTION test_fail_invoice_line()`);
      await rejectsCode(
        handOver(fx, f, { idempotencyKey: key }),
        'VALIDATION_FAILED',
        'gagal dipaksa',
      );
    } finally {
      await q(`DROP FUNCTION test_fail_invoice_line() CASCADE`);
    }
    assert.deepEqual(await traces(fx), NONE);
    assert.equal(await orderStatus(o.orderId), 'IN_FULFILLMENT');
    const r = await handOver(fx, f, { idempotencyKey: key });
    assert.equal(r.orderStatus, 'FULFILLED');
    assert.deepEqual(await traces(fx), {
      movements: 1,
      snapshots: 1,
      invoices: 1,
      journals: 2,
      handed_over: 1,
      consumed: 2,
    });
  });

  it('AT-FUL-05: dua handover — ongkir sekali, stok habis = sisa nilai, status order', async () => {
    const fx = await payCompany();
    // 3 unit bernilai 10.000 → average 3333,33333333.
    const a = await stocked(fx, { price: '20000', qty: '3', cost: '3333.33333333' });
    const svc = await sku(fx, { price: '5000', track: false });
    const o = await paidOrder(
      fx,
      [
        { skuId: a, qty: 3, price: '20000' },
        { skuId: svc, qty: 1, price: '5000' },
      ],
      { flat: true },
    );
    const [f] = await allocated(fx, o.orderId);
    const la = f.lines.find((l) => l.skuId === a);
    const origin = await splitFulfillmentFlow(
      staff(fx, FUL),
      mut(f, { lines: [{ fulfillmentLineId: la.id, qty: '1' }] }),
    );
    const child = await get(fx, origin.splitInto[0]);
    const pending = await rejectsCode(handOver(fx, child), 'INVALID_STATE_TRANSITION', 'PENDING');
    assert.equal(pending.details.reason, 'FULFILLMENT_STATE');
    const r1 = await handOver(fx, origin);
    assert.equal(r1.orderStatus, 'PARTIALLY_FULFILLED');
    assert.equal(r1.cogs, '6666.6667');
    const r2 = await handOver(fx, await allocateFulfillment(staff(fx, FUL), mut(child)));
    assert.equal(r2.orderStatus, 'FULFILLED');
    assert.equal(r2.cogs, '3333.3333', 'stok habis: seluruh sisa nilai');
    const inv = await invoicesOf(o.orderId);
    assert.deepEqual(
      inv.map((i) => [i.net, i.ship, i.total]),
      [
        ['45000.0000', '15000.0000', '60000.0000'],
        ['20000.0000', '0.0000', '20000.0000'],
      ],
    );
    const kinds = await q(
      `SELECT line_kind, count(*)::int AS n FROM sales_invoice_lines WHERE order_id = $1
        GROUP BY line_kind ORDER BY line_kind`,
      [o.orderId],
    );
    assert.deepEqual(kinds.rows, [
      { line_kind: 'GOODS', n: 3 },
      { line_kind: 'SHIPPING_REIMBURSEMENT', n: 1 },
    ]);
    const hist = await q(
      `SELECT to_status FROM order_status_history WHERE order_id = $1 ORDER BY occurred_at, id`,
      [o.orderId],
    );
    assert.deepEqual(hist.rows.map((h) => h.to_status).slice(-3), [
      'IN_FULFILLMENT',
      'PARTIALLY_FULFILLED',
      'FULFILLED',
    ]);
    // Ongkir tetap titipan: tidak ada jurnal P-02 ke SHIPPING_PASS_THROUGH.
    assert.deepEqual(await journal(r1.invoiceId, 'P-02'), {
      CUSTOMER_DEPOSIT: 45000,
      SALES_REVENUE: -45000,
    });
    assert.equal(await depositBalance(o.orderId), 0);
  });

  it('AT-FUL-05: hanya SKU tanpa stok → invoice + P-02 tanpa movement, juga di gudang nonaktif', async () => {
    const fx = await payCompany();
    const w2 = await extraWarehouse(fx);
    const svc = await sku(fx, { price: '7000', track: false });
    await setPriority(fx, [w2]);
    const o = await paidOrder(fx, [{ skuId: svc, qty: 2, price: '7000' }]);
    const [f] = await allocated(fx, o.orderId);
    assert.equal(f.warehouseId, w2);
    await q(`UPDATE warehouses SET status = 'INACTIVE' WHERE id = $1`, [w2]);
    const r = await handOver(fx, f);
    assert.equal(r.orderStatus, 'FULFILLED');
    assert.equal(r.cogs, '0.0000');
    const t = await traces(fx);
    assert.deepEqual([t.movements, t.snapshots, t.invoices, t.journals], [0, 0, 1, 1]);
    const row = await q(`SELECT inventory_posting_id FROM fulfillments WHERE id = $1`, [f.id]);
    assert.equal(row.rows[0].inventory_posting_id, null);
  });

  it('AT-FUL-06: pembagian nilai kumulatif selalu berjumlah line_net_amount', () => {
    const seq = (lineNet, lineQty, parts) => {
      let before = 0n;
      let sum = 0;
      for (const p of parts) {
        const v = lineEventValue({ lineNet, lineQty, before, qty: p });
        assert.ok(Number(v) >= 0);
        sum += Math.round(Number(v) * 10000);
        before += p;
      }
      return sum;
    };
    assert.equal(seq(99999n, 3000000n, [1000000n, 1000000n, 1000000n]), 99999);
    assert.equal(seq(1n, 3000000n, [1000000n, 1000000n, 1000000n]), 1);
    assert.equal(seq(100000001n, 7000000n, [1n, 2999999n, 1500000n, 2500000n]), 100000001);
  });

  it('AT-FUL-06: sisa pembulatan tagihan (+) ke ROUNDING_DIFFERENCE di P-02 penutup', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '3333.3333', qty: '9', cost: '1000' });
    // Σ line 9.999,9999; tagihan 10.000.
    const o = await paidOrder(fx, [{ skuId: a, qty: 3, price: '3333.3333' }]);
    const [f] = await allocated(fx, o.orderId);
    const [origin, child] = await splitOff(fx, f, '1');
    await handOver(fx, child);
    assert.equal((await invoicesOf(o.orderId))[0].rounding, '0.0000', 'belum menutup order');
    const last = await handOver(fx, origin);
    const inv = await invoicesOf(o.orderId);
    assert.deepEqual(
      inv.map((i) => i.net),
      ['3333.3333', '6666.6666'],
    );
    assert.equal(inv[1].rounding, '0.0001');
    assert.deepEqual(await journal(last.invoiceId, 'P-02'), {
      CUSTOMER_DEPOSIT: 6666.6667,
      SALES_REVENUE: -6666.6666,
      ROUNDING_DIFFERENCE: -0.0001,
    });
    assert.equal(await depositBalance(o.orderId), 0);
  });

  it('AT-FUL-05/06: dua SKU ber-stok dan qty pecahan — nilai per baris tepat', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '1.0001', qty: '4', cost: '1000' });
    const b = await stocked(fx, { price: '20000', qty: '4', cost: '7000' });
    const o = await paidOrder(fx, [
      { skuId: a, qty: 1, price: '1.0001' },
      { skuId: b, qty: 2, price: '20000' },
    ]);
    const [f] = await allocated(fx, o.orderId);
    const la = f.lines.find((l) => l.skuId === a);
    const origin = await splitFulfillmentFlow(
      staff(fx, FUL),
      mut(f, { lines: [{ fulfillmentLineId: la.id, qty: '0.5' }] }),
    );
    const child = await allocateFulfillment(
      staff(fx, FUL),
      mut(await get(fx, origin.splitInto[0])),
    );
    assert.equal((await handOver(fx, origin)).cogs, '14500.0000');
    assert.equal((await handOver(fx, child)).cogs, '500.0000');
    const snap = await q(
      `SELECT fulfillment_id, sku_id, qty::float8 AS qty, issue_value::float8 AS value
         FROM cost_snapshots WHERE order_id = $1 ORDER BY issue_value`,
      [o.orderId],
    );
    assert.deepEqual(
      snap.rows.map((r) => [r.sku_id, r.qty, r.value]),
      [
        [a, 0.5, 500],
        [a, 0.5, 500],
        [b, 2, 14000],
      ],
    );
    // 1,0001 dibagi 0,5 + 0,5: porsi kedua memperhitungkan qty yang sudah diserahkan.
    const nets = await q(
      `SELECT l.line_net_amount::text AS net
         FROM sales_invoice_lines l JOIN sales_invoices i ON i.id = l.sales_invoice_id
        WHERE l.order_id = $1 AND l.sku_id = $2 ORDER BY i.invoice_number`,
      [o.orderId, a],
    );
    assert.deepEqual(
      nets.rows.map((r) => r.net),
      ['0.5001', '0.5000'],
    );
    assert.equal((await invoicesOf(o.orderId))[1].rounding, '0.9999');
    assert.equal(await depositBalance(o.orderId), 0);
  });

  it('AT-FUL-06: batal 1, serahkan 1, serahkan 1 — sisa (−) setelah refund ceil', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '3333.3', qty: '9', cost: '1000' });
    // Σ line 9.999,9; tagihan 10.000; batal 1 = 3.333,3 → refund 3.334; sisa 6.666 − 6.666,6.
    const o = await paidOrder(fx, [{ skuId: a, qty: 3, price: '3333.3' }]);
    const [f0] = await allocated(fx, o.orderId);
    const line = await orderLine(o.orderId, a);
    const c = await cancelLines(fx, o.orderId, [[line, '1']]);
    assert.deepEqual([c.orderStatus, c.refundAmount], ['IN_FULFILLMENT', '3334.0000']);
    const [origin, child] = await splitOff(fx, await get(fx, f0.id), '1');
    await handOver(fx, origin);
    const last = await handOver(fx, child);
    assert.equal(last.orderStatus, 'FULFILLED');
    const inv = await invoicesOf(o.orderId);
    assert.deepEqual(
      inv.map((i) => [i.net, i.rounding]),
      [
        ['3333.3000', '0.0000'],
        ['3333.3000', '-0.6000'],
      ],
    );
    assert.deepEqual(await journal(last.invoiceId, 'P-02'), {
      CUSTOMER_DEPOSIT: 3332.7,
      SALES_REVENUE: -3333.3,
      ROUNDING_DIFFERENCE: 0.6,
    });
    assert.equal(await depositBalance(o.orderId), 3334, 'tinggal refund yang belum diposting (S9)');
  });

  it('AT-FUL-06: receipt bertahap + kelebihan bayar, dan late payment, tetap dapat ditutup', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '2000', qty: '9', cost: '1000' });
    // Porsi ongkir dua receipt pertama dibulatkan ke bawah; pelunas hanya Rp4 + Rp10 lebih.
    const o = await paidOrder(fx, [{ skuId: a, qty: 1, price: '2000' }], {
      flat: true,
      receipts: [10414, 6582, 14],
    });
    const [f] = await allocated(fx, o.orderId);
    assert.equal((await handOver(fx, f)).orderStatus, 'FULFILLED');
    assert.equal((await invoicesOf(o.orderId))[0].rounding, '0.0000');
    assert.equal(await depositBalance(o.orderId), 10, 'tinggal refund OVERPAYMENT');
    const ship = await q(
      `SELECT sum(l.credit)::float8 AS v FROM journal_lines l
         JOIN payment_receipts r ON r.journal_entry_id = l.journal_entry_id
        WHERE r.payment_id = $1 AND l.posting_purpose_line = 'SHIPPING_PASS_THROUGH'`,
      [o.paymentId],
    );
    assert.equal(ship.rows[0].v, 15000);

    const p = await paidOrder(fx, [{ skuId: a, qty: 2, price: '2000' }], { late: true });
    const [g] = await allocated(fx, p.orderId);
    assert.equal((await handOver(fx, g)).orderStatus, 'FULFILLED');
    assert.equal(await depositBalance(p.orderId), 0);
  });

  it('AT-FUL-07: Invariant R menghitung semua pecahan; kebijakan ditolak sebelum lock stok', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '10000', qty: '5', cost: '1000' });
    const o = await paidOrder(fx, [{ skuId: a, qty: 3, price: '10000' }]);
    const [f] = await allocated(fx, o.orderId);
    const [, child] = await splitOff(fx, f, '1');
    // Sisa reservasi 2: cukup untuk pecahan ini (1), tetapi Σ pecahan 3.
    const released = (n) =>
      force(
        `UPDATE inventory_reservations SET quantity_released = $2
          WHERE source_id IN (SELECT id FROM order_lines WHERE order_id = $1)`,
        [o.orderId, n],
      );
    await released(1);
    const err = await rejectsCode(handOver(fx, child), 'CONFLICT', 'Σ pecahan > sisa reservasi');
    assert.equal(err.details.reason, 'RESERVATION_MISMATCH');
    await released(0);

    await force(`DELETE FROM company_policy_approvals WHERE company_id = $1`, [fx.co]);
    const holder = await admin.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM inventory_balances WHERE sku_id = $1 FOR UPDATE`, [a]);
      await rejectsCode(handOver(fx, child), 'POLICY_APPROVAL_REQUIRED', 'tanpa menunggu stok');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    assert.deepEqual(await traces(fx), NONE);
  });

  it('AT-FUL-07: reservasi tidak cocok, stok kurang, kebijakan belum disahkan → tanpa sisa', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '10000', qty: '5', cost: '1000' });
    const o = await paidOrder(fx, [{ skuId: a, qty: 2, price: '10000' }]);
    const [f] = await allocated(fx, o.orderId);
    const reservation = `source_id IN (SELECT id FROM order_lines WHERE order_id = $1)`;

    await force(`UPDATE inventory_reservations SET quantity_released = 1 WHERE ${reservation}`, [
      o.orderId,
    ]);
    const mismatch = await rejectsCode(handOver(fx, f), 'CONFLICT', 'Invariant R');
    assert.equal(mismatch.details.reason, 'RESERVATION_MISMATCH');
    await force(`UPDATE inventory_reservations SET quantity_released = 0 WHERE ${reservation}`, [
      o.orderId,
    ]);

    const setBalance = (onHand, reserved) =>
      force(
        `UPDATE inventory_balances SET quantity_on_hand = $2, quantity_reserved = $3
          WHERE sku_id = $1`,
        [a, onHand, reserved],
      );
    await setBalance(1, 1);
    await rejectsCode(handOver(fx, f), 'INSUFFICIENT_STOCK', 'stok fisik kurang');
    await setBalance(5, 2);

    await force(`DELETE FROM company_policy_approvals WHERE company_id = $1`, [fx.co]);
    await rejectsCode(handOver(fx, f), 'POLICY_APPROVAL_REQUIRED', 'kebijakan belum disahkan');
    assert.deepEqual(await traces(fx), NONE);
    assert.equal(await orderStatus(o.orderId), 'IN_FULFILLMENT');
    await approval(fx.tenantId, fx.co, 'INTERNAL');
    assert.equal((await handOver(fx, f)).orderStatus, 'FULFILLED');
  });

  it('AT-FUL-09 [K]: permission, scope gudang, nilai tersembunyi, RLS company lain', async () => {
    const fx = await payCompany();
    const w2 = await extraWarehouse(fx);
    const a = await sku(fx, { price: '10000', stock: 0 });
    await receive(fx, a, '1', '4000');
    await receive(fx, a, '2', '5000', w2);
    await setPriority(fx, [fx.warehouse, w2]);
    const o = await paidOrder(fx, [{ skuId: a, qty: 3, price: '10000' }]);
    const fs = await allocated(fx, o.orderId);
    const inDefault = fs.find((f) => f.warehouseId === fx.warehouse);
    const inW2 = fs.find((f) => f.warehouseId === w2);
    await rejectsCode(
      handOverFulfillment(staff(fx, ['fulfillment.pack@COMPANY']), mut(inW2)),
      'FORBIDDEN',
      'tanpa fulfillment.handOver',
    );
    const op = randomUUID();
    await q(
      `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Op', 'ACTIVE')`,
      [op, `op-${op.slice(0, 8)}@contoh.test`],
    );
    await assignWarehouse(
      fx,
      op,
      ['fulfillment.read@WAREHOUSE', 'fulfillment.handOver@WAREHOUSE'],
      w2,
    );
    const opCall = staff({ ...fx, userId: op }, []);
    await rejectsCode(handOverFulfillment(opCall, mut(inDefault)), 'NOT_FOUND', 'gudang lain');
    const key = randomUUID();
    const r = await handOverFulfillment(opCall, mut(inW2, { idempotencyKey: key }));
    assert.equal(r.cogs, null, 'operator gudang tidak melihat COGS');
    assert.equal(r.orderStatus, 'PARTIALLY_FULFILLED');
    const seen = await getFulfillment(opCall, { fulfillmentId: inW2.id });
    assert.equal(seen.invoiceNumber, r.invoiceNumber);
    assert.deepEqual([seen.invoiceTotal, seen.invoiceShipping, seen.cogs], [null, null, null]);
    // Hak cost di scope company tidak membuka nilai bila hak fulfillment-nya hanya scope gudang.
    const opCost = staff({ ...fx, userId: op }, ['inventory.cost.read@COMPANY']);
    const partial = await getFulfillment(opCost, { fulfillmentId: inW2.id });
    assert.deepEqual([partial.invoiceTotal, partial.cogs], [null, null]);
    const replayed = await handOverFulfillment(opCost, mut(inW2, { idempotencyKey: key }));
    assert.equal(replayed.cogs, null);
    const noCost = await getFulfillment(staff(fx, ['fulfillment.read@COMPANY']), {
      fulfillmentId: inW2.id,
    });
    assert.deepEqual([noCost.invoiceTotal, noCost.cogs], [null, null]);
    const full = await get(fx, inW2.id);
    assert.deepEqual([full.invoiceTotal, full.cogs], ['20000.0000', '10000.0000']);
    // Replay kunci yang sama mengikuti hak pemanggil, bukan hak pemanggil pertama.
    assert.equal((await handOver(fx, inW2, { idempotencyKey: key })).cogs, '10000.0000');

    const other = await payCompany();
    await rejectsCode(
      handOverFulfillment(staff(other, FUL), mut(inDefault)),
      'NOT_FOUND',
      'company lain',
    );
    await inCompany(other, async (tx) => {
      for (const t of ['sales_invoices', 'sales_invoice_lines', 'cost_snapshots']) {
        const { rows } = await tx.query(`SELECT count(*)::int AS n FROM ${t}`);
        assert.equal(rows[0].n, 0, `RLS ${t}`);
      }
    });
  });

  it('AT-FUL-10: menunggu perubahan mapping P-02 tanpa memegang counter jurnal (§1.2 butir 6)', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '10000', qty: '5', cost: '1000' });
    const o = await paidOrder(fx, [{ skuId: a, qty: 1, price: '10000' }]);
    const [f] = await allocated(fx, o.orderId);
    const changer = await admin.connect();
    let pending;
    try {
      await changer.query('BEGIN');
      await lockMappingKeyForChange(changer, fx.co, { purpose: 'SALES_REVENUE' });
      const { rows } = await changer.query(`SELECT pg_backend_pid() AS pid`);
      pending = handOver(fx, f);
      let blocked = false;
      for (let i = 0; i < 200 && !blocked; i += 1) {
        const w = await q(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))`, [
          rows[0].pid,
        ]);
        blocked = w.rowCount > 0;
        if (!blocked) await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(blocked, 'handover menunggu kunci mapping');
      await changer.query(
        `SELECT 1 FROM journal_number_counters WHERE company_id = $1 FOR UPDATE NOWAIT`,
        [fx.co],
      );
    } finally {
      await changer.query('ROLLBACK');
      changer.release();
      await pending?.catch(() => {});
    }
    assert.equal((await pending).orderStatus, 'FULFILLED');
  });

  it('AT-FUL-10: late payment menunggu stok tanpa memegang kunci jurnal (#179)', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '10000', qty: '5', cost: '1000' });
    const { cartToken } = await setCartLine(sfCall(fx.site), { skuId: a, qty: 2 });
    const o = await placeGuestOrder(
      coCall(fx.site),
      checkoutInput(cartToken, [{ skuId: a, unitPrice: '10000', qty: 2 }], {
        shippingMethodId: fx.pickup,
      }),
    );
    const paymentId = (await q(`SELECT id FROM payments WHERE order_id = $1`, [o.orderId])).rows[0]
      .id;
    await force(`UPDATE payments SET deadline_at = now() - interval '1 minute' WHERE id = $1`, [
      paymentId,
    ]);
    await runPaymentExpiryJob(pool);
    const up = await upload(fx, o.orderToken, jpeg());

    // `holder` meniru posting stok: pool terkunci, kunci jurnal menyusul.
    const holder = await admin.connect();
    let pending;
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM inventory_balances WHERE sku_id = $1 FOR UPDATE`, [a]);
      const { rows } = await holder.query(`SELECT pg_backend_pid() AS pid`);
      pending = recordReceipt(
        staff(fx),
        receiptInput({ paymentId }, up.proofId, fx, { amount: '20000' }),
      );
      let blocked = false;
      for (let i = 0; i < 200 && !blocked; i += 1) {
        const w = await q(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))`, [
          rows[0].pid,
        ]);
        blocked = w.rowCount > 0;
        if (!blocked) await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(blocked, 'pencatatan pembayaran menunggu kunci stok');
      const counter = await holder.query(
        `SELECT 1 FROM journal_number_counters WHERE company_id = $1 FOR UPDATE NOWAIT`,
        [fx.co],
      );
      assert.ok(counter.rowCount > 0, 'counter jurnal ada, sehingga pemeriksaannya bermakna');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await pending?.catch(() => {});
    }
    const r = await pending;
    assert.equal(r.orderStatus, 'CONFIRMED');
    assert.equal(r.paymentStatus, 'PAID');
    const bal = await q(
      `SELECT quantity_reserved::float8 AS r FROM inventory_balances WHERE sku_id = $1`,
      [a],
    );
    assert.equal(bal.rows[0].r, 2);
    assert.equal(await depositBalance(o.orderId), 20000);
  });

  it('AT-FUL-10: order.cancel vs handover bersamaan — tepat satu menang', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '10000', qty: '20', cost: '1000' });
    for (let i = 0; i < 4; i += 1) {
      const o = await paidOrder(fx, [{ skuId: a, qty: 1, price: '10000' }]);
      const [f] = await allocated(fx, o.orderId);
      const res = await Promise.allSettled([
        handOver(fx, f),
        cancelOrder(staff(fx, [...PERMS, 'order.cancel@COMPANY']), {
          orderId: o.orderId,
          reason: 'Batal oleh admin',
          idempotencyKey: randomUUID(),
        }),
      ]);
      assert.equal(res.filter((x) => x.status === 'fulfilled').length, 1);
      const won = res[0].status === 'fulfilled';
      assert.equal(await orderStatus(o.orderId), won ? 'FULFILLED' : 'CANCELLED');
      assert.equal((await invoicesOf(o.orderId)).length, won ? 1 : 0);
    }
    const bal = await q(
      `SELECT quantity_reserved::float8 AS r FROM inventory_balances WHERE sku_id = $1`,
      [a],
    );
    assert.equal(bal.rows[0].r, 0);
  });

  it('AT-FUL-10: handover bersamaan — tanpa issue ganda, dua fulfillment satu order', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '3333.3333', qty: '9', cost: '1000' });
    const o = await paidOrder(fx, [{ skuId: a, qty: 3, price: '3333.3333' }], { flat: true });
    const [f] = await allocated(fx, o.orderId);
    const [origin, child] = await splitOff(fx, f, '1');
    const res = await Promise.allSettled([
      handOver(fx, origin),
      handOver(fx, origin),
      handOver(fx, child),
      handOver(fx, child),
    ]);
    const ok = res.filter((x) => x.status === 'fulfilled').map((x) => x.value);
    assert.equal(ok.length, 2);
    for (const x of res.filter((y) => y.status === 'rejected')) {
      assert.equal(x.reason.details.reason, 'STALE_FULFILLMENT', x.reason.message);
    }
    assert.equal(ok.filter((x) => x.orderStatus === 'FULFILLED').length, 1);
    const t = await traces(fx);
    assert.deepEqual([t.movements, t.invoices, t.consumed], [2, 2, 3]);
    const inv = await invoicesOf(o.orderId);
    const sum = (k) => inv.reduce((x, i) => x + Math.round(Number(i[k]) * 10000), 0);
    assert.equal(sum('net'), 99999999);
    assert.equal(sum('ship'), 150000000);
    assert.equal(sum('rounding'), 1);
    assert.equal(await depositBalance(o.orderId), 0);

    // Kunci sama bersamaan → satu posting, hasil sama.
    const b = await paidOrder(fx, [{ skuId: a, qty: 1, price: '3333.3333' }]);
    const [g] = await allocated(fx, b.orderId);
    const key = randomUUID();
    const twin = await Promise.allSettled([
      handOver(fx, g, { idempotencyKey: key }),
      handOver(fx, g, { idempotencyKey: key }),
    ]);
    assert.ok(twin.some((x) => x.status === 'fulfilled'));
    assert.equal((await invoicesOf(b.orderId)).length, 1);
  });
});

describe('S7a order.cancelLines (kontrak 11 §6)', () => {
  it('AT-FUL-08: gudang prioritas terakhir dulu, reservasi sebagian, refund, event, replay', async () => {
    const fx = await payCompany();
    const w2 = await extraWarehouse(fx);
    const a = await sku(fx, { price: '10000', stock: 0 });
    await receive(fx, a, '2', '4000');
    await receive(fx, a, '3', '5000', w2);
    await setPriority(fx, [fx.warehouse, w2]);
    const o = await paidOrder(fx, [{ skuId: a, qty: 5, price: '10000' }], { flat: true });
    const line = await orderLine(o.orderId, a);
    const rows = await fulfillmentsOf(o.orderId);
    const f1 = rows.find((f) => f.warehouse_id === fx.warehouse).id;
    const f2 = rows.find((f) => f.warehouse_id === w2).id;
    // Pecahan terbaru di w2 dikurangi lebih dulu daripada asalnya.
    const origin = await splitFulfillmentFlow(
      staff(fx, FUL),
      mut(await get(fx, f2), {
        lines: [{ fulfillmentLineId: (await get(fx, f2)).lines[0].id, qty: '1' }],
      }),
    );
    const child = origin.splitInto[0];
    const eff = async (id) => {
      const f = await get(fx, id);
      return [f.status, Number(f.lines[0].qtyEffective)];
    };

    const key = randomUUID();
    const input = {
      orderId: o.orderId,
      expectedUpdatedAt: await orderVersion(o.orderId),
      lines: [{ orderLineId: line, qty: '2' }],
      reason: 'Stok rusak',
      idempotencyKey: key,
    };
    const r = await cancelOrderLines(staff(fx, CANCEL), input);
    assert.deepEqual([r.orderStatus, r.refundAmount], ['CONFIRMED', '20000.0000']);
    assert.deepEqual(await eff(child), ['CANCELLED', 0]);
    assert.deepEqual(await eff(f2), ['PENDING', 1]);
    assert.deepEqual(await eff(f1), ['PENDING', 2]);
    assert.deepEqual(await cancelOrderLines(staff(fx, CANCEL), input), r, 'replay');
    assert.deepEqual(await refundsOf(o.orderId), [['LINE_CANCELLED', 20000]]);
    const reserved = async () =>
      (
        await q(
          `SELECT b.quantity_reserved::float8 AS pool, r.quantity_released::float8 AS released,
                  r.status
             FROM inventory_balances b JOIN inventory_reservations r
               ON r.warehouse_id = b.warehouse_id AND r.sku_id = b.sku_id
            WHERE b.sku_id = $1 ORDER BY b.warehouse_id = $2 DESC`,
          [a, fx.warehouse],
        )
      ).rows;
    assert.deepEqual(await reserved(), [
      { pool: 2, released: 0, status: 'ACTIVE' },
      { pool: 1, released: 2, status: 'ACTIVE' },
    ]);
    assert.equal(await auditCount(o.orderId, 'order.lines_cancelled'), 1);
    const ev = await q(
      `SELECT event_type, payload->'payload' AS p FROM outbox_events WHERE company_id = $1
          AND event_type IN ('order.lines_cancelled', 'refund.requested') ORDER BY event_type`,
      [fx.co],
    );
    assert.deepEqual(
      ev.rows.map((e) => [e.event_type, e.p.refundId]),
      [
        ['order.lines_cancelled', r.refundId],
        ['refund.requested', r.refundId],
      ],
    );

    const trace = await q(
      `SELECT (SELECT count(*) FROM fulfillment_events WHERE company_id = $1
                AND event_type = 'QTY_CANCELLED')::int AS qty_events,
              (SELECT json_agg(payload #>> '{payload,qty}') FROM outbox_events
                WHERE company_id = $1 AND event_type = 'inventory.reservation_released') AS released`,
      [fx.co],
    );
    assert.deepEqual(trace.rows[0], { qty_events: 2, released: ['2.000000'] });
    const seen = await getOrder(staff(fx, ['order.read@COMPANY']), { orderId: o.orderId });
    assert.deepEqual(
      seen.lines.map((l) => [l.id, l.qty, l.qtyCancelled, l.qtyOpen]),
      [[line, '5.000000', '2.000000', '3.000000']],
    );

    const stale = await rejectsCode(
      cancelOrderLines(staff(fx, CANCEL), { ...input, idempotencyKey: randomUUID() }),
      'CONFLICT',
      'versi basi',
    );
    assert.equal(stale.details.reason, 'STALE_ORDER');
    // Melintasi gudang: sisa w2 habis (reservasi CLOSED), lalu gudang utama.
    await cancelLines(fx, o.orderId, [[line, '2']]);
    assert.deepEqual(await eff(f2), ['CANCELLED', 0]);
    assert.deepEqual(await eff(f1), ['PENDING', 1]);
    assert.deepEqual(await reserved(), [
      { pool: 1, released: 1, status: 'ACTIVE' },
      { pool: 0, released: 3, status: 'CLOSED' },
    ]);
  });

  it('AT-FUL-08: seluruh qty batal bertahap → CANCELLED, refund = tagihan termasuk ongkir', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '3333.3333', qty: '9', cost: '1000' });
    const svc = await sku(fx, { price: '10.5', track: false });
    const o = await paidOrder(
      fx,
      [
        { skuId: a, qty: 3, price: '3333.3333' },
        { skuId: svc, qty: 1, price: '10.5' },
      ],
      { flat: true },
    );
    await allocated(fx, o.orderId);
    const la = await orderLine(o.orderId, a);
    const ls = await orderLine(o.orderId, svc);
    // Σ barang 10.010,4999 + ongkir 15.000 → tagihan 25.011.
    assert.equal((await cancelLines(fx, o.orderId, [[la, '1']])).refundAmount, '3334.0000');
    // Kumulatif 6.666,6666 → ceil 6.667.
    assert.equal((await cancelLines(fx, o.orderId, [[la, '1']])).refundAmount, '3333.0000');
    // Batas atas pecahan kecil: 6.666,667 → tetap 6.667, tanpa refund.
    const none = await cancelLines(fx, o.orderId, [[la, '0.000000']]).catch((e) => e);
    assert.equal(none.code, 'VALIDATION_FAILED', 'qty nol ditolak');
    const tiny = await cancelLines(fx, o.orderId, [[la, '0.000001']]);
    assert.deepEqual([tiny.refundId, tiny.refundAmount], [null, null]);
    const last = await cancelLines(fx, o.orderId, [
      [la, '0.999999'],
      [ls, '1'],
    ]);
    assert.equal(last.orderStatus, 'CANCELLED');
    const refunds = await refundsOf(o.orderId);
    assert.equal(
      refunds.reduce((x, r) => x + r[1], 0),
      25011,
    );
    assert.equal(await orderStatus(o.orderId), 'CANCELLED');
    const hist = await q(
      `SELECT reason FROM order_status_history WHERE order_id = $1 AND to_status = 'CANCELLED'`,
      [o.orderId],
    );
    assert.deepEqual(hist.rows, [{ reason: 'ALL_LINES_CANCELLED' }]);
    const ev = await q(
      `SELECT payload #>> '{payload,refundId}' AS refund FROM outbox_events
        WHERE company_id = $1 AND event_type = 'order.cancelled'`,
      [fx.co],
    );
    assert.deepEqual(ev.rows, [{ refund: last.refundId }]);
    const done = await rejectsCode(
      cancelLines(fx, o.orderId, [[la, '1']]),
      'INVALID_STATE_TRANSITION',
      'sudah batal',
    );
    assert.equal(done.details.reason, 'ORDER_NOT_CANCELLABLE');
    await rejectsCode(
      previewCancelOrderLines(staff(fx, CANCEL), {
        orderId: o.orderId,
        lines: [{ orderLineId: la, qty: '1' }],
      }),
      'INVALID_STATE_TRANSITION',
      'pratinjau order batal',
    );
    assert.deepEqual(await traces(fx), NONE);
    const bal = await q(
      `SELECT quantity_reserved::float8 AS r FROM inventory_balances WHERE sku_id = $1`,
      [a],
    );
    assert.equal(bal.rows[0].r, 0);
  });

  it('AT-FUL-08: sebagian diserahkan → sisa batal tanpa ongkir, order FULFILLED', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '10000', qty: '9', cost: '1000' });
    const o = await paidOrder(fx, [{ skuId: a, qty: 3, price: '10000' }], { flat: true });
    const [f] = await allocated(fx, o.orderId);
    const [origin] = await splitOff(fx, f, '1');
    await handOver(fx, origin);
    const line = await orderLine(o.orderId, a);
    const over = await rejectsCode(
      cancelLines(fx, o.orderId, [[line, '2']]),
      'VALIDATION_FAILED',
      'melebihi yang belum diserahkan',
    );
    assert.equal(over.details.reason, 'QTY_ALREADY_HANDED_OVER');
    const r = await cancelLines(fx, o.orderId, [[line, '1']]);
    assert.deepEqual([r.orderStatus, r.refundAmount], ['FULFILLED', '10000.0000']);
    assert.equal((await invoicesOf(o.orderId)).length, 1);
    assert.equal(await depositBalance(o.orderId), 10000, 'tinggal refund (S9)');
    const ev = await q(
      `SELECT count(*)::int AS n FROM outbox_events WHERE company_id = $1
          AND event_type = 'order.fulfilled'`,
      [fx.co],
    );
    assert.equal(ev.rows[0].n, 1);
  });

  it('AT-FUL-06/08: batal dan handover berselang, juga saat payment PARTIALLY_REFUNDED', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '1.0001', qty: '9', cost: '1000' });
    const o = await paidOrder(fx, [{ skuId: a, qty: 2, price: '1.0001' }]);
    const [f] = await allocated(fx, o.orderId);
    const line = await orderLine(o.orderId, a);
    // Σ line 2,0002; tagihan 3. Peristiwa 0,5: 0,5001 + 0,5 + 0,5001 + 0,5.
    const [origin, child] = await splitOff(fx, f, '0.5');
    await handOver(fx, child);
    assert.equal((await cancelLines(fx, o.orderId, [[line, '0.5']])).refundAmount, '1.0000');
    await force(`UPDATE payments SET status = 'PARTIALLY_REFUNDED' WHERE id = $1`, [o.paymentId]);
    const [rest, child2] = await splitOff(fx, await get(fx, origin.id), '0.5');
    await handOver(fx, child2);
    assert.equal(
      (await cancelLines(fx, o.orderId, [[line, '0.25']])).refundAmount,
      null,
      'ceil(0,75) = 1 sudah direfund',
    );
    const last = await handOver(fx, await get(fx, rest.id));
    assert.equal(last.orderStatus, 'FULFILLED');
    const inv = await invoicesOf(o.orderId);
    const net = inv.reduce((x, i) => x + Math.round(Number(i.net) * 10000), 0);
    // Nilai batal: porsi(1) − porsi(0,5) + porsi(1,75) − porsi(1,5).
    assert.equal(net, 20002 - (10001 - 5001) - (17502 - 15002));
    assert.equal(await depositBalance(o.orderId), 1, 'tinggal refund (S9)');
  });

  it('AT-FUL-08: dari PICKING, PACKED, EXCEPTION; data tidak konsisten → tanpa sisa', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '10000', qty: '30', cost: '1000' });
    const step = {
      PICKING: async (f) => startPicking(staff(fx, FUL), mut(f)),
      PACKED: async (f) => markPacked(staff(fx, FUL), mut(await step.PICKING(f))),
      EXCEPTION: async (f) =>
        markException(staff(fx, FUL), mut(await step.PICKING(f), { reason: 'Barang kurang' })),
    };
    for (const [status, go] of Object.entries(step)) {
      const o = await paidOrder(fx, [{ skuId: a, qty: 2, price: '10000' }]);
      const [f] = await allocated(fx, o.orderId);
      await go(f);
      const line = await orderLine(o.orderId, a);
      await cancelLines(fx, o.orderId, [[line, '1']]);
      assert.equal((await get(fx, f.id)).status, status);
      assert.equal((await cancelLines(fx, o.orderId, [[line, '1']])).orderStatus, 'CANCELLED');
      assert.equal((await get(fx, f.id)).status, 'CANCELLED');
    }

    const o = await paidOrder(fx, [{ skuId: a, qty: 3, price: '10000' }]);
    const line = await orderLine(o.orderId, a);
    const released = (n) =>
      force(`UPDATE inventory_reservations SET quantity_released = $2 WHERE source_id = $1`, [
        line,
        n,
      ]);
    await released(1);
    const r = await rejectsCode(cancelLines(fx, o.orderId, [[line, '1']]), 'CONFLICT', 'R');
    assert.equal(r.details.reason, 'RESERVATION_MISMATCH');
    await released(0);
    await force(`UPDATE order_lines SET qty_cancelled = 1 WHERE id = $1`, [line]);
    const m = await rejectsCode(cancelLines(fx, o.orderId, [[line, '1']]), 'CONFLICT', 'Q');
    assert.equal(m.details.reason, 'FULFILLMENT_QTY_MISMATCH');
    assert.deepEqual(await refundsOf(o.orderId), []);
    assert.equal(Number((await fulfillmentsOf(o.orderId))[0].lines[0].qty), 3);
  });

  it('AT-FUL-09 [K]: permission order.cancel, company lain, baris order lain', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '10000', qty: '9', cost: '1000' });
    const o = await paidOrder(fx, [{ skuId: a, qty: 1, price: '10000' }]);
    const p = await paidOrder(fx, [{ skuId: a, qty: 1, price: '10000' }]);
    const base = {
      orderId: o.orderId,
      expectedUpdatedAt: await orderVersion(o.orderId),
      lines: [{ orderLineId: await orderLine(o.orderId, a), qty: '1' }],
      reason: 'Stok rusak',
      idempotencyKey: randomUUID(),
    };
    await rejectsCode(cancelOrderLines(staff(fx, FUL), base), 'FORBIDDEN', 'tanpa order.cancel');
    await rejectsCode(
      previewCancelOrderLines(staff(fx, FUL), base),
      'FORBIDDEN',
      'pratinjau tanpa order.cancel',
    );
    const other = await payCompany();
    await rejectsCode(cancelOrderLines(staff(other, CANCEL), base), 'NOT_FOUND', 'company lain');
    await rejectsCode(
      previewCancelOrderLines(staff(other, CANCEL), base),
      'NOT_FOUND',
      'pratinjau company lain',
    );
    await rejectsCode(
      cancelLines(fx, o.orderId, [[await orderLine(p.orderId, a), '1']]),
      'VALIDATION_FAILED',
      'baris order lain',
    );
    assert.deepEqual(await refundsOf(o.orderId), []);
  });

  it('AT-FUL-10: cancelLines vs handOver bersamaan — tepat satu menang', async () => {
    const fx = await payCompany();
    const a = await stocked(fx, { price: '10000', qty: '20', cost: '1000' });
    for (let i = 0; i < 6; i += 1) {
      const o = await paidOrder(fx, [{ skuId: a, qty: 2, price: '10000' }]);
      const [f] = await allocated(fx, o.orderId);
      const line = await orderLine(o.orderId, a);
      const res = await Promise.allSettled([
        handOver(fx, f),
        cancelLines(fx, o.orderId, [[line, '1']]),
      ]);
      const [h, c] = res.map((x) => x.status === 'fulfilled');
      assert.notEqual(h, c, res.map((x) => x.reason?.message).join(' | '));
      if (c) assert.equal(res[0].reason.details.reason, 'STALE_FULFILLMENT');
      else assert.equal(res[1].reason.details.reason, 'STALE_ORDER');
      assert.equal(await orderStatus(o.orderId), h ? 'FULFILLED' : 'IN_FULFILLMENT');
    }
  });
});

/** Ada koneksi yang menunggu kunci milik `client`. */
async function waitBlocked(client) {
  const { rows } = await client.query(`SELECT pg_backend_pid() AS pid`);
  for (let i = 0; i < 300; i += 1) {
    const w = await q(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))`, [
      rows[0].pid,
    ]);
    if (w.rowCount > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('tidak ada yang menunggu kunci');
}

describe('S7a bacaan layar (kontrak 11 §4.1)', () => {
  it('AT-FUL-09: order terlihat lewat fulfillment gudang; invoice di daftar per order', async () => {
    const fx = await payCompany();
    const w2 = await extraWarehouse(fx);
    const a = await sku(fx, { price: '10000', stock: 0 });
    await receive(fx, a, '1', '4000');
    await receive(fx, a, '2', '5000', w2);
    const svc = await sku(fx, { price: '5000', track: false });
    await setPriority(fx, [fx.warehouse, w2]);
    // `a` dipecah ke dua gudang (gudang pertama line = default); `svc` ikut fulfillment pertama.
    const o = await paidOrder(
      fx,
      [
        { skuId: a, qty: 3, price: '10000' },
        { skuId: svc, qty: 1, price: '5000' },
      ],
      { flat: true },
    );
    await replacePriority(fx, [w2]);
    const only = await paidOrder(fx, [{ skuId: svc, qty: 1, price: '5000' }]);

    const user = async (warehouseId) => {
      const id = randomUUID();
      await q(
        `INSERT INTO users (id, email_normalized, display_name, status)
         VALUES ($1, $2, 'Op', 'ACTIVE')`,
        [id, `op-${id.slice(0, 8)}@contoh.test`],
      );
      await assignWarehouse(
        fx,
        id,
        ['order.read@WAREHOUSE', 'fulfillment.read@WAREHOUSE'],
        warehouseId,
      );
      return staff({ ...fx, userId: id }, []);
    };
    const op1 = await user(fx.warehouse);
    const op2 = await user(w2);
    const ids = async (c) => (await listOrders(c, {})).items.map((x) => x.id).sort();
    assert.deepEqual(await ids(op1), [o.orderId]);
    assert.deepEqual(await ids(op2), [o.orderId, only.orderId].sort());
    const seen1 = await getOrder(op1, { orderId: o.orderId });
    assert.deepEqual([seen1.lines.map((l) => l.skuId), seen1.hiddenLineCount], [[a, svc], 0]);
    const seen2 = await getOrder(op2, { orderId: o.orderId });
    assert.deepEqual([seen2.lines.map((l) => l.skuId), seen2.hiddenLineCount], [[a], 1]);
    assert.equal(seen2.totals, null);
    await rejectsCode(getOrder(op1, { orderId: only.orderId }), 'NOT_FOUND', 'gudang lain');

    const fs = await allocated(fx, o.orderId);
    const first = fs.find((f) => f.warehouseId === fx.warehouse);
    const r = await handOver(fx, first);
    const list = await listFulfillments(staff(fx, FUL), { orderId: o.orderId });
    assert.equal(list.items.length, 2, 'hanya order ini');
    const done = list.items.find((x) => x.id === first.id);
    assert.deepEqual(
      [done.invoiceNumber, done.invoiceTotal, done.invoiceShipping],
      [r.invoiceNumber, '30000.0000', '15000.0000'],
    );
    assert.ok(done.warehouseCode !== '' && done.warehouseName !== '');
    const other = list.items.find((x) => x.id !== first.id);
    assert.deepEqual([other.invoiceNumber, other.invoiceTotal], [null, null]);
    const thin = await listFulfillments(op1, { orderId: o.orderId });
    assert.deepEqual(
      thin.items.map((x) => [x.id, x.invoiceNumber, x.invoiceTotal, x.invoiceShipping]),
      [[first.id, r.invoiceNumber, null, null]],
    );
  });
});

describe('S7a lokasi asal handover (DEC-R1A-44)', () => {
  async function location(fx, code, id = randomUUID()) {
    await q(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
          is_default, is_system, created_by) VALUES ($1, $2, $3, $4, $5, $5, false, false, $6)`,
      [id, fx.tenantId, fx.co, fx.warehouse, code, ACTOR],
    );
    return id;
  }
  /** Saldo per lokasi, default ditulis `*`. */
  async function balances(skuId) {
    const { rows } = await q(
      `SELECT CASE WHEN l.is_default THEN '*' ELSE l.code END AS code,
              d.quantity_on_hand::float8 AS qty
         FROM inventory_balance_details d JOIN warehouse_locations l ON l.id = d.location_id
        WHERE d.sku_id = $1`,
      [skuId],
    );
    return Object.fromEntries(rows.map((r) => [r.code, r.qty]));
  }
  const ready = async (fx, a, qty) => {
    const o = await paidOrder(fx, [{ skuId: a, qty, price: '10000' }]);
    return { o, f: (await allocated(fx, o.orderId))[0] };
  };

  it('AT-FUL-11: default dulu, lalu urut kode; hanya cukup digabung → NO_SINGLE_LOCATION', async () => {
    const fx = await payCompany();
    // Id RAK-B < id RAK-A: urutan id berlawanan dengan urutan kode.
    const [low, high] = [randomUUID(), randomUUID()].sort();
    const b = await location(fx, 'RAK-B', low);
    const a1 = await location(fx, 'RAK-A', high);
    const a = await sku(fx, { price: '10000', stock: 0 });
    await receive(fx, a, '3', '1000');
    await receive(fx, a, '4', '1000', fx.warehouse, a1);
    await receive(fx, a, '5', '1000', fx.warehouse, b);

    const one = await ready(fx, a, 2);
    const key = randomUUID();
    const r1 = await handOver(fx, one.f, { idempotencyKey: key });
    assert.deepEqual(await balances(a), { '*': 1, 'RAK-A': 4, 'RAK-B': 5 });
    const two = await ready(fx, a, 4);
    await handOver(fx, two.f);
    assert.deepEqual(await balances(a), { '*': 1, 'RAK-A': 0, 'RAK-B': 5 });
    assert.deepEqual(await handOver(fx, one.f, { idempotencyKey: key }), r1, 'replay');

    const three = await ready(fx, a, 6);
    const before = await traces(fx);
    const err = await rejectsCode(handOver(fx, three.f), 'INSUFFICIENT_STOCK', 'gabungan');
    assert.equal(err.details.reason, 'NO_SINGLE_LOCATION');
    assert.deepEqual(await traces(fx), before);
    // Jalan keluar: pecah fulfillment, tiap pecahan memilih lokasinya sendiri.
    const [origin, child] = await splitOff(fx, three.f, '1');
    await handOver(fx, child);
    assert.equal((await handOver(fx, origin)).orderStatus, 'FULFILLED');
    assert.deepEqual(await balances(a), { '*': 0, 'RAK-A': 0, 'RAK-B': 0 });
  });

  it('AT-FUL-11: default didahulukan walau ada kode yang lebih awal', async () => {
    const fx = await payCompany();
    const early = await location(fx, 'AAA');
    const a = await sku(fx, { price: '10000', stock: 0 });
    await receive(fx, a, '2', '1000', fx.warehouse, early);
    await receive(fx, a, '2', '1000');
    await handOver(fx, (await ready(fx, a, 2)).f);
    assert.deepEqual(await balances(a), { '*': 0, AAA: 2 });
  });

  it('AT-FUL-11: dua handover bersamaan berebut lokasi yang sama', async () => {
    const fx = await payCompany();
    const a1 = await location(fx, 'RAK-A');
    const a = await sku(fx, { price: '10000', stock: 0 });
    await receive(fx, a, '2', '1000');
    await receive(fx, a, '2', '1000', fx.warehouse, a1);
    const x = await ready(fx, a, 2);
    const y = await ready(fx, a, 2);
    await Promise.all([handOver(fx, x.f), handOver(fx, y.f)]);
    assert.deepEqual(await balances(a), { '*': 0, 'RAK-A': 0 });
  });
});

describe('S7a kunci track_inventory (DEC-R1A-45)', () => {
  async function setTrack(fx, skuId, trackInventory) {
    const { rows } = await q(`SELECT updated_at FROM skus WHERE id = $1`, [skuId]);
    return updateSku(staff(fx, ['catalog.manage@COMPANY']), {
      skuId,
      expectedUpdatedAt: rows[0].updated_at.toISOString(),
      trackInventory,
      idempotencyKey: randomUUID(),
    });
  }
  async function place(fx, skuId) {
    const { cartToken } = await setCartLine(sfCall(fx.site), { skuId, qty: 1 });
    return placeGuestOrder(
      coCall(fx.site),
      checkoutInput(cartToken, [{ skuId, unitPrice: '7000', qty: 1 }], {
        shippingMethodId: fx.pickup,
      }),
    );
  }

  it('AT-SKU-02: ditolak selama order terbuka, boleh setelah selesai', async () => {
    const fx = await payCompany();
    const s = await sku(fx, { price: '7000', track: false });
    const o = await place(fx, s);
    for (const status of ['PLACED', 'CONFIRMED', 'IN_FULFILLMENT', 'PARTIALLY_FULFILLED']) {
      await force(`UPDATE orders SET status = $2 WHERE id = $1`, [o.orderId, status]);
      const err = await rejectsCode(setTrack(fx, s, true), 'CONFLICT', status);
      assert.equal(err.details.reason, 'SKU_IN_OPEN_ORDER');
    }
    assert.equal((await setTrack(fx, s, false)).trackInventory, false, 'tanpa perubahan');
    const moved = await stocked(fx, { price: '7000', qty: '1', cost: '1000' });
    await rejectsCode(setTrack(fx, moved, false), 'INVALID_STATE_TRANSITION', 'punya movement');
    for (const status of ['FULFILLED', 'COMPLETED', 'CANCELLED', 'EXPIRED']) {
      await force(`UPDATE orders SET status = $2 WHERE id = $1`, [o.orderId, status]);
      await setTrack(fx, s, true);
      await setTrack(fx, s, false);
    }
  });

  it('AT-SKU-02: checkout menunggu perubahan flag lalu ditolak; balapan tidak meninggalkan flag lama', async () => {
    const fx = await payCompany();
    const s = await sku(fx, { price: '7000', track: false });
    const changer = await admin.connect();
    let pending;
    try {
      await changer.query('BEGIN');
      await changer.query(`UPDATE skus SET track_inventory = true WHERE id = $1`, [s]);
      pending = place(fx, s);
      pending.catch(() => {});
      await waitBlocked(changer);
      await changer.query('COMMIT');
    } finally {
      await changer.query('ROLLBACK');
      changer.release();
    }
    await rejectsCode(pending, 'VALIDATION_FAILED', 'flag berubah');
    const n = await q(`SELECT count(*)::int AS n FROM orders WHERE company_id = $1`, [fx.co]);
    assert.equal(n.rows[0].n, 0);

    for (let i = 0; i < 8; i += 1) {
      const t = await sku(fx, { price: '7000', track: false });
      await Promise.allSettled([place(fx, t), setTrack(fx, t, true)]);
      const bad = await q(
        `SELECT 1 FROM order_lines l JOIN skus k ON k.id = l.sku_id
          WHERE l.sku_id = $1 AND l.track_inventory <> k.track_inventory`,
        [t],
      );
      assert.equal(bad.rowCount, 0);
    }
  });

  it('AT-SKU-02: late payment dengan flag yang sudah berubah → refund, order tetap EXPIRED', async () => {
    const fx = await payCompany();
    const s = await sku(fx, { price: '7000', track: false });
    const o = await place(fx, s);
    const paymentId = (await q(`SELECT id FROM payments WHERE order_id = $1`, [o.orderId])).rows[0]
      .id;
    await force(`UPDATE payments SET deadline_at = now() - interval '1 minute' WHERE id = $1`, [
      paymentId,
    ]);
    await runPaymentExpiryJob(pool);
    await setTrack(fx, s, true);
    const up = await upload(fx, o.orderToken, jpeg());
    const r = await recordReceipt(
      staff(fx),
      receiptInput({ paymentId }, up.proofId, fx, { amount: '7000' }),
    );
    assert.equal(r.orderStatus, 'EXPIRED');
    assert.deepEqual(await refundsOf(o.orderId), [['LATE_PAYMENT_UNRESERVABLE', 7000]]);
  });
});
