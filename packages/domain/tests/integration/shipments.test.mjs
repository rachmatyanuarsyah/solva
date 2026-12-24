/**
 * R1a S7b — shipment, alamat untuk gudang, titipan ongkir COLLECTED (kontrak
 * docs/contracts/r1a/11-kontrak-fulfillment.md §8.1–§8.3, §8.5, §8.7; DEC-R1A-46..50).
 *
 *   AT-SHP-01  book hanya untuk fulfillment HANDED_OVER order FLAT_RATE; satu shipment aktif,
 *              juga saat bersamaan [K]; resi wajib kecuali SELF; resi ganda butuh konfirmasi.
 *   AT-SHP-02  Status salah, alasan wajib, versi basi, replay (penjaga DB: 0023_shipments.test).
 *   AT-SHP-03  FAILED → pengganti; FAILED → RETURN_TO_SENDER hanya shipment terakhir; tanpa
 *              movement, invoice, jurnal.
 *   AT-SHP-06  shipment.recipient: gudang, rentang waktu, audit, tidak tersimpan di tempat lain.
 *   AT-SHP-07  COLLECTED = baris P-01 (tunggal, bertahap, late payment); ongkir 0 tanpa entri;
 *              backfill aman diulang.
 *   AT-SHP-09  Permission dan scope gudang; respons tanpa data customer.
 *
 * Data sintetis. Prasyarat: migration 0001…0023, role app_rw.
 */
/* global process, Buffer, URL */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  STRICT_POLICY_GATE,
  allocateFulfillment,
  bookShipment,
  cancelShipment,
  configurePolicyGate,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  getFulfillment,
  getOrder,
  listFulfillments,
  getShipment,
  getShipmentRecipient,
  handOverFulfillment,
  listShipments,
  markShipmentDelivered,
  markShipmentFailed,
  markShipmentReturned,
  placeGuestOrder,
  recordReceipt,
  runPaymentExpiryJob,
  seedRegistry,
  setCartLine,
  splitFulfillmentFlow,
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

const mut = (f, over = {}) => ({
  fulfillmentId: f.id,
  expectedUpdatedAt: f.updatedAt,
  idempotencyKey: randomUUID(),
  ...over,
});

const SHP = [
  ...FUL,
  'shipment.book@COMPANY',
  'shipment.markDelivered@COMPANY',
  'customer.read@COMPANY',
];
const ship = (fx, perms = SHP) => staff(fx, perms);

/** Order FLAT_RATE (default) berisi SKU tanpa stok, semua fulfillment sudah diserahkan. */
async function shippedOrder(fx, { flat = true, qty = 2, split = false, handOver = true } = {}) {
  fx.sku ??= await sku(fx, { price: '25000', track: false });
  const o = await paidOrder(fx, [{ skuId: fx.sku, qty, price: '25000' }], { flat });
  const [row] = await fulfillmentsOf(o.orderId);
  let f = await getFulfillment(ship(fx), { fulfillmentId: row.id });
  const all = [];
  if (split) {
    f = await splitFulfillmentFlow(
      ship(fx),
      mut(f, { lines: [{ fulfillmentLineId: f.lines[0].id, qty: '1' }] }),
    );
    all.push(await getFulfillment(ship(fx), { fulfillmentId: f.splitInto[0] }));
  }
  all.unshift(f);
  if (handOver) {
    for (const x of all) {
      await handOverFulfillment(ship(fx), mut(await allocateFulfillment(ship(fx), mut(x))));
    }
  }
  return { ...o, fulfillmentIds: all.map((x) => x.id) };
}

let resi = 0;
const bookInput = (fulfillmentId, over = {}) => ({
  fulfillmentId,
  courierCode: 'JNE',
  trackingNumber: `JNE${String(++resi).padStart(8, '0')}`,
  idempotencyKey: randomUUID(),
  ...over,
});
const book = (fx, id, over, perms) => bookShipment(ship(fx, perms), bookInput(id, over));
const smut = (s, over = {}) => ({
  shipmentId: s.id,
  expectedUpdatedAt: s.updatedAt,
  idempotencyKey: randomUUID(),
  ...over,
});
const REASON = { reason: 'Alamat tidak ditemukan' };

