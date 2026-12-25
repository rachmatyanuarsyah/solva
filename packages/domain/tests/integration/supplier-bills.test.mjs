/**
 * R1a S8b — tagihan kurir, titipan ongkir, dan pembayaran supplier (kontrak
 * docs/contracts/r1a/13-kontrak-purchasing.md §6–§8; FR-079, FR-080, FR-101, DEC-R1A-65..76).
 *
 *   AT-BIL-02 [K]  Lampiran C.3: 18.000 (4a, 4b, 5) dan 23.000.
 *   AT-BIL-03      Pembagian titipan: dua paket, kirim ulang, SELF, CANCELLED, koreksi, retur, draf.
 *   AT-BIL-04      Penutupan: syarat, tanda "tidak akan ditagih", job berulang, aktor SYSTEM.
 *   AT-BIL-05      Void: P-09, titipan, penutupan, bill pengganti.
 *   AT-BIL-06 [K]  Pembayaran parsial, kelebihan, bersamaan, pembalikan, replay.
 *   AT-BIL-07 [K]  Σ titipan dan utang terbuka = GL setelah urutan acak.
 *   AT-BIL-08      Konkurensi tanpa deadlock; bill 200 order.
 *
 * Data sintetis. Prasyarat: migration 0001…0026, role app_rw.
 */
/* global process, Buffer, performance */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  STRICT_POLICY_GATE,
  allocateFulfillment,
  approveRefund,
  bookShipment,
  cancelOrder,
  cancelOrderLines,
  cancelShipment,
  configurePolicyGate,
  createSupplier,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  exportOpenPassThrough,
  exportOpenPayables,
  getFulfillment,
  getOrder,
  getRefund,
  getSupplierBill,
  handOverFulfillment,
  listSupplierBills,
  lockMappingKeyForChange,
  markShipmentDelivered,
  markShipmentFailed,
  markShipmentReturned,
  matchBillShipments,
  openPassThroughReport,
  openPayablesReport,
  placeGuestOrder,
  postInventory,
  postSupplierBill,
  previewSupplierBill,
  recordReceipt,
  recordSupplierPayment,
  reverseSupplierPayment,
  runPassThroughClosureJob,
  runPaymentExpiryJob,
  saveSupplierBillDraft,
  seedRegistry,
  setCartLine,
  setRefundDestination,
  setSupplierBankAccount,
  splitFulfillmentFlow,
  updateSupplier,
  uploadGuestProof,
  voidSupplierBill,
  waiveBilling,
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
async function paidOrder(
  fx,
  lines,
  { flat = false, receipts = null, late = false, soldOut = null } = {},
) {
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
        ...(flat ? { shippingAmount: String(fx.fee), extra: { address: ADDRESS } } : {}),
      },
    ),
  );
  const paymentId = (await q(`SELECT id FROM payments WHERE order_id = $1`, [res.orderId])).rows[0]
    .id;
  const o = { ...res, paymentId };
  // Tagihan dibulatkan ke atas ke rupiah penuh (DEC-R1A-33).
  const total = Math.ceil(
    Number(lines.reduce((a, l) => a + Number(l.price) * l.qty, flat ? fx.fee : 0).toFixed(4)),
  );
  if (late) {
    await force(`UPDATE payments SET deadline_at = now() - interval '1 minute' WHERE id = $1`, [
      paymentId,
    ]);
    await runPaymentExpiryJob(pool);
    await soldOut?.();
  }
  let r;
  for (const amount of receipts ?? [total]) {
    const up = await upload(fx, res.orderToken, jpeg());
    r = await recordReceipt(staff(fx), receiptInput(o, up.proofId, fx, { amount: String(amount) }));
  }
  assert.equal(r.orderStatus, soldOut === null ? 'CONFIRMED' : 'EXPIRED');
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
async function shippedOrder(
  fx,
  { flat = true, qty = 2, split = false, handOver = true, price = '25000' } = {},
) {
  const o = await paidOrder(fx, [{ skuId: fx.sku, qty, price }], { flat });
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

const COURIER_PERMS = [
  'purchasing.read@COMPANY',
  'purchasing.bill.manage@COMPANY',
  'purchasing.payment.record@COMPANY',
  'accounting.export.create@COMPANY',
];
const fin = (fx, perms = COURIER_PERMS) => staff(fx, perms);
const key = () => randomUUID();
const TODAY = () => new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);

async function billingCompany(fee = 20000) {
  const fx = await payCompany();
  fx.fee = fee;
  await q(`UPDATE shipping_methods SET flat_fee = $2 WHERE id = $1`, [fx.flat, fee]);
  fx.sku = await sku(fx, { price: '25000', track: false });
  fx.courier = (
    await createSupplier(fin(fx), {
      supplierType: 'COURIER',
      name: 'JNE Uji',
      paymentTermDays: 14,
      idempotencyKey: key(),
    })
  ).supplierId;
  return fx;
}

/** Order FLAT_RATE diserahkan dan semua paketnya berresi. */
async function shipped(fx, opts = {}) {
  const o = await shippedOrder(fx, opts);
  const shipments = [];
  for (const id of o.fulfillmentIds) shipments.push(await book(fx, id));
  return { ...o, shipments, s: shipments[0] };
}

let billSeq = 0;
const L = (s, amount, chargeKind = 'MAIN') => ({
  shipmentId: typeof s === 'string' ? s : s.id,
  chargeKind,
  amount: String(amount),
});
const draft = (fx, lines, over = {}) =>
  saveSupplierBillDraft(fin(fx), {
    supplierId: fx.courier,
    billNumber: `INV-${String(++billSeq)}`,
    billDate: TODAY(),
    total: String(lines.reduce((a, l) => a + Number(l.amount), 0)),
    lines,
    idempotencyKey: key(),
    ...over,
  });
const act = (b, over = {}) => ({
  supplierBillId: b.supplierBillId,
  expectedUpdatedAt: b.updatedAt,
  idempotencyKey: key(),
  ...over,
});
const post = (fx, b, over) => postSupplierBill(fin(fx), act(b, over));
const bill = async (fx, lines, over) => post(fx, await draft(fx, lines, over));
const voidBill = (fx, b, over = {}) =>
  voidSupplierBill(fin(fx), act(b, { reason: 'salah input', ...over }));
