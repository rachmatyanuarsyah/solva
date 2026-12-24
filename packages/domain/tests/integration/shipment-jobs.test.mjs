/**
 * R1a S7b — job DELIVERED asumsi, penyelesaian order, email per paket, halaman customer
 * (kontrak docs/contracts/r1a/11-kontrak-fulfillment.md §8.4, §8.6, §8.8; FR-062, FR-077).
 *
 *   AT-SHP-04  Asumsi tepat di hari ke-N zona waktu company; parameter company; dua putaran atau
 *              bersamaan dengan markDelivered → satu transisi.
 *   AT-SHP-05  COMPLETED: FLAT_RATE menunggu semua paket; tanpa resi/FAILED/RETURN_TO_SENDER
 *              menahan; PICKUP dari handover terakhir; N = 0; PARTIALLY_FULFILLED tidak selesai;
 *              order tertahan tidak menghalangi; koreksi setelah COMPLETED.
 *   AT-SHP-08  Email sekali per paket dengan resi yang benar; OBSOLETE; teks ASSUMED; order.view.
 *
 * Data sintetis. Prasyarat: migration 0001…0023, role app_rw.
 */
/* global process, Buffer */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  STRICT_POLICY_GATE,
  allocateFulfillment,
  bookShipment,
  cancelOrderLines,
  cancelShipment,
  configurePolicyGate,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  getFulfillment,
  getShipment,
  handOverFulfillment,
  handleNotificationEvent,
  markShipmentDelivered,
  markShipmentFailed,
  markShipmentReturned,
  placeGuestOrder,
  recordReceipt,
  runNotificationSendJob,
  runOrderCompletionJob,
  runPaymentExpiryJob,
  runShipmentAutoDeliverJob,
  seedRegistry,
  setCartLine,
  splitFulfillmentFlow,
  uploadGuestProof,
  viewGuestOrder,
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

const eventsOf = async (shipmentId) =>
  (
    await q(
      `SELECT event_type AS event_name, payload -> 'payload' AS payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY recorded_at, id`,
      [shipmentId],
    )
  ).rows;

function fakeSender(results = new Map()) {
  const sent = [];
  return {
    sent,
    results,
    sender: {
      send(message) {
        sent.push(message);
        const r = results.get(message.idempotencyKey);
        return Promise.resolve(
          typeof r === 'function' ? r() : (r ?? { kind: 'SENT', messageId: `m-${randomUUID()}` }),
        );
      },
    },
  };
}

const sendDeps = (sender, over = {}) => ({ sender, secrets: SECRETS, ...over });

/** Galat job apa pun menggagalkan uji (diperiksa di akhir). */
const errors = [];
const opts = {
  onError: (c, e) => errors.push([c.companyId, e]),
  onOrderError: (c, id, e) => errors.push([c.companyId, id, e]),
};
const deliverJob = () => runShipmentAutoDeliverJob(pool, opts);
const completeJob = () => runOrderCompletionJob(pool, opts);
after(() => assert.deepEqual(errors, []));

const localDay = async (fx, n = 0) =>
  (
    await q(
      `SELECT to_char((now() AT TIME ZONE timezone)::date + $2::int, 'YYYY-MM-DD') AS d
         FROM companies WHERE id = $1`,
      [fx.co, n],
    )
  ).rows[0].d;

/** Resi dicatat `days` hari kalender lalu (zona company) pada jam lokal `at`. */
const bookedAgo = (fx, id, days, at = '12:00') =>
  force(
    `UPDATE shipments SET booked_at =
        (((now() AT TIME ZONE c.timezone)::date - $2::int) + $3::time) AT TIME ZONE c.timezone
       FROM companies c WHERE c.id = shipments.company_id AND shipments.id = $1`,
    [id, days, at],
  );
const handedAgo = (orderId, days) =>
  force(
    `UPDATE fulfillments SET handed_over_at = handed_over_at - make_interval(days => $2)
      WHERE order_id = $1`,
    [orderId, days],
  );