const reasonOf = async (promise, code, reason, label) => {
  const e = await rejectsCode(promise, code, label);
  assert.equal(e.details?.reason, reason, label);
  return e;
};

const eventsOf = async (shipmentId) =>
  (
    await q(
      `SELECT event_type AS event_name, payload -> 'payload' AS payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY recorded_at, id`,
      [shipmentId],
    )
  ).rows;

/** Jumlah dokumen stok/akuntansi company: shipment tidak boleh menambahnya. */
const postings = async (fx) =>
  (
    await q(
      `SELECT (SELECT count(*) FROM inventory_movements WHERE company_id = $1)::int AS movements,
              (SELECT count(*) FROM sales_invoices WHERE company_id = $1)::int AS invoices,
              (SELECT count(*) FROM journal_entries WHERE company_id = $1)::int AS journals,
              (SELECT count(*) FROM refunds WHERE company_id = $1)::int AS refunds`,
      [fx.co],
    )
  ).rows[0];

describe('S7b shipment', () => {
  let fx;
  before(async () => {
    fx = await payCompany();
  });

  it('AT-SHP-01: book mencatat kurir dan resi; pickup, belum diserahkan, dan input salah ditolak', async () => {
    const o = await shippedOrder(fx);
    const [fid] = o.fulfillmentIds;
    const input = bookInput(fid, { trackingNumber: ' jne-0001/A ' });
    const s = await bookShipment(ship(fx), input);
    assert.equal(s.status, 'BOOKED');
    assert.equal(s.courier, 'JNE');
    assert.equal(s.trackingNumber, 'jne-0001/A');
    assert.equal(s.isCurrent, true);
    assert.deepEqual(
      s.history.map((h) => [h.fromStatus, h.toStatus, h.actorType]),
      [[null, 'BOOKED', 'USER']],
    );
    assert.equal(s.lines[0].qty, '2.000000');
    // Replay: hasil sama, tanpa shipment/event kedua.
    assert.equal((await bookShipment(ship(fx), input)).id, s.id);
    assert.deepEqual(
      (await eventsOf(s.id)).map((e) => [e.event_name, e.payload]),
      [['shipment.booked', { shipmentId: s.id, orderId: o.orderId, fulfillmentId: fid }]],
    );
    await reasonOf(book(fx, fid), 'CONFLICT', 'SHIPMENT_EXISTS', 'resi aktif kedua');

    const pickup = await shippedOrder(fx, { flat: false });
    await reasonOf(
      book(fx, pickup.fulfillmentIds[0]),
      'VALIDATION_FAILED',
      'SHIPMENT_NOT_APPLICABLE',
      'pickup',
    );
    const waiting = await shippedOrder(fx, { handOver: false });
    await reasonOf(
      book(fx, waiting.fulfillmentIds[0]),
      'INVALID_STATE_TRANSITION',
      'FULFILLMENT_STATE',
      'belum diserahkan',
    );

    const p = await shippedOrder(fx);
    const [pid] = p.fulfillmentIds;
    for (const [label, over] of [
      ['tanpa resi', { trackingNumber: null }],
      ['resi pendek', { trackingNumber: 'AB' }],
      ['karakter asing', { trackingNumber: 'AB<b>12' }],
      ['kurir asing', { courierCode: 'DHL' }],
      ['kunci prototype', { courierCode: 'constructor' }],
      ['OTHER tanpa nama', { courierCode: 'OTHER' }],
      ['nama untuk JNE', { courierName: 'Kurir X' }],
      ['resi bukan string', { trackingNumber: 1234567 }],
      ['nama berbaris', { courierCode: 'OTHER', courierName: 'Kargo\nhttp://contoh' }],
      ['nama NUL', { courierCode: 'OTHER', courierName: 'Kar\u0000go' }],
    ]) {
      await rejectsCode(book(fx, pid, over), 'VALIDATION_FAILED', label);
    }
    const self = await book(fx, pid, { courierCode: 'SELF', trackingNumber: undefined });
    assert.equal(self.trackingNumber, null);
    assert.equal(self.courier, 'Diantar toko');
    const other = await shippedOrder(fx);
    assert.equal(
      (
        await book(fx, other.fulfillmentIds[0], {
          courierCode: 'OTHER',
          courierName: ' Kargo Jaya ',
        })
      ).courier,
      'Kargo Jaya',
    );
  });

  it('AT-SHP-01: dua book bersamaan → satu shipment aktif [K]', async () => {
    const o = await shippedOrder(fx);
    const [fid] = o.fulfillmentIds;
    const out = await Promise.allSettled([book(fx, fid), book(fx, fid), book(fx, fid)]);
    assert.equal(out.filter((r) => r.status === 'fulfilled').length, 1);
    for (const r of out.filter((x) => x.status === 'rejected')) {
      assert.equal(r.reason.details?.reason, 'SHIPMENT_EXISTS');
    }
    const { rows } = await q(`SELECT count(*)::int AS n FROM shipments WHERE fulfillment_id = $1`, [
      fid,
    ]);
    assert.equal(rows[0].n, 1);
  });

  it('AT-SHP-01: resi ganda ditolak dengan nomor order, lalu boleh dengan konfirmasi', async () => {
    const o = await shippedOrder(fx, { split: true });
    const [a, b] = o.fulfillmentIds;
    const trackingNumber = `DUP${randomUUID().slice(0, 8)}`;
    const first = await book(fx, a, { trackingNumber });
    const e = await reasonOf(
      book(fx, b, { trackingNumber: trackingNumber.toLowerCase() }),
      'VALIDATION_FAILED',
      'DUPLICATE_TRACKING',
      'resi sama, huruf beda',
    );
    assert.deepEqual(e.details.orderNumbers, [first.orderNumber]);
    // Kurir lain dengan nomor sama bukan duplikat.
    const c = await shippedOrder(fx);
    await book(fx, c.fulfillmentIds[0], { trackingNumber, courierCode: 'JNT' });
    const second = await book(fx, b, { trackingNumber, confirmDuplicate: true });
    assert.equal(second.status, 'BOOKED');
    // Shipment CANCELLED tidak dihitung.
    await cancelShipment(ship(fx), smut(first, REASON));
    await cancelShipment(ship(fx), smut(second, REASON));
    assert.equal((await book(fx, a, { trackingNumber })).status, 'BOOKED');
  });

  it('AT-SHP-02: markDelivered, tanggal, versi basi, replay, dan status terminal', async () => {
    const o = await shippedOrder(fx);
    const s = await book(fx, o.fulfillmentIds[0]);
    // Diserahkan 3 hari lalu, resi baru dicatat hari ini: sampai kemarin tetap sah.
    await force(
      `UPDATE fulfillments SET handed_over_at = now() - interval '3 days' WHERE id = $1`,
      [o.fulfillmentIds[0]],
    );
    const day = async (n) =>
      (
        await q(
          `SELECT to_char((now() AT TIME ZONE timezone)::date + $2::int, 'YYYY-MM-DD') AS d
             FROM companies WHERE id = $1`,
          [fx.co, n],
        )
      ).rows[0].d;
    for (const deliveredOn of [await day(1), await day(-4), '2026-02-30', '', undefined]) {
      await rejectsCode(
        markShipmentDelivered(ship(fx), smut(s, { deliveredOn })),
        'VALIDATION_FAILED',
        `tanggal ${deliveredOn}`,
      );
    }
    await reasonOf(
      markShipmentDelivered(
        ship(fx),
        smut(s, { deliveredOn: await day(0), expectedUpdatedAt: '2020-01-01T00:00:00Z' }),
      ),
      'CONFLICT',
      'STALE_SHIPMENT',
      'versi basi',
    );
    const input = smut(s, { deliveredOn: await day(-1) });
    const d = await markShipmentDelivered(ship(fx), input);
    assert.equal(d.status, 'DELIVERED');
    assert.equal(d.deliveryBasis, 'ACTUAL');
    assert.equal(d.deliveredOn, await day(-1));
    assert.equal((await markShipmentDelivered(ship(fx), input)).updatedAt, d.updatedAt);
    const events = await eventsOf(s.id);
    assert.deepEqual(
      events.map((e) => e.event_name),
      ['shipment.booked', 'shipment.status_changed'],
    );
    assert.deepEqual(events[1].payload, {
      shipmentId: s.id,
      orderId: o.orderId,
      from: 'BOOKED',
      to: 'DELIVERED',
      deliveryBasis: 'ACTUAL',
    });
    for (const [label, fn] of [
      ['failed', () => markShipmentFailed(ship(fx), smut(d, REASON))],
      ['returned', () => markShipmentReturned(ship(fx), smut(d, REASON))],
      ['cancel', () => cancelShipment(ship(fx), smut(d, REASON))],
    ]) {
      await reasonOf(fn(), 'INVALID_STATE_TRANSITION', 'SHIPMENT_STATE', `ACTUAL → ${label}`);
    }
    await reasonOf(
      book(fx, o.fulfillmentIds[0]),
      'CONFLICT',
      'SHIPMENT_EXISTS',
      'terkirim tidak dikirim ulang',
    );
  });

  it('AT-SHP-03: FAILED → pengganti; RETURN_TO_SENDER hanya shipment terakhir; tanpa posting', async () => {
    const o = await shippedOrder(fx);
    const [fid] = o.fulfillmentIds;
    const before = await postings(fx);
    const a = await book(fx, fid);
    await rejectsCode(
      markShipmentFailed(ship(fx), smut(a, { reason: 'x' })),
      'VALIDATION_FAILED',
      'alasan pendek',
    );
    await rejectsCode(
      markShipmentFailed(ship(fx), smut(a, { reason: 'gagal\u0000 antar' })),
      'VALIDATION_FAILED',
      'alasan NUL',
    );
    const aFailed = await markShipmentFailed(ship(fx), smut(a, REASON));
    assert.equal(aFailed.statusReason, REASON.reason);
    const b = await book(fx, fid);
    assert.equal((await getShipment(ship(fx), { shipmentId: a.id })).isCurrent, false);
    await reasonOf(
      markShipmentReturned(ship(fx), smut(aFailed, REASON)),
      'INVALID_STATE_TRANSITION',
      'SHIPMENT_STATE',
      'pengganti aktif',
    );
    const bFailed = await markShipmentFailed(ship(fx), smut(b, REASON));
    await reasonOf(
      markShipmentReturned(ship(fx), smut(aFailed, REASON)),
      'INVALID_STATE_TRANSITION',
      'SHIPMENT_STATE',
      'pengganti FAILED tetap yang terakhir',
    );
    // Pengganti yang dibatalkan tidak dihitung: B kembali menjadi yang terakhir.
    const c = await book(fx, fid);
    await cancelShipment(ship(fx), smut(c, REASON));
    const bBack = await markShipmentReturned(ship(fx), smut(bFailed, REASON));
    assert.equal(bBack.status, 'RETURN_TO_SENDER');
    assert.equal(bBack.isCurrent, true, 'shipment berlaku = yang menempati slot');
    assert.equal(bBack.others.length, 2);
    await reasonOf(book(fx, fid), 'CONFLICT', 'SHIPMENT_EXISTS', 'kembali ke pengirim terminal');
    const list = await listShipments(ship(fx), { orderId: o.orderId });
    assert.equal(list.items[0].shipment.id, b.id);
    assert.deepEqual(await postings(fx), before);
    const { rows } = await q(`SELECT status FROM orders WHERE id = $1`, [o.orderId]);
    assert.equal(rows[0].status, 'FULFILLED');
  });

  it('AT-SHP-03: DELIVERED ASSUMED dapat dikoreksi, juga setelah order COMPLETED', async () => {
    const o = await shippedOrder(fx);
    const s = await book(fx, o.fulfillmentIds[0]);
    await q(
      `UPDATE shipments SET status = 'DELIVERED', delivery_basis = 'ASSUMED',
          delivered_on = current_date, updated_at = now() WHERE id = $1`,
      [s.id],
    );
    await q(`UPDATE orders SET status = 'COMPLETED' WHERE id = $1`, [o.orderId]);
    const now = await getShipment(ship(fx), { shipmentId: s.id });
    const failed = await markShipmentFailed(ship(fx), smut(now, REASON));
    assert.equal(failed.deliveryBasis, null);
    assert.equal(failed.deliveredOn, null);
    assert.equal(failed.orderStatus, 'COMPLETED');
    assert.equal((await book(fx, o.fulfillmentIds[0])).status, 'BOOKED');
  });

  it('list: perlu resi, status, nomor order, kursor; pickup tidak muncul', async () => {
    const own = await payCompany();
    const a = await shippedOrder(own);
    const b = await shippedOrder(own);
    const c = await shippedOrder(own);
    await shippedOrder(own, { flat: false });
    const booked = await book(own, b.fulfillmentIds[0]);
    const failed = await book(own, c.fulfillmentIds[0]);
    await markShipmentFailed(ship(own), smut(failed, REASON));
    const ids = async (input) =>
      (await listShipments(ship(own), input)).items.map((i) => i.orderId);
    assert.deepEqual(await ids({}), [c.orderId, b.orderId, a.orderId]);
    assert.deepEqual(await ids({ needsTracking: true }), [c.orderId, a.orderId]);
    assert.deepEqual(await ids({ status: 'BOOKED' }), [b.orderId]);
    assert.deepEqual(await ids({ status: 'FAILED' }), [c.orderId]);
    assert.deepEqual(await ids({ orderNumber: booked.orderNumber }), [b.orderId]);
    assert.deepEqual(await ids({ cursor: null, warehouseId: null, orderId: null }), await ids({}));
    assert.deepEqual(
      (await listFulfillments(ship(own), { cursor: null, warehouseId: null, orderId: null })).items
        .length,
      4,
    );
    // Pengganti yang dibatalkan setelah FAILED menjadi shipment berlaku.
    const retry = await book(own, c.fulfillmentIds[0]);
    assert.deepEqual(await ids({ status: 'FAILED' }), []);
    assert.deepEqual(await ids({ status: 'BOOKED' }), [c.orderId, b.orderId]);
    await cancelShipment(ship(own), smut(retry, REASON));
    assert.deepEqual(await ids({ status: 'CANCELLED' }), [c.orderId]);
    assert.deepEqual(await ids({ status: 'FAILED' }), []);
    const p1 = await listShipments(ship(own), { limit: 2 });
    assert.equal(p1.items.length, 2);
    assert.deepEqual(await ids({ limit: 2, cursor: p1.nextCursor }), [a.orderId]);
    await rejectsCode(listShipments(ship(own), { status: 'X' }), 'VALIDATION_FAILED', 'status');
    // Metode kirim yang kemudian dinonaktifkan tidak menyembunyikan order lama.
    await q(`UPDATE shipping_methods SET status = 'INACTIVE' WHERE id = $1`, [own.flat]);
    assert.equal((await ids({})).length, 3);
  });

  it('AT-SHP-06/09: scope gudang, alamat hanya selama proses, audit, tidak tersimpan', async () => {
    const own = await payCompany();
    const other = await extraWarehouse(own);
    const op = randomUUID();
    const op2 = randomUUID();
    for (const [u, w] of [
      [op, own.warehouse],
      [op2, other],
    ]) {
      await q(
        `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Op', 'ACTIVE')`,
        [u, `op-${u.slice(0, 8)}@contoh.test`],
      );
      await assignWarehouse(
        own,
        u,
        [
          'fulfillment.read@WAREHOUSE',
          'shipment.book@WAREHOUSE',
          'shipment.markDelivered@WAREHOUSE',
        ],
        w,
      );
    }
    const as = (userId) => staff({ ...own, userId }, []);
    const o = await shippedOrder(own, { handOver: false });
    const [fid] = o.fulfillmentIds;
    const recipient = (call) => getShipmentRecipient(call, { fulfillmentId: fid });
    await reasonOf(
      recipient(as(op)),
      'INVALID_STATE_TRANSITION',
      'RECIPIENT_NOT_AVAILABLE',
      'PENDING',
    );
    const f = await getFulfillment(ship(own), { fulfillmentId: fid });
    const al = await allocateFulfillment(ship(own), mut(f));
    const r = await recipient(as(op));
    assert.equal(r.recipientName, ADDRESS.recipientName);
    assert.equal(r.line1, ADDRESS.line1);
    assert.equal(r.postalCode, ADDRESS.postalCode);
    assert.equal('email' in r, false);
    await rejectsCode(recipient(as(op2)), 'NOT_FOUND', 'gudang lain');
    await rejectsCode(recipient(staff(own, FUL)), 'FORBIDDEN', 'tanpa shipment.book');
    await rejectsCode(
      recipient(staff(own, ['shipment.book@COMPANY'])),
      'FORBIDDEN',
      'scope company tanpa customer.read',
    );
    await recipient(ship(own));
    // order.get tanpa customer.read tetap hanya kota dan provinsi (`09` §3.2).
    const masked = await getOrder(staff(own, ['order.read@COMPANY']), { orderId: o.orderId });
    assert.equal(JSON.stringify(masked).includes(ADDRESS.line1), false);
    assert.equal(masked.address.city, ADDRESS.city);
    const viewed = (
      await q(
        `SELECT actor_id, after_snapshot FROM audit_logs
          WHERE resource_id = $1 AND action = 'shipment.recipient_viewed' ORDER BY created_at`,
        [fid],
      )
    ).rows;
    assert.deepEqual(
      viewed.map((v) => v.actor_id),
      [op, own.userId],
      'satu audit per panggilan yang berhasil',
    );
    assert.deepEqual(viewed[0].after_snapshot, { fulfillmentId: fid, orderId: o.orderId });

    await handOverFulfillment(ship(own), mut(al));
    const s = await bookShipment(as(op), bookInput(fid));
    await rejectsCode(bookShipment(as(op2), bookInput(fid)), 'NOT_FOUND', 'book gudang lain');
    await rejectsCode(getShipment(as(op2), { shipmentId: s.id }), 'NOT_FOUND', 'get gudang lain');
    await rejectsCode(
      markShipmentFailed(as(op2), smut(s, REASON)),
      'NOT_FOUND',
      'mutation gudang lain',
    );
    assert.equal((await listShipments(as(op2), {})).items.length, 0);
    const listed = await listShipments(as(op), {});
    assert.equal(listed.items.length, 1);
    for (const body of [listed, await getShipment(as(op), { shipmentId: s.id })]) {
      const text = JSON.stringify(body);
      for (const secret of [ADDRESS.recipientName, ADDRESS.line1, '81234567890', '@contoh']) {
        assert.equal(text.includes(secret), false, `respons memuat ${secret}`);
      }
    }
    await rejectsCode(
      markShipmentFailed(staff(own, ['shipment.book@COMPANY']), smut(s, REASON)),
      'FORBIDDEN',
      'markFailed butuh shipment.markDelivered',
    );
    assert.equal((await recipient(as(op))).city, ADDRESS.city, 'BOOKED masih tersedia');
    const failed = await markShipmentFailed(as(op), smut(s, REASON));
    assert.equal((await recipient(as(op))).city, ADDRESS.city, 'FAILED tersedia untuk kirim ulang');
    await markShipmentReturned(as(op), smut(failed, REASON));
    await reasonOf(
      recipient(as(op)),
      'INVALID_STATE_TRANSITION',
      'RECIPIENT_NOT_AVAILABLE',
      'kembali ke pengirim',
    );
    // Alamat dan alasan bebas tidak tersimpan di tempat lain (`11` §8.5).
    const { rows } = await q(
      `SELECT 'idem' AS t FROM idempotency_records WHERE tenant_id = $1 AND response_body::text LIKE $2
       UNION ALL SELECT 'audit' FROM audit_logs WHERE tenant_id = $1
         AND concat(before_snapshot::text, after_snapshot::text) LIKE ANY(ARRAY[$2, $3])
       UNION ALL SELECT 'outbox' FROM outbox_events WHERE tenant_id = $1
         AND payload::text LIKE ANY(ARRAY[$2, $3])`,
      [own.tenantId, `%${ADDRESS.line1}%`, `%${REASON.reason}%`],
    );
    assert.deepEqual(rows, []);
  });

  it('AT-SHP-09: resi ganda tidak membocorkan nomor order gudang lain; company lain tidak terlihat', async () => {
    const own = await payCompany();
    const other = await extraWarehouse(own);
    const op = randomUUID();
    await q(
      `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Op', 'ACTIVE')`,
      [op, `op-${op.slice(0, 8)}@contoh.test`],
    );
    await assignWarehouse(own, op, ['shipment.book@WAREHOUSE'], other);
    const a = await shippedOrder(own);
    await setPriority(own, [other]);
    const b = await shippedOrder(own);
    const trackingNumber = 'LINTAS-0001';
    const s = await book(own, a.fulfillmentIds[0], { trackingNumber });
    const e = await reasonOf(
      bookShipment(
        staff({ ...own, userId: op }, []),
        bookInput(b.fulfillmentIds[0], { trackingNumber }),
      ),
      'VALIDATION_FAILED',
      'DUPLICATE_TRACKING',
      'resi gudang lain',
    );
    assert.deepEqual(e.details.orderNumbers, []);
    await rejectsCode(getShipment(ship(fx), { shipmentId: s.id }), 'NOT_FOUND', 'company lain');
  });
});