const getBill = (fx, b) => getSupplierBill(fin(fx), { supplierBillId: b.supplierBillId });
const pay = (fx, b, amount, over = {}) =>
  recordSupplierPayment(
    fin(fx),
    act(b, {
      cashBankAccountId: fx.bank,
      paidOn: TODAY(),
      amount: String(amount),
      reference: 'TRF-1',
      ...over,
    }),
  );
async function reversePayment(fx, paymentId, over = {}) {
  const { rows } = await q(`SELECT updated_at FROM supplier_payments WHERE id = $1`, [paymentId]);
  return reverseSupplierPayment(fin(fx), {
    supplierPaymentId: paymentId,
    expectedUpdatedAt: rows[0].updated_at.toISOString(),
    reason: 'transfer kembali',
    idempotencyKey: key(),
    ...over,
  });
}
const waive = (fx, fulfillmentId, over = {}) =>
  waiveBilling(fin(fx), {
    fulfillmentId,
    reason: 'diantar rekan toko',
    idempotencyKey: key(),
    ...over,
  });
const fail = (fx, s) => markShipmentFailed(ship(fx), smut(s, REASON));
const deliver = (fx, s) => markShipmentDelivered(ship(fx), smut(s, { deliveredOn: TODAY() }));

/** Job untuk semua company; galat order menggagalkan uji. */
const closeAll = () =>
  runPassThroughClosureJob(pool, {
    onError: (_c, e) => {
      throw e;
    },
    onOrderError: (_c, _id, e) => {
      throw e;
    },
  });

/** Pembagian per baris: [titipan, penjual]. */
const splits = async (fx, b) =>
  (await getBill(fx, b)).lines.map((l) => [Number(l.passThroughAmount), Number(l.sellerAmount)]);

const PLUS = `('COLLECTED', 'COURIER_BILL_VOIDED', 'SURPLUS_REOPENED')`;
const held = async (orderId) =>
  Number(
    (
      await q(
        `SELECT coalesce(sum(CASE WHEN entry_type IN ${PLUS} THEN amount ELSE -amount END), 0) AS s
           FROM shipping_pass_through_entries WHERE order_id = $1`,
        [orderId],
      )
    ).rows[0].s,
  );
const entries = async (orderId) =>
  (
    await q(
      `SELECT entry_type, amount::float8 AS amount FROM shipping_pass_through_entries
        WHERE order_id = $1 ORDER BY created_at, id`,
      [orderId],
    )
  ).rows.map((r) => [r.entry_type, r.amount]);

/** Saldo GL (debit − kredit) per purpose; yang nol dibuang. */
async function gl(fx) {
  const { rows } = await q(
    `SELECT posting_purpose_line AS p, sum(debit - credit)::float8 AS s FROM journal_lines
      WHERE company_id = $1 GROUP BY 1 HAVING sum(debit - credit) <> 0 ORDER BY 1`,
    [fx.co],
  );
  return Object.fromEntries(rows.map((r) => [r.p, r.s]));
}

/** Σ laporan = saldo GL akun kontrol (13 §8). */
async function assertSubledgers(fx, label) {
  const g = await gl(fx);
  const payables = await openPayablesReport(fin(fx));
  const passThrough = await openPassThroughReport(fin(fx));
  assert.equal(Number(payables.total), 0 - (g.ACCOUNTS_PAYABLE ?? 0), `${label}: utang = GL`);
  assert.equal(
    Number(passThrough.total),
    0 - (g.SHIPPING_PASS_THROUGH ?? 0),
    `${label}: titipan = GL`,
  );
  return g;
}

const journalsOf = async (fx, purpose) =>
  (
    await q(
      `SELECT source_type, reversal_of_entry_id IS NOT NULL AS reversal, created_by,
              to_char(document_date, 'YYYY-MM-DD') AS document_date
         FROM journal_entries WHERE company_id = $1 AND posting_purpose = $2 ORDER BY journal_number`,
      [fx.co, purpose],
    )
  ).rows;

describe('S8b tagihan kurir dan titipan', () => {
  it('AT-BIL-02 [K]: Lampiran C.3 18.000 (4a, 4b, 5) tereproduksi tepat', async () => {
    const fx = await billingCompany();
    fx.sku = await sku(fx, { price: '116700', stock: 0 });
    await receive(fx, fx.sku, '1', '70000');
    const opening = await gl(fx);
    const o = await shippedOrder(fx, { qty: 1, price: '116700' });
    const s = await book(fx, o.fulfillmentIds[0]);
    const b = await bill(fx, [L(s, 18000)]);
    assert.deepEqual(await splits(fx, b), [[18000, 0]]);
    assert.equal(await held(o.orderId), 2000);
    assert.equal((await gl(fx)).ACCOUNTS_PAYABLE, -18000);
    await deliver(fx, s);
    await closeAll();
    assert.equal(await held(o.orderId), 0);
    const paid = await pay(fx, b, 18000);
    assert.equal(paid.billStatus, 'PAID');
    const after = await gl(fx);
    const delta = Object.fromEntries(
      [...new Set([...Object.keys(after), ...Object.keys(opening)])]
        .map((p) => [p, (after[p] ?? 0) - (opening[p] ?? 0)])
        .filter(([, v]) => v !== 0),
    );
    assert.deepEqual(delta, {
      BANK: 118700,
      INVENTORY: -70000,
      SALES_REVENUE: -116700,
      COGS: 70000,
      SHIPPING_PASS_THROUGH_SURPLUS: -2000,
    });
    await assertSubledgers(fx, 'C.3');
  });

  it('AT-BIL-02 [K]: variasi 23.000 → titipan 20.000 dan beban penjual 3.000; tidak ada P-15', async () => {
    const fx = await billingCompany();
    const o = await shipped(fx);
    const b = await bill(fx, [L(o.s, 23000)]);
    const g = await assertSubledgers(fx, '23.000');
    assert.equal(g.SHIPPING_EXPENSE_SELLER, 3000);
    assert.equal(g.ACCOUNTS_PAYABLE, -23000);
    assert.equal(g.SHIPPING_PASS_THROUGH, undefined);
    const [j] = await journalsOf(fx, 'P-09');
    assert.equal(j.source_type, 'SUPPLIER_BILL');
    assert.equal(j.document_date, TODAY());
    await closeAll();
    assert.equal((await journalsOf(fx, 'P-15')).length, 0);
    const d = await getBill(fx, b);
    assert.equal(d.status, 'POSTED');
    assert.match(d.journalNumber, /^JU-/);
    assert.equal(d.lines[0].trackingNumber, o.s.trackingNumber);
    const { rows } = await q(
      `SELECT payload -> 'payload' AS p FROM outbox_events
        WHERE company_id = $1 AND event_type = 'supplier_bill.posted'`,
      [fx.co],
    );
    assert.deepEqual(rows, [{ p: { supplierBillId: b.supplierBillId, supplierId: fx.courier } }]);
  });
});