const setParam = (fx, key, value) =>
  q(
    `INSERT INTO config_parameters (id, tenant_id, company_id, parameter_key, value, version, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, 1, $6)`,
    [randomUUID(), fx.tenantId, fx.co, key, JSON.stringify(value), ACTOR],
  );
const row = async (id) =>
  (
    await q(
      `SELECT status, delivery_basis AS basis, to_char(delivered_on, 'YYYY-MM-DD') AS on
         FROM shipments WHERE id = $1`,
      [id],
    )
  ).rows[0];
const orderStatus = async (id) =>
  (await q(`SELECT status FROM orders WHERE id = $1`, [id])).rows[0].status;
const get = (fx, id) => getShipment(ship(fx), { shipmentId: id });
const deliver = async (fx, s, days = 0) =>
  markShipmentDelivered(
    ship(fx),
    smut(await get(fx, s.id), { deliveredOn: await localDay(fx, -days) }),
  );

describe('AT-SHP-04: DELIVERED berbasis asumsi', () => {
  it('tepat di hari ke-N zona waktu company, sekali, dengan event dan riwayat SYSTEM', async () => {
    const fx = await payCompany();
    const [a, b] = [await shippedOrder(fx), await shippedOrder(fx)];
    const due = await book(fx, a.fulfillmentIds[0]);
    const early = await book(fx, b.fulfillmentIds[0]);
    // Default 7 hari; batasnya tanggal lokal, bukan 24 jam × 7.
    await bookedAgo(fx, due.id, 7, '23:59');
    await bookedAgo(fx, early.id, 6, '00:00');
    await deliverJob();
    assert.deepEqual(await row(due.id), {
      status: 'DELIVERED',
      basis: 'ASSUMED',
      on: await localDay(fx),
    });
    assert.equal((await row(early.id)).status, 'BOOKED');
    await deliverJob();
    assert.deepEqual((await eventsOf(due.id)).map((e) => e.event_name).sort(), [
      'shipment.booked',
      'shipment.delivered_assumed',
      'shipment.status_changed',
    ]);
    const d = await get(fx, due.id);
    assert.deepEqual(d.history.at(-1).actorType, 'SYSTEM');
  });

  it('zona waktu lain dan parameter company dipakai', async () => {
    const fx = await payCompany();
    await q(`UPDATE companies SET timezone = 'Asia/Jayapura' WHERE id = $1`, [fx.co]);
    await setParam(fx, 'shipping.auto_deliver_days_after_booked', 3);
    const [a, b] = [await shippedOrder(fx), await shippedOrder(fx)];
    const s3 = await book(fx, a.fulfillmentIds[0]);
    const s2 = await book(fx, b.fulfillmentIds[0]);
    await bookedAgo(fx, s3.id, 3, '23:59');
    await bookedAgo(fx, s2.id, 2, '00:00');
    await deliverJob();
    assert.equal((await row(s3.id)).status, 'DELIVERED');
    assert.equal((await row(s3.id)).on, await localDay(fx));
    assert.equal((await row(s2.id)).status, 'BOOKED');
  });

  it('dua job dan markDelivered bersamaan → satu transisi; FAILED/CANCELLED tidak disentuh', async () => {
    const fx = await payCompany();
    const ids = [];
    for (let i = 0; i < 4; i += 1) {
      const s = await book(fx, (await shippedOrder(fx)).fulfillmentIds[0]);
      await bookedAgo(fx, s.id, 9);
      ids.push(s);
    }
    const failed = await book(fx, (await shippedOrder(fx)).fulfillmentIds[0]);
    await bookedAgo(fx, failed.id, 9);
    await markShipmentFailed(ship(fx), smut(await get(fx, failed.id), REASON));
    await Promise.allSettled([deliverJob(), deliverJob(), ...ids.map((s) => deliver(fx, s))]);
    await deliverJob();
    for (const s of ids) {
      const h = (await get(fx, s.id)).history.filter((x) => x.toStatus === 'DELIVERED');
      assert.equal(h.length, 1);
    }
    assert.equal((await row(failed.id)).status, 'FAILED');
  });

  it('order yang sedang dikunci dilewati, lalu diproses putaran berikutnya', async () => {
    const fx = await payCompany();
    const o = await shippedOrder(fx);
    const s = await book(fx, o.fulfillmentIds[0]);
    await bookedAgo(fx, s.id, 8);
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [o.orderId]);
      await deliverJob();
      assert.equal((await row(s.id)).status, 'BOOKED');
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    await deliverJob();
    assert.equal((await row(s.id)).status, 'DELIVERED');
  });
});