describe('AT-SHP-07: titipan ongkir COLLECTED', () => {
  const entries = async (orderId) =>
    (
      await q(
        `SELECT source_id, amount::float8 AS amount FROM shipping_pass_through_entries
          WHERE order_id = $1 AND entry_type = 'COLLECTED' ORDER BY created_at, source_id`,
        [orderId],
      )
    ).rows;
  const gl = async (orderId) =>
    (
      await q(
        `SELECT r.id AS source_id, l.credit::float8 AS amount
           FROM payment_receipts r JOIN payments p ON p.id = r.payment_id
           JOIN journal_lines l ON l.journal_entry_id = r.journal_entry_id
            AND l.posting_purpose_line = 'SHIPPING_PASS_THROUGH'
          WHERE p.order_id = $1 ORDER BY r.recorded_at, r.id`,
        [orderId],
      )
    ).rows;

  it('sama dengan baris P-01 untuk receipt tunggal, bertahap, dan late payment; pickup tanpa entri', async () => {
    const fx = await payCompany();
    const s = await sku(fx, { price: '25000', track: false });
    const line = [{ skuId: s, qty: 1, price: '25000' }];
    for (const opts of [
      { flat: true },
      { flat: true, receipts: [10000, 12345, 17655] },
      { flat: true, late: true },
    ]) {
      const o = await paidOrder(fx, line, opts);
      const got = await entries(o.orderId);
      assert.deepEqual(got, await gl(o.orderId), JSON.stringify(opts));
      assert.equal(
        got.reduce((a, r) => a + r.amount, 0),
        15000,
      );
    }
    const pickup = await paidOrder(fx, line);
    assert.deepEqual(await entries(pickup.orderId), []);

    // Backfill migration 0023 mengembalikan entri yang sama dan aman diulang.
    const all = async () =>
      (
        await q(
          `SELECT order_id, source_id, amount::text FROM shipping_pass_through_entries
            WHERE company_id = $1 ORDER BY source_id`,
          [fx.co],
        )
      ).rows;
    const want = await all();
    assert.equal(want.length, 5);
    const statement = (path) =>
      /INSERT INTO shipping_pass_through_entries[\s\S]*?DO NOTHING;/.exec(
        readFileSync(new URL(`../../../db/${path}`, import.meta.url), 'utf8'),
      )[0];
    const backfill = statement('scripts/backfill-shipping-collected.sql');
    assert.equal(backfill, statement('migrations/0023_shipments.sql'));
    await force(`DELETE FROM shipping_pass_through_entries WHERE company_id = $1`, [fx.co]);
    await q(backfill);
    await q(backfill);
    assert.deepEqual(await all(), want);
  });
});