describe('AT-BIL-03 pembagian titipan', () => {
  let fx;
  before(async () => {
    fx = await billingCompany();
  });

  it('dua paket satu order memakai titipan yang sama menurut urutan baris', async () => {
    const o = await shipped(fx, { split: true });
    const [a, c] = o.shipments;
    const lines = [L(a, 12000), L(c, 12000)];
    const p = await previewSupplierBill(fin(fx), { lines });
    assert.deepEqual(
      p.lines.map((l) => [Number(l.passThroughAmount), Number(l.sellerAmount), l.problem]),
      [
        [12000, 0, null],
        [8000, 4000, null],
      ],
    );
    assert.equal(Number(p.passThroughTotal), 20000);
    assert.equal((await entries(o.orderId)).length, 1, 'pratinjau tidak menulis');
    assert.deepEqual(await splits(fx, await bill(fx, lines)), [
      [12000, 0],
      [8000, 4000],
    ]);
  });

  it('gagal lalu kirim ulang: pertama memakai titipan, kirim ulang beban penjual', async () => {
    const o = await shipped(fx);
    await fail(fx, o.s);
    const again = await book(fx, o.fulfillmentIds[0]);
    const b = await bill(fx, [L(again, 9000), L(o.s, 9000)]);
    assert.deepEqual(await splits(fx, b), [
      [0, 9000],
      [9000, 0],
    ]);
  });

  it('"Diantar toko" gagal lalu kurir: kurir memakai titipan; SELF tidak dapat ditagih', async () => {
    const o = await shippedOrder(fx);
    const self = await book(fx, o.fulfillmentIds[0], { courierCode: 'SELF', trackingNumber: null });
    await fail(fx, self);
    const jne = await book(fx, o.fulfillmentIds[0]);
    assert.deepEqual(await splits(fx, await bill(fx, [L(jne, 9000)])), [[9000, 0]]);
    await reasonOf(bill(fx, [L(self, 1000)]), 'VALIDATION_FAILED', 'SELF_DELIVERY', 'SELF');
  });

  it('shipment CANCELLED boleh ditagih sebagai beban penjual; yang berikutnya memakai titipan', async () => {
    const o = await shipped(fx);
    await cancelShipment(ship(fx), smut(o.s, REASON));
    const next = await book(fx, o.fulfillmentIds[0]);
    assert.deepEqual(await splits(fx, await bill(fx, [L(o.s, 5000), L(next, 9000)])), [
      [0, 5000],
      [9000, 0],
    ]);
  });

  it('koreksi memakai titipan sebelum penutupan, beban penjual sesudahnya; retur tidak pernah', async () => {
    const o = await shipped(fx, { split: true });
    const [a, c] = o.shipments;
    await reasonOf(
      bill(fx, [L(a, 1000, 'CORRECTION')]),
      'VALIDATION_FAILED',
      'MAIN_CHARGE_REQUIRED',
      'koreksi tanpa ongkir utama',
    );
    // Retur paket A tidak memakan titipan yang masih dibutuhkan paket C.
    assert.deepEqual(await splits(fx, await bill(fx, [L(a, 8000), L(a, 8000, 'RETURN')])), [
      [8000, 0],
      [0, 8000],
    ]);
    assert.deepEqual(await splits(fx, await bill(fx, [L(c, 7000), L(a, 2000, 'CORRECTION')])), [
      [7000, 0],
      [2000, 0],
    ]);
    await closeAll();
    assert.equal(await held(o.orderId), 0);
    assert.deepEqual(await splits(fx, await bill(fx, [L(c, 1500, 'CORRECTION')])), [[0, 1500]]);
    await assertSubledgers(fx, 'koreksi');
  });

  it('ongkir utama kedua ditolak dengan nomor bill; draf lain hanya peringatan', async () => {
    const o = await shipped(fx);
    const one = await draft(fx, [L(o.s, 9000)]);
    const two = await draft(fx, [L(o.s, 9000)]);
    assert.deepEqual(two.alsoInDrafts, [{ shipmentId: o.s.id, billNumber: one.billNumber }]);
    await post(fx, two);
    const e = await reasonOf(post(fx, one), 'CONFLICT', 'SHIPMENT_ALREADY_BILLED', 'ganda');
    assert.deepEqual(e.details.lines, [
      { lineNo: 1, shipmentId: o.s.id, billNumber: two.billNumber },
    ]);
    const p = await previewSupplierBill(fin(fx), { lines: [L(o.s, 1)] });
    assert.deepEqual(
      [p.lines[0].problem, p.lines[0].billedIn],
      ['SHIPMENT_ALREADY_BILLED', two.billNumber],
    );
    await reasonOf(
      cancelShipment(ship(fx), smut(o.s, REASON)),
      'CONFLICT',
      'SHIPMENT_BILLED',
      'batal shipment tertagih',
    );
  });

  it('input: total, tanggal, termin, supplier, baris ganda, izin, resi', async () => {
    const o = await shipped(fx);
    await reasonOf(
      bill(fx, [L(o.s, 9000)], { total: '9001' }),
      'VALIDATION_FAILED',
      'TOTAL_MISMATCH',
      'total',
    );
    const fields = async (over, lines = [L(o.s, 9000)]) =>
      Object.keys(
        (await rejectsCode(draft(fx, lines, over), 'VALIDATION_FAILED', JSON.stringify(over)))
          .details.fieldErrors,
      );
    assert.deepEqual(await fields({ billDate: '2999-01-01' }), ['billDate']);
    assert.deepEqual(await fields({ dueDate: '2020-01-01' }), ['dueDate']);
    assert.deepEqual(await fields({}, [L(o.s, 1), L(o.s, 2)]), ['lines.1.shipmentId']);
    assert.deepEqual(await fields({}, [L(randomUUID(), 1)]), ['lines.0.shipmentId']);
    assert.deepEqual(await fields({ total: '1' }, [L(o.s, 0)]), ['lines.0.amount']);
    const goods = await createSupplier(fin(fx), {
      supplierType: 'GOODS',
      name: 'Pemasok',
      idempotencyKey: key(),
    });
    assert.deepEqual(await fields({ supplierId: goods.supplierId }), ['supplierId']);

    const d = await draft(fx, [L(o.s, 9000)]);
    const due = new Date(Date.parse(`${TODAY()}T00:00:00Z`) + 14 * 86_400_000);
    assert.equal((await getBill(fx, d)).dueDate, due.toISOString().slice(0, 10), 'termin 14 hari');
    await reasonOf(
      draft(fx, [L(o.s, 9000)], { billNumber: d.billNumber.toLowerCase() }),
      'CONFLICT',
      'BILL_NUMBER_TAKEN',
      'nomor sama',
    );
    // Ganti isi draf; versi lama ditolak.
    const edited = await draft(fx, [L(o.s, 7000)], {
      supplierBillId: d.supplierBillId,
      expectedUpdatedAt: d.updatedAt,
    });
    await reasonOf(post(fx, d), 'CONFLICT', 'STALE_BILL', 'versi lama');
    assert.deepEqual(
      (await getBill(fx, edited)).lines.map((l) => [Number(l.amount), l.passThroughAmount]),
      [[7000, null]],
    );

    for (const [perms, fn] of [
      [['purchasing.read@COMPANY'], (c) => previewSupplierBill(c, { lines: [L(o.s, 1)] })],
      [['purchasing.bill.manage@COMPANY'], (c) => listSupplierBills(c)],
      [['purchasing.bill.manage@COMPANY'], (c) => waiveBilling(c, { idempotencyKey: key() })],
    ])
      await rejectsCode(fn(fin(fx, perms)), 'FORBIDDEN', String(perms));

    const twin = await shippedOrder(fx, { split: true });
    const number = `KEMBAR${key().slice(0, 6)}`;
    for (const id of twin.fulfillmentIds)
      await book(fx, id, {
        trackingNumber: number,
        confirmDuplicate: true,
        duplicateTrackingConfirmed: true,
        courierCode: id === twin.fulfillmentIds[0] ? 'JNE' : 'JNT',
      });
    const { items } = await matchBillShipments(fin(fx), {
      trackingNumbers: [` ${o.s.trackingNumber.toLowerCase()} `, 'TIDAKADA', number, 'TIDAKADA'],
    });
    assert.deepEqual(
      items.map((i) => [i.result, i.repeated, i.shipments.length]),
      [
        ['MATCHED', false, 1],
        ['UNKNOWN', false, 0],
        ['AMBIGUOUS', false, 2],
        ['UNKNOWN', true, 0],
      ],
    );
    assert.equal(items[0].shipments[0].shipmentId, o.s.id);
    assert.equal(items[0].shipments[0].billedIn, null);
  });

  it('titipan COLLECTED tidak lengkap → posting ditolak tanpa sisa', async () => {
    const o = await shipped(fx);
    await force(`UPDATE shipping_pass_through_entries SET amount = 1 WHERE order_id = $1`, [
      o.orderId,
    ]);
    const d = await draft(fx, [L(o.s, 9000)]);
    await reasonOf(post(fx, d), 'INTERNAL_ERROR', 'PASS_THROUGH_MISMATCH', 'titipan');
    const p = await previewSupplierBill(fin(fx), { lines: [L(o.s, 9000)] });
    assert.equal(p.lines[0].problem, 'PASS_THROUGH_MISMATCH', 'pratinjau memperingatkan');
    assert.equal((await getBill(fx, d)).status, 'DRAFT');
    await force(`UPDATE shipping_pass_through_entries SET amount = 20000 WHERE order_id = $1`, [
      o.orderId,
    ]);
    await post(fx, d);
  });
});