/**
 * Pool yang menjalankan `hook` tepat sebelum job mengunci `orderId` (`SKIP LOCKED`): jendela
 * antara baca halaman dan kunci menjadi pasti, bukan kebetulan.
 */
function racingPool(orderId, hook) {
  let fired = false;
  return {
    fired: () => fired,
    query: (...a) => pool.query(...a),
    connect: async () => {
      const c = await pool.connect();
      return {
        release: (...a) => c.release(...a),
        query: async (sql, params) => {
          if (!fired && /SKIP LOCKED/.test(sql) && params?.[0] === orderId) {
            fired = true;
            await hook();
          }
          return c.query(sql, params);
        },
      };
    },
  };
}

describe('Job pengiriman: halaman, balapan pasti, laporan', () => {
  it('kursor: beda mikrodetik, baris gagal dan terkunci di depan, batas per putaran', async () => {
    const fx = await payCompany();
    const list = [];
    for (let i = 0; i < 7; i += 1) {
      const o = await shippedOrder(fx);
      const s = await book(fx, o.fulfillmentIds[0]);
      list.push({ o, s });
    }
    for (const [i, { s }] of list.entries()) {
      await force(
        `UPDATE shipments SET booked_at = date_trunc('second', now()) - interval '9 days'
            + make_interval(secs => $2::float8 / 1000000) WHERE id = $1`,
        [s.id, i + 1],
      );
    }
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT 1 FROM orders WHERE id = ANY($1::uuid[]) FOR UPDATE`, [
        [list[0].o.orderId, list[1].o.orderId, list[2].o.orderId],
      ]);
      await runShipmentAutoDeliverJob(pool, { ...opts, batch: 2, maxPerRun: 3 });
      const st = async () =>
        (await Promise.all(list.map(({ s }) => row(s.id)))).map((r) => r.status);
      assert.deepEqual(await st(), [
        'BOOKED',
        'BOOKED',
        'BOOKED',
        'DELIVERED',
        'DELIVERED',
        'DELIVERED',
        'BOOKED',
      ]);
      await runShipmentAutoDeliverJob(pool, { ...opts, batch: 2 });
      assert.equal((await st())[6], 'DELIVERED');
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    await runShipmentAutoDeliverJob(pool, { ...opts, batch: 2 });
    for (const { s } of list) {
      const h = (await get(fx, s.id)).history.filter((x) => x.toStatus === 'DELIVERED');
      assert.equal(h.length, 1);
    }
  });

  it('order.complete: halaman penuh order tertahan tidak menghalangi order di belakangnya', async () => {
    const fx = await payCompany();
    for (let i = 0; i < 5; i += 1) await shippedOrder(fx);
    const o = await shippedOrder(fx);
    await deliver(fx, await book(fx, o.fulfillmentIds[0]));
    await force(`UPDATE shipments SET delivered_on = delivered_on - 7 WHERE order_id = $1`, [
      o.orderId,
    ]);
    await runOrderCompletionJob(pool, { ...opts, batch: 2 });
    assert.equal(await orderStatus(o.orderId), 'COMPLETED');
  });

  it('resi dibatalkan di antara baca halaman dan kunci → job mundur', async () => {
    const fx = await payCompany();
    const o = await shippedOrder(fx);
    const s = await book(fx, o.fulfillmentIds[0]);
    await bookedAgo(fx, s.id, 9);
    const p = racingPool(o.orderId, async () => {
      await cancelShipment(ship(fx), smut(await get(fx, s.id), REASON));
    });
    await runShipmentAutoDeliverJob(p, opts);
    assert.equal(p.fired(), true);
    assert.equal((await row(s.id)).status, 'CANCELLED');
    assert.equal(
      (await eventsOf(s.id)).some((e) => e.event_name === 'shipment.delivered_assumed'),
      false,
    );
  });

  it('koreksi FAILED atau worker lain di antara baca halaman dan kunci → tidak salah selesai', async () => {
    const fx = await payCompany();
    const ready = async () => {
      const o = await shippedOrder(fx);
      const s = await book(fx, o.fulfillmentIds[0]);
      await bookedAgo(fx, s.id, 9);
      await deliverJob();
      await force(`UPDATE shipments SET delivered_on = delivered_on - 8 WHERE id = $1`, [s.id]);
      return { o, s };
    };
    const a = await ready();
    const p = racingPool(a.o.orderId, async () => {
      await markShipmentFailed(ship(fx), smut(await get(fx, a.s.id), REASON));
    });
    await runOrderCompletionJob(p, opts);
    assert.equal(p.fired(), true);
    assert.equal(await orderStatus(a.o.orderId), 'FULFILLED');

    const b = await ready();
    const p2 = racingPool(b.o.orderId, completeJob);
    await runOrderCompletionJob(p2, opts);
    assert.equal(p2.fired(), true);
    const done = (await eventsOf(b.o.orderId)).filter((e) => e.event_name === 'order.completed');
    assert.equal(done.length, 1, 'satu penyelesaian walau dua worker');
  });

  it('galat per order dihitung di laporan dan tidak menghentikan order lain', async () => {
    const fx = await payCompany();
    const [a, b] = [await shippedOrder(fx), await shippedOrder(fx)];
    const sa = await book(fx, a.fulfillmentIds[0]);
    const sb = await book(fx, b.fulfillmentIds[0]);
    await bookedAgo(fx, sa.id, 9);
    await bookedAgo(fx, sb.id, 8);
    const seen = [];
    const report = await runShipmentAutoDeliverJob(
      racingPool(a.orderId, () => {
        throw new Error('uji galat');
      }),
      { onOrderError: (_c, id) => seen.push(id) },
    );
    assert.deepEqual(seen, [a.orderId]);
    assert.equal(report.failures, 1);
    assert.equal((await row(sb.id)).status, 'DELIVERED');
    await deliverJob();
  });
});

describe('AT-SHP-05: COMPLETED otomatis', () => {
  it('FLAT_RATE: semua paket terkirim + N hari; paket tertahan menahan order', async () => {
    const fx = await payCompany();
    const o = await shippedOrder(fx, { split: true });
    await handedAgo(o.orderId, 30);
    const a = await book(fx, o.fulfillmentIds[0]);
    await deliver(fx, a, 20);
    await completeJob();
    assert.equal(await orderStatus(o.orderId), 'FULFILLED', 'paket kedua belum ada resi');
    let b = await book(fx, o.fulfillmentIds[1]);
    await markShipmentFailed(ship(fx), smut(b, REASON));
    await completeJob();
    assert.equal(await orderStatus(o.orderId), 'FULFILLED', 'FAILED menahan');
    b = await book(fx, o.fulfillmentIds[1]);
    await completeJob();
    assert.equal(await orderStatus(o.orderId), 'FULFILLED', 'BOOKED menahan');
    await deliver(fx, b, 6);
    await completeJob();
    assert.equal(await orderStatus(o.orderId), 'FULFILLED', 'baru 6 hari sejak paket terakhir');
    await force(`UPDATE shipments SET delivered_on = delivered_on - 1 WHERE id = $1`, [b.id]);
    await completeJob();
    await completeJob();
    assert.equal(await orderStatus(o.orderId), 'COMPLETED');
    const { rows } = await q(
      `SELECT from_status, reason, actor_type FROM order_status_history
        WHERE order_id = $1 AND to_status = 'COMPLETED'`,
      [o.orderId],
    );
    assert.deepEqual(rows, [
      { from_status: 'FULFILLED', reason: 'AUTO_COMPLETED', actor_type: 'SYSTEM' },
    ]);
    assert.deepEqual(
      (await eventsOf(o.orderId)).filter((e) => e.event_name === 'order.completed'),
      [{ event_name: 'order.completed', payload: { orderId: o.orderId } }],
    );
  });

  it('PICKUP dari handover terakhir; N = 0; kembali ke pengirim menahan', async () => {
    const fx = await payCompany();
    const p = await shippedOrder(fx, { flat: false, split: true });
    await completeJob();
    assert.equal(await orderStatus(p.orderId), 'FULFILLED');
    // Tanggal handover dihitung di zona company (WIB): 00.01 masih hari sebelumnya di UTC.
    const handedAt = (days, at) =>
      force(
        `UPDATE fulfillments f SET handed_over_at =
            (((now() AT TIME ZONE c.timezone)::date - $2::int) + $3::time) AT TIME ZONE c.timezone
           FROM companies c WHERE c.id = f.company_id AND f.order_id = $1`,
        [p.orderId, days, at],
      );
    await handedAt(6, '00:01');
    await completeJob();
    assert.equal(await orderStatus(p.orderId), 'FULFILLED', 'baru 6 hari');
    await handedAt(7, '23:59');
    await completeJob();
    assert.equal(await orderStatus(p.orderId), 'COMPLETED');

    await setParam(fx, 'order.completion_days_after_delivery', 0);
    const o = await shippedOrder(fx);
    await deliver(fx, await book(fx, o.fulfillmentIds[0]));
    const r = await shippedOrder(fx);
    await markShipmentReturned(ship(fx), smut(await book(fx, r.fulfillmentIds[0]), REASON));
    await completeJob();
    assert.equal(await orderStatus(o.orderId), 'COMPLETED', 'N = 0');
    assert.equal(await orderStatus(r.orderId), 'FULFILLED');
  });

  it('PARTIALLY_FULFILLED tidak selesai; setelah sisanya dibatalkan → selesai', async () => {
    const fx = await payCompany();
    const o = await shippedOrder(fx, { split: true, handOver: false });
    const f = await getFulfillment(ship(fx), { fulfillmentId: o.fulfillmentIds[0] });
    await handOverFulfillment(ship(fx), mut(await allocateFulfillment(ship(fx), mut(f))));
    await handedAgo(o.orderId, 30);
    await deliver(fx, await book(fx, f.id), 20);
    await completeJob();
    assert.equal(await orderStatus(o.orderId), 'PARTIALLY_FULFILLED');
    const { rows } = await q(
      `SELECT o.updated_at, l.id FROM orders o JOIN order_lines l ON l.order_id = o.id WHERE o.id = $1`,
      [o.orderId],
    );
    await cancelOrderLines(staff(fx, [...SHP, 'order.cancel@COMPANY']), {
      orderId: o.orderId,
      expectedUpdatedAt: rows[0].updated_at.toISOString(),
      lines: [{ orderLineId: rows[0].id, qty: '1' }],
      reason: 'Sisa dibatalkan',
      idempotencyKey: randomUUID(),
    });
    assert.equal(await orderStatus(o.orderId), 'FULFILLED');
    await completeJob();
    assert.equal(await orderStatus(o.orderId), 'COMPLETED');
  });

  it('koreksi ASSUMED bersamaan dengan job: hasil konsisten; order lain tidak terhalang', async () => {
    const fx = await payCompany();
    const stuck = await shippedOrder(fx);
    const pairs = [];
    for (let i = 0; i < 3; i += 1) {
      const o = await shippedOrder(fx);
      const s = await book(fx, o.fulfillmentIds[0]);
      await bookedAgo(fx, s.id, 9);
      pairs.push({ o, s });
    }
    await deliverJob();
    for (const { s } of pairs) {
      await force(`UPDATE shipments SET delivered_on = delivered_on - 8 WHERE id = $1`, [s.id]);
    }
    const now = await Promise.all(pairs.map(({ s }) => get(fx, s.id)));
    const [, ...marks] = await Promise.allSettled([
      completeJob(),
      ...now.map((s) => markShipmentFailed(ship(fx), smut(s, REASON))),
    ]);
    assert.ok(
      marks.every((m) => m.status === 'fulfilled'),
      'koreksi selalu boleh, sebelum atau sesudah COMPLETED',
    );
    for (const { o } of pairs) {
      const st = await orderStatus(o.orderId);
      const n = (
        await q(
          `SELECT count(*)::int AS n FROM order_status_history
            WHERE order_id = $1 AND to_status = 'COMPLETED'`,
          [o.orderId],
        )
      ).rows[0].n;
      assert.equal(n, st === 'COMPLETED' ? 1 : 0);
      assert.ok(st === 'COMPLETED' || st === 'FULFILLED');
    }
    assert.equal(await orderStatus(stuck.orderId), 'FULFILLED');
  });
});

describe('AT-SHP-08: email per paket dan halaman customer', () => {
  /** Envelope outbox satu event shipment. */
  const envelopeOf = async (shipmentId, name) =>
    (
      await q(
        `SELECT payload FROM outbox_events WHERE aggregate_id = $1 AND event_type = $2
          ORDER BY recorded_at DESC LIMIT 1`,
        [shipmentId, name],
      )
    ).rows[0].payload;
  const consume = async (shipmentId, name) =>
    handleNotificationEvent(pool, SECRETS.identityKey, await envelopeOf(shipmentId, name));
  const sendAll = async (fx) => {
    const f = fakeSender();
    await runNotificationSendJob(pool, sendDeps(f.sender));
    return f.sent.filter((m) => m.tags.some((t) => t.value === fx.co));
  };
  const deliveryOf = async (shipmentId, template) =>
    (
      await q(
        `SELECT status, last_error FROM notification_deliveries
          WHERE shipment_id = $1 AND template_key = $2`,
        [shipmentId, template],
      )
    ).rows;

  it('dua paket: tiap email memuat resinya sendiri, sekali, tanpa alamat; kirim ulang email baru', async () => {
    const fx = await payCompany();
    const o = await shippedOrder(fx, { split: true });
    const a = await book(fx, o.fulfillmentIds[0], { trackingNumber: 'PAKET-AAA' });
    const b = await book(fx, o.fulfillmentIds[1], {
      trackingNumber: 'PAKET-BBB',
      courierCode: 'OTHER',
      courierName: 'Kargo <b>Jaya</b>',
    });
    for (const s of [a, b]) {
      assert.deepEqual(await consume(s.id, 'shipment.booked'), { created: 1 });
      assert.deepEqual(await consume(s.id, 'shipment.booked'), { created: 0 });
    }
    const sent = await sendAll(fx);
    assert.equal(sent.length, 2);
    const mail = (resi) => sent.find((m) => m.text.includes(resi));
    assert.ok(mail('PAKET-AAA') !== mail('PAKET-BBB'));
    assert.equal(mail('PAKET-AAA').text.includes('PAKET-BBB'), false);
    assert.match(mail('PAKET-AAA').subject, /dikirim$/);
    assert.match(mail('PAKET-AAA').text, /Kopi Gayo \(250 g\) × 1\n/);
    assert.ok(mail('PAKET-BBB').html.includes('Kargo &lt;b&gt;Jaya&lt;/b&gt;'));
    for (const m of sent) {
      for (const secret of [ADDRESS.line1, ADDRESS.postalCode, '81234567890']) {
        assert.equal(`${m.subject}${m.text}${m.html}`.includes(secret), false, secret);
      }
    }
    // Gagal lalu kirim ulang: tanpa email gagal, email baru untuk resi baru.
    await markShipmentFailed(ship(fx), smut(a, REASON));
    assert.equal(await consume(a.id, 'shipment.status_changed'), 'SKIPPED');
    const c = await book(fx, o.fulfillmentIds[0], { trackingNumber: 'PAKET-CCC' });
    await consume(c.id, 'shipment.booked');
    const again = await sendAll(fx);
    assert.equal(again.length, 1);
    assert.ok(again[0].text.includes('PAKET-CCC'));
  });

  it('dibatalkan atau dikoreksi sebelum terkirim → OBSOLETE; teks ACTUAL dan ASSUMED berbeda', async () => {
    const fx = await payCompany();
    const x = await book(fx, (await shippedOrder(fx)).fulfillmentIds[0]);
    await consume(x.id, 'shipment.booked');
    await cancelShipment(ship(fx), smut(x, REASON));
    assert.deepEqual(await sendAll(fx), []);
    assert.deepEqual(await deliveryOf(x.id, 'order_shipped'), [
      { status: 'FAILED', last_error: 'OBSOLETE' },
    ]);

    const actual = await book(fx, (await shippedOrder(fx)).fulfillmentIds[0]);
    await deliver(fx, actual);
    await consume(actual.id, 'shipment.status_changed');
    const [m1] = await sendAll(fx);
    assert.match(m1.subject, /sudah sampai$/);
    assert.equal(m1.subject.includes('diperkirakan'), false);

    const guess = await book(fx, (await shippedOrder(fx)).fulfillmentIds[0]);
    const wrong = await book(fx, (await shippedOrder(fx)).fulfillmentIds[0]);
    for (const s of [guess, wrong]) await bookedAgo(fx, s.id, 9);
    await deliverJob();
    for (const s of [guess, wrong]) await consume(s.id, 'shipment.status_changed');
    assert.equal(
      await handleNotificationEvent(
        pool,
        SECRETS.identityKey,
        await envelopeOf(guess.id, 'shipment.delivered_assumed'),
      ),
      'SKIPPED',
      'satu email, bukan dua',
    );
    await markShipmentFailed(ship(fx), smut(await get(fx, wrong.id), REASON));
    const sent = await sendAll(fx);
    assert.equal(sent.length, 1);
    assert.match(sent[0].subject, /diperkirakan sudah sampai$/);
    assert.match(sent[0].text, /hubungi Toko/);
    assert.deepEqual(await deliveryOf(wrong.id, 'order_delivered'), [
      { status: 'FAILED', last_error: 'OBSOLETE' },
    ]);
  });

  it('order.view: paket tanpa CANCELLED dan tanpa alasan; setelah COMPLETED tetap terbuka', async () => {
    const fx = await payCompany();
    const o = await shippedOrder(fx, { split: true });
    const view = () => viewGuestOrder(sfCall(fx.site), { orderToken: o.orderToken });
    assert.deepEqual((await view()).shipments, []);
    const wrong = await book(fx, o.fulfillmentIds[0], { trackingNumber: 'SALAH-001' });
    await cancelShipment(ship(fx), smut(wrong, REASON));
    const a = await book(fx, o.fulfillmentIds[0], { trackingNumber: 'BENAR-001' });
    await markShipmentFailed(ship(fx), smut(a, REASON));
    await book(fx, o.fulfillmentIds[1], { courierCode: 'SELF', trackingNumber: undefined });
    const v = await view();
    assert.deepEqual(
      v.shipments.map((s) => [s.courier, s.trackingNumber, s.status]),
      [
        ['JNE', 'BENAR-001', 'FAILED'],
        ['Diantar toko', null, 'BOOKED'],
      ],
    );
    assert.equal(JSON.stringify(v).includes(REASON.reason), false);
    await q(`UPDATE orders SET status = 'COMPLETED' WHERE id = $1`, [o.orderId]);
    await q(
      `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, from_status, to_status,
          reason, actor_type) VALUES ($1, $2, $3, $4, 'FULFILLED', 'COMPLETED', 'AUTO_COMPLETED', 'SYSTEM')`,
      [randomUUID(), fx.tenantId, fx.co, o.orderId],
    );
    assert.equal((await view()).status, 'COMPLETED');
    // Tautan customer berhenti 30 hari setelah selesai (`09` §3.3).
    const at = (days) =>
      viewGuestOrder(
        { ...sfCall(fx.site), at: new Date(Date.now() + days * 86_400_000) },
        { orderToken: o.orderToken },
      );
    assert.equal((await at(29.9)).status, 'COMPLETED');
    await assert.rejects(at(30.1), (e) => e.code === 'NOT_FOUND');
  });
});