describe('AT-BIL-04 penutupan', () => {
  let fx;
  before(async () => {
    fx = await billingCompany();
  });
  const waits = async (orderId) =>
    (await openPassThroughReport(fin(fx), { limit: 100 })).items.find((i) => i.orderId === orderId);

  it('menunggu semua paket; order PARTIALLY_FULFILLED menunggu lalu ditutup setelah sisa batal', async () => {
    const o = await shipped(fx, { split: true });
    await bill(fx, [L(o.shipments[0], 5000)]);
    await closeAll();
    assert.equal(await held(o.orderId), 15000, 'paket kedua belum tertagih');
    assert.deepEqual((await waits(o.orderId)).waitingFor, ['BILL']);
    await bill(fx, [L(o.shipments[1], 5000)]);
    assert.deepEqual((await waits(o.orderId)).waitingFor, ['CLOSING']);
    await closeAll();
    assert.equal(await held(o.orderId), 0);
    assert.equal(await waits(o.orderId), undefined);

    const part = await shippedOrder(fx, { split: true, handOver: false });
    const f = await getFulfillment(ship(fx), { fulfillmentId: part.fulfillmentIds[0] });
    await handOverFulfillment(ship(fx), mut(await allocateFulfillment(ship(fx), mut(f))));
    await bill(fx, [L(await book(fx, part.fulfillmentIds[0]), 5000)]);
    await closeAll();
    assert.equal(await held(part.orderId), 15000);
    assert.deepEqual((await waits(part.orderId)).waitingFor, ['HANDOVER']);
    const cancelCall = staff(fx, ['order.cancel@COMPANY', 'order.read@COMPANY']);
    const d = await getOrder(cancelCall, { orderId: part.orderId });
    await cancelOrderLines(cancelCall, {
      orderId: part.orderId,
      expectedUpdatedAt: d.updatedAt,
      lines: [{ orderLineId: d.lines[0].id, qty: '1' }],
      reason: 'Stok rusak',
      idempotencyKey: key(),
    });
    await closeAll();
    assert.equal(await held(part.orderId), 0);
  });

  it('order kedaluwarsa yang dibayar telat tanpa stok menunggu refund, bukan serah terima', async () => {
    const tracked = await sku(fx, { price: '25000', stock: 0 });
    await receive(fx, tracked, '1', '10000');
    const lines = [{ skuId: tracked, qty: 1, price: '25000' }];
    const o = await paidOrder(fx, lines, {
      flat: true,
      late: true,
      soldOut: () => paidOrder(fx, lines),
    });
    assert.deepEqual((await waits(o.orderId)).waitingFor, ['REFUND']);
  });

  it('"Diantar toko" DELIVERED ditutup tanpa tagihan; P-15 oleh aktor SYSTEM, sekali', async () => {
    const o = await shippedOrder(fx);
    const self = await book(fx, o.fulfillmentIds[0], { courierCode: 'SELF', trackingNumber: null });
    await closeAll();
    assert.deepEqual((await waits(o.orderId)).waitingFor, ['DELIVERY']);
    await rejectsCode(waive(fx, o.fulfillmentIds[0]), 'INVALID_STATE_TRANSITION', 'masih diantar');
    await deliver(fx, self);
    await Promise.all([closeAll(), closeAll()]);
    await closeAll();
    assert.deepEqual(await entries(o.orderId), [
      ['COLLECTED', 20000],
      ['SURPLUS_CLOSED', 20000],
    ]);
    const { rows } = await q(
      `SELECT e.event_type, e.payload -> 'actor' AS actor, e.payload -> 'payload' AS payload
         FROM outbox_events e WHERE e.aggregate_id = $1
          AND e.event_type = 'shipping_pass_through.closed'`,
      [o.orderId],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor.type, 'SYSTEM');
    assert.deepEqual(rows[0].payload, { orderId: o.orderId, amount: '20000.0000' });
    const { rows: j } = await q(
      `SELECT e.created_by, o.payload -> 'actor' ->> 'type' AS actor
         FROM shipping_pass_through_entries p
         JOIN journal_entries e ON e.source_id = p.source_id
         JOIN outbox_events o ON o.aggregate_id = e.id AND o.event_type = 'journal.posted'
        WHERE p.order_id = $1 AND p.entry_type = 'SURPLUS_CLOSED'`,
      [o.orderId],
    );
    assert.deepEqual(j, [{ created_by: '00000000-0000-7000-8000-000000000000', actor: 'SYSTEM' }]);
  });

  it('setiap keadaan §7.2 dapat ditandai lalu ditutup; keadaan lain ditolak', async () => {
    const states = {
      'kurir DELIVERED': async (id) => deliver(fx, await book(fx, id)),
      'kurir FAILED': async (id) => fail(fx, await book(fx, id)),
      'kurir RETURN_TO_SENDER': async (id) =>
        markShipmentReturned(ship(fx), smut(await book(fx, id), REASON)),
      'SELF FAILED': async (id) =>
        fail(fx, await book(fx, id, { courierCode: 'SELF', trackingNumber: null })),
      'tanpa shipment': async () => undefined,
      'semua CANCELLED': async (id) => cancelShipment(ship(fx), smut(await book(fx, id), REASON)),
    };
    for (const [label, prepare] of Object.entries(states)) {
      const o = await shippedOrder(fx);
      const [id] = o.fulfillmentIds;
      await prepare(id);
      await closeAll();
      assert.equal(await held(o.orderId), 20000, `${label}: belum ditutup`);
      assert.equal((await waits(o.orderId)).fulfillments[0].canWaive, true, label);
      const input = { idempotencyKey: key() };
      const r = await waive(fx, id, input);
      assert.deepEqual(await waive(fx, id, input), r, 'replay');
      await reasonOf(waive(fx, id), 'CONFLICT', 'BILLING_ALREADY_WAIVED', label);
      await closeAll();
      assert.equal(await held(o.orderId), 0, label);
    }
    const inTransit = await shipped(fx);
    await rejectsCode(waive(fx, inTransit.fulfillmentIds[0]), 'INVALID_STATE_TRANSITION', 'BOOKED');
    const billed = await shipped(fx);
    await deliver(fx, billed.s);
    await bill(fx, [L(billed.s, 1000)]);
    await rejectsCode(waive(fx, billed.fulfillmentIds[0]), 'INVALID_STATE_TRANSITION', 'tertagih');
    const waiting = await shippedOrder(fx, { handOver: false });
    await rejectsCode(waive(fx, waiting.fulfillmentIds[0]), 'INVALID_STATE_TRANSITION', 'PENDING');
    const pickup = await shippedOrder(fx, { flat: false });
    await rejectsCode(waive(fx, pickup.fulfillmentIds[0]), 'INVALID_STATE_TRANSITION', 'PICKUP');
    await rejectsCode(waive(fx, randomUUID()), 'NOT_FOUND', 'tidak dikenal');
  });

  it('ditandai, lalu tagihan datang, lalu di-void: tanda tetap berlaku', async () => {
    const o = await shipped(fx);
    await deliver(fx, o.s);
    await waive(fx, o.fulfillmentIds[0]);
    const b = await bill(fx, [L(o.s, 9000)]);
    assert.deepEqual(await splits(fx, b), [[9000, 0]], 'sebelum penutupan memakai titipan');
    await voidBill(fx, b);
    await closeAll();
    assert.equal(await held(o.orderId), 0);
    // Sesudah penutupan: seluruhnya beban penjual; void tidak membuka penutupan.
    const late = await bill(fx, [L(o.s, 9000)]);
    assert.deepEqual(await splits(fx, late), [[0, 9000]]);
    await voidBill(fx, late);
    assert.equal(await held(o.orderId), 0);
    await assertSubledgers(fx, 'ditandai');
  });
});

describe('AT-BIL-05 void', () => {
  let fx;
  before(async () => {
    fx = await billingCompany();
  });

  it('P-09, titipan, dan penutupan dibalik; bill pengganti bernomor sama', async () => {
    const o = await shipped(fx);
    const other = await shipped(fx);
    const before = await gl(fx);
    const b = await bill(fx, [L(o.s, 9000), L(other.s, 30000)]);
    await closeAll();
    assert.equal(await held(o.orderId), 0);
    const input = { idempotencyKey: key() };
    const v = await voidBill(fx, b, input);
    assert.equal(v.status, 'VOID');
    assert.deepEqual(await voidBill(fx, b, input), v, 'replay');
    assert.equal(await held(o.orderId), 20000);
    assert.equal(await held(other.orderId), 20000);
    assert.deepEqual(await gl(fx), before, 'GL kembali');
    assert.deepEqual((await entries(o.orderId)).map(([t]) => t).sort(), [
      'COLLECTED',
      'COURIER_BILLED',
      'COURIER_BILL_VOIDED',
      'SURPLUS_CLOSED',
      'SURPLUS_REOPENED',
    ]);
    assert.deepEqual(
      (await journalsOf(fx, 'P-15')).map((j) => [j.source_type, j.reversal]),
      [
        ['PASS_THROUGH_CLOSURE', false],
        ['PASS_THROUGH_REOPEN', true],
      ],
    );
    assert.equal((await journalsOf(fx, 'P-09')).at(-1).source_type, 'SUPPLIER_BILL_VOID');
    await closeAll();
    assert.equal(await held(o.orderId), 20000, 'menunggu tagihan pengganti');
    const again = await bill(fx, [L(o.s, 9000), L(other.s, 30000)], { billNumber: b.billNumber });
    await closeAll();
    assert.equal(await held(o.orderId), 0);
    await assertSubledgers(fx, 'pengganti');
    await rejectsCode(voidBill(fx, v), 'INVALID_STATE_TRANSITION', 'void dua kali');
    const d = await getBill(fx, b);
    assert.equal(d.voided.reason, 'salah input');
    assert.match(d.voidJournalNumber, /^JU-/);
    assert.notEqual(again.supplierBillId, b.supplierBillId);
  });

  it('void tagihan utama yang punya koreksi: titipan menunggu pengganti lalu dipakai pengganti', async () => {
    const o = await shipped(fx);
    const main = await bill(fx, [L(o.s, 9000)]);
    await bill(fx, [L(o.s, 1000, 'CORRECTION')]);
    await voidBill(fx, main);
    await closeAll();
    assert.equal(await held(o.orderId), 19000, 'koreksi tidak membuat shipment tertagih');
    assert.deepEqual(await splits(fx, await bill(fx, [L(o.s, 9500)])), [[9500, 0]]);
    await closeAll();
    assert.equal(await held(o.orderId), 0);
  });

  it('void bill tanpa porsi titipan tidak membalik P-15; draf di-void tanpa jurnal', async () => {
    const o = await shipped(fx);
    await bill(fx, [L(o.s, 9000)]);
    await closeAll();
    const retur = await bill(fx, [L(o.s, 9000, 'RETURN')]);
    const n = (await journalsOf(fx, 'P-15')).length;
    await voidBill(fx, retur);
    assert.equal((await journalsOf(fx, 'P-15')).length, n);
    assert.equal(await held(o.orderId), 0);
    const count = (await journalsOf(fx, 'P-09')).length;
    assert.equal((await voidBill(fx, await draft(fx, [L(o.s, 1)]))).status, 'VOID');
    assert.equal((await journalsOf(fx, 'P-09')).length, count);
    await assertSubledgers(fx, 'void');
  });
});

describe('AT-BIL-06 pembayaran supplier', () => {
  let fx;
  before(async () => {
    fx = await billingCompany();
  });

  it('parsial sampai PAID; kelebihan, tanggal, rekening ditolak; replay sama', async () => {
    const s = await q(`SELECT updated_at FROM suppliers WHERE id = $1`, [fx.courier]);
    await setSupplierBankAccount(fin(fx), {
      supplierId: fx.courier,
      bankName: 'Bank Kurir',
      accountNumber: '5550001234',
      accountHolder: 'PT Kurir',
      expectedUpdatedAt: s.rows[0].updated_at.toISOString(),
    });
    const o = await shipped(fx);
    const b = await bill(fx, [L(o.s, 18000)]);
    const input = { idempotencyKey: key() };
    const first = await pay(fx, b, '5000.5', input);
    assert.equal(first.billStatus, 'PARTIALLY_PAID');
    assert.deepEqual(await pay(fx, b, '5000.5', input), first, 'replay');
    await reasonOf(pay(fx, b, 1), 'CONFLICT', 'STALE_BILL', 'versi bill');
    const e = await reasonOf(pay(fx, first, 13000), 'VALIDATION_FAILED', 'OVERPAYMENT', 'lebih');
    assert.equal(e.details.maximum, '12999.5000');
    for (const over of [{ paidOn: '2020-01-01' }, { paidOn: '2999-01-01' }])
      assert.ok(
        (await rejectsCode(pay(fx, first, 1, over), 'VALIDATION_FAILED', over.paidOn)).details
          .fieldErrors.paidOn,
      );
    assert.ok(
      (
        await rejectsCode(
          pay(fx, first, 1, { cashBankAccountId: randomUUID() }),
          'VALIDATION_FAILED',
          'rekening',
        )
      ).details.fieldErrors.cashBankAccountId,
    );
    await rejectsCode(
      recordSupplierPayment(fin(fx, ['purchasing.bill.manage@COMPANY']), { idempotencyKey: key() }),
      'FORBIDDEN',
      'tanpa payment.record',
    );
    await reasonOf(voidBill(fx, first), 'INVALID_STATE_TRANSITION', 'BILL_HAS_PAYMENT', 'void');
    const last = await pay(fx, first, '12999.5');
    assert.equal(last.billStatus, 'PAID');
    await rejectsCode(pay(fx, last, 1), 'INVALID_STATE_TRANSITION', 'sudah lunas');
    const d = await getBill(fx, b);
    assert.deepEqual(
      d.payments.map((p) => [p.amount, p.supplierBank.accountNumberLast4, p.status]),
      [
        ['5000.5000', '1234', 'POSTED'],
        ['12999.5000', '1234', 'POSTED'],
      ],
    );
    const { rows } = await q(
      `SELECT count(*)::int AS n FROM (
         SELECT after_snapshot::text AS t FROM audit_logs WHERE company_id = $1
         UNION ALL SELECT payload::text FROM outbox_events WHERE company_id = $1) x
        WHERE t LIKE '%5550001234%'`,
      [fx.co],
    );
    assert.equal(rows[0].n, 0, 'nomor rekening tidak bocor');

    // Pembalikan lalu void.
    await reversePayment(fx, first.supplierPaymentId);
    const back = await reversePayment(fx, last.supplierPaymentId);
    assert.deepEqual([back.billStatus, Number(back.amountPaid)], ['POSTED', 0]);
    await rejectsCode(
      reversePayment(fx, last.supplierPaymentId),
      'INVALID_STATE_TRANSITION',
      'balik dua kali',
    );
    const g = await assertSubledgers(fx, 'pembalikan');
    assert.equal(g.ACCOUNTS_PAYABLE, -18000);
    assert.equal((await journalsOf(fx, 'P-10')).at(-1).source_type, 'SUPPLIER_PAYMENT_REVERSAL');
    await voidBill(fx, back);
    assert.equal((await assertSubledgers(fx, 'void')).ACCOUNTS_PAYABLE, undefined);
  });

  it('[K] dua pembayaran bersamaan tidak melewati sisa', async () => {
    const o = await shipped(fx);
    const b = await bill(fx, [L(o.s, 10000)]);
    const r = await Promise.allSettled([pay(fx, b, 7000), pay(fx, b, 7000)]);
    assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(Number((await getBill(fx, b)).amountPaid), 7000);
  });

  it('utang terbuka: jatuh tempo, halaman, ekspor', async () => {
    const o = await shipped(fx);
    const old = await bill(fx, [L(o.s, 1000)], { billDate: '2026-01-05', dueDate: '2026-01-10' });
    const p1 = await openPayablesReport(fin(fx), { limit: 1 });
    assert.equal(p1.items[0].supplierBillId, old.supplierBillId);
    assert.ok(p1.items[0].daysOverdue > 300);
    const p2 = await openPayablesReport(fin(fx), { limit: 1, cursor: p1.nextCursor });
    assert.equal(p2.items[0].daysOverdue, 0);
    assert.equal(Number(p1.total), Number(p1.items[0].remaining) + Number(p2.items[0].remaining));
    const f = await exportOpenPayables(fin(fx));
    assert.equal(f.rowCount, 2);
    assert.match(f.content, /nomor_tagihan,supplier/);
    const t = await exportOpenPassThrough(fin(fx));
    assert.match(t.content, /nomor_order/);
    assert.doesNotMatch(t.content, /Budi|0812/);
    await rejectsCode(
      exportOpenPayables(fin(fx, ['purchasing.read@COMPANY'])),
      'FORBIDDEN',
      'ekspor',
    );
    const due = await listSupplierBills(fin(fx), { dueUntil: '2026-01-31' });
    assert.deepEqual(
      due.items.map((i) => i.id),
      [old.supplierBillId],
    );
  });
});

describe('AT-BIL-07 [K] subledger = GL', () => {
  it('urutan acak bill, void, bayar, balik, refund, dan penutupan', async () => {
    const fx = await billingCompany();
    // Generator tetap supaya kegagalan dapat diulang.
    let seed = 20261225;
    const rnd = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const free = [];
    for (let i = 0; i < 10; i += 1)
      free.push(...(await shipped(fx, { split: i % 3 === 0 })).shipments);
    const bills = [];
    const payments = [];
    const fresh = async (b) => ({ ...b, updatedAt: (await getBill(fx, b)).updatedAt });
    for (let step = 0; step < 60; step += 1) {
      const kind = rnd(7);
      if (kind <= 1 && free.length > 0) {
        const lines = free
          .splice(rnd(free.length), 1 + rnd(3))
          .flatMap((s) => [
            L(s, 1000 + rnd(24000)),
            ...(rnd(3) === 0 ? [L(s, 500 + rnd(3000), 'CORRECTION')] : []),
            ...(rnd(4) === 0 ? [L(s, 500 + rnd(3000), 'RETURN')] : []),
          ]);
        bills.push({ ...(await bill(fx, lines)), lines });
      } else if (kind === 2 && bills.length > 0) {
        const b = bills[rnd(bills.length)];
        if ((await getBill(fx, b)).status === 'POSTED') {
          await voidBill(fx, await fresh(b));
          bills.splice(bills.indexOf(b), 1);
          free.push(...new Set(b.lines.map((l) => l.shipmentId)));
        }
      } else if (kind === 3 && bills.length > 0) {
        const b = bills[rnd(bills.length)];
        const d = await getBill(fx, b);
        const open = Number(d.total) - Number(d.amountPaid);
        if (open > 0)
          payments.push(
            (await pay(fx, await fresh(b), rnd(2) === 0 ? open : 1 + rnd(open))).supplierPaymentId,
          );
      } else if (kind === 4 && payments.length > 0) {
        await reversePayment(fx, payments.splice(rnd(payments.length), 1)[0]);
      } else if (kind === 5) {
        await closeAll();
      } else {
        const o = await shippedOrder(fx, { handOver: false });
        const { refundId } = await cancelOrder(staff(fx, ['order.cancel@COMPANY']), {
          orderId: o.orderId,
          reason: 'Permintaan customer',
          idempotencyKey: key(),
        });
        const r = staff(fx, [
          'refund.read@COMPANY',
          'refund.approve@COMPANY',
          'refund.markPaid@COMPANY',
        ]);
        const set = await setRefundDestination(r, {
          refundId,
          bankName: 'Bank Contoh',
          accountNumber: '9876543210',
          accountHolder: 'Budi Santoso',
          expectedUpdatedAt: (await getRefund(r, { refundId })).updatedAt,
        });
        await approveRefund(r, {
          refundId,
          destinationId: set.destinationId,
          expectedUpdatedAt: (await getRefund(r, { refundId })).updatedAt,
          idempotencyKey: key(),
        });
        assert.equal(await held(o.orderId), 0);
      }
      await assertSubledgers(fx, `langkah ${String(step)} (${String(kind)})`);
    }
    assert.ok(bills.length > 0 && payments.length >= 0);
  });
});

describe('AT-BIL-08 konkurensi', () => {
  let fx;
  before(async () => {
    fx = await billingCompany();
  });
  const BUSINESS = new Set(['CONFLICT', 'INVALID_STATE_TRANSITION', 'VALIDATION_FAILED']);
  /** Bersamaan; yang gagal hanya boleh karena aturan, bukan deadlock atau kehabisan ulangan. */
  async function race(...jobs) {
    const r = await Promise.allSettled(jobs.map((j) => j()));
    for (const x of r)
      if (x.status === 'rejected')
        assert.ok(BUSINESS.has(x.reason.code), `${x.reason.code}: ${x.reason.message}`);
    return r;
  }

  it('dua bill dengan order beririsan dalam urutan berlawanan', async () => {
    for (let i = 0; i < 5; i += 1) {
      const a = await shipped(fx, { split: true });
      const b = await shipped(fx, { split: true });
      const one = await draft(fx, [L(a.shipments[0], 15000), L(b.shipments[0], 15000)]);
      const two = await draft(fx, [L(b.shipments[1], 15000), L(a.shipments[1], 15000)]);
      const r = await race(
        () => post(fx, one),
        () => post(fx, two),
      );
      assert.ok(r.every((x) => x.status === 'fulfilled'));
      assert.equal(await held(a.orderId), 0);
      assert.equal(await held(b.orderId), 0);
    }
  });

  it('shipment sama di dua bill: satu berhasil', async () => {
    const o = await shipped(fx);
    const one = await draft(fx, [L(o.s, 9000)]);
    const two = await draft(fx, [L(o.s, 9000)]);
    const r = await race(
      () => post(fx, one),
      () => post(fx, two),
    );
    assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
  });

  it('bill dengan handover, cancel, void, bayar, job, dan perubahan mapping', async () => {
    for (let i = 0; i < 5; i += 1) {
      const o = await shippedOrder(fx, { split: true, handOver: false });
      const [f1, f2] = await Promise.all(
        o.fulfillmentIds.map((fulfillmentId) => getFulfillment(ship(fx), { fulfillmentId })),
      );
      await handOverFulfillment(ship(fx), mut(await allocateFulfillment(ship(fx), mut(f1))));
      const ready = await allocateFulfillment(ship(fx), mut(f2));
      const s = await book(fx, o.fulfillmentIds[0]);
      const d = await draft(fx, [L(s, 9000)]);
      await race(
        () => post(fx, d),
        () => handOverFulfillment(ship(fx), mut(ready)),
        () => cancelShipment(ship(fx), smut(s, REASON)),
        () => closeAll(),
      );
      const now = await getBill(fx, d);
      const sNow = await q(`SELECT status FROM shipments WHERE id = $1`, [s.id]);
      if (now.status === 'POSTED' && sNow.rows[0].status === 'CANCELLED')
        assert.equal(Number(now.lines[0].passThroughAmount), 0, 'batal dulu → beban penjual');
      if (now.status !== 'POSTED') continue;
      const b = { ...d, updatedAt: now.updatedAt };
      await race(
        () => voidBill(fx, b),
        () => pay(fx, b, 9000),
        () => closeAll(),
        () => swapMapping(fx, 'ACCOUNTS_PAYABLE'),
      );
    }
    await assertSubledgers(fx, 'konkurensi');
  });

  it('order siap ditutup: job, void, koreksi, bayar, dan mapping akun P-15 → P-15 aktif maksimal satu', async () => {
    let closed = 0;
    for (let i = 0; i < 8; i += 1) {
      const o = await shipped(fx);
      const b = await bill(fx, [L(o.s, 9000)]);
      const fix = await draft(fx, [L(o.s, 1000, 'CORRECTION')]);
      // Separuh putaran sudah ditutup, sehingga void harus membuka penutupan itu.
      if (i % 2 === 0) await closeAll();
      await race(
        () => closeAll(),
        () => closeAll(),
        () => voidBill(fx, b),
        () => post(fx, fix),
        () => pay(fx, b, 9000),
        () => swapMapping(fx, 'SHIPPING_PASS_THROUGH_SURPLUS'),
        () => swapMapping(fx, 'SHIPPING_PASS_THROUGH'),
      );
      await closeAll();
      const types = (await entries(o.orderId)).map(([t]) => t);
      const n = (t) => types.filter((x) => x === t).length;
      const active = n('SURPLUS_CLOSED') - n('SURPLUS_REOPENED');
      assert.ok(active === 0 || active === 1, types.join(', '));
      const billed = (await getBill(fx, b)).status !== 'VOID';
      assert.equal(active, billed ? 1 : 0, 'ditutup tepat bila tagihan utamanya berlaku');
      closed += n('SURPLUS_CLOSED');
    }
    assert.ok(closed > 0);
    await assertSubledgers(fx, 'P-15 bersamaan');
  });

  /** Versi mapping baru ke akun yang sama, dengan urutan lock pengubah mapping (06 §5.3). */
  async function swapMapping(co, purpose) {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await lockMappingKeyForChange(c, co.co, { purpose });
      const { rows } = await c.query(
        `UPDATE account_mappings SET valid_to = clock_timestamp()
          WHERE company_id = $1 AND purpose = $2 AND valid_to IS NULL RETURNING account_id, version`,
        [co.co, purpose],
      );
      await c.query(`SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE`, [rows[0].account_id]);
      await c.query(
        `INSERT INTO account_mappings (id, tenant_id, company_id, purpose, account_id, version, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [randomUUID(), co.tenantId, co.co, purpose, rows[0].account_id, rows[0].version + 1, ACTOR],
      );
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }

  it('bill 200 order diposting dan di-void jauh di bawah lock_timeout 5 detik', async () => {
    const list = [];
    for (let i = 0; i < 200; i += 5)
      list.push(...(await Promise.all(Array.from({ length: 5 }, () => shipped(fx, { qty: 1 })))));
    const d = await draft(
      fx,
      list.map((o) => L(o.s, 9000)),
    );
    // Statistik seperti setelah autovacuum (lihat purchasing.test.mjs, 200 baris).
    await q('ANALYZE');
    let at = performance.now();
    const b = await post(fx, d);
    const posted = performance.now() - at;
    await closeAll();
    assert.equal(await held(list[0].orderId), 0);
    at = performance.now();
    await voidBill(fx, b);
    const voided = performance.now() - at;
    assert.ok(posted < 2000, `posting ${posted.toFixed(0)} ms`);
    assert.ok(voided < 4000, `void ${voided.toFixed(0)} ms`);
    process.stdout.write(`# post ${posted.toFixed(0)} ms, void ${voided.toFixed(0)} ms\n`);
    await assertSubledgers(fx, '200 order');
  });

  it('supplier nonaktif: draf tidak dapat diposting', async () => {
    const o = await shipped(fx);
    const d = await draft(fx, [L(o.s, 9000)]);
    const s = await q(`SELECT updated_at FROM suppliers WHERE id = $1`, [fx.courier]);
    await updateSupplier(fin(fx), {
      supplierId: fx.courier,
      name: 'JNE Uji',
      status: 'INACTIVE',
      expectedUpdatedAt: s.rows[0].updated_at.toISOString(),
      idempotencyKey: key(),
    });
    await rejectsCode(post(fx, d), 'VALIDATION_FAILED', 'supplier nonaktif');
  });
});
