/**
 * R1a S9 — refund sebelum handover (kontrak docs/contracts/r1a/12-kontrak-refund.md;
 * FR-018, FR-082, FR-086, DEC-R1A-52..61).
 *
 *   AT-RFD-02  Porsi ongkir per alasan; refund berporsi NULL dan titipan belum lengkap.
 *   AT-RFD-03  Rekening disamarkan, diaudit, tidak tersimpan di tempat lain; DESTINATION_CHANGED.
 *   AT-RFD-04  Dua orang dengan satu, dua, tiga pemegang; FAILED lalu ganti rekening [K].
 *   AT-RFD-05  P-04 per alasan; Σ titipan terbuka = GL [K]; kebijakan belum disahkan.
 *   AT-RFD-06  Sisa pembulatan order campuran, urutan persetujuan mana pun.
 *   AT-RFD-07  P-07; REFUND_PAYABLE 0; status payment.
 *   AT-RFD-08  FAILED → rekening baru → setujui ulang → PAID.
 *   AT-RFD-09  Setelah PARTIALLY_REFUNDED: batal qty dan handover tetap berjalan.
 *   AT-RFD-10  Bukti: isi, refund lain, status, duplikat.
 *   AT-RFD-11  Konkurensi [K].
 *   AT-RFD-12  Company lain, permission, daftar.
 *
 * Data sintetis. Prasyarat: migration 0001…0024, role app_rw.
 */
/* global process, Buffer, URL, setTimeout */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  STRICT_POLICY_GATE,
  allocateFulfillment,
  approveRefund,
  cancelOrder,
  cancelOrderLines,
  configurePolicyGate,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  exportOpenDeposits,
  getFulfillment,
  getRefund,
  handOverFulfillment,
  handleNotificationEvent,
  listRefunds,
  markRefundFailed,
  markRefundPaid,
  openDepositsReport,
  placeGuestOrder,
  recordReceipt,
  refundDestination,
  refundProofViewUrl,
  runNotificationSendJob,
  runPaymentExpiryJob,
  seedRegistry,
  setCartLine,
  setRefundDestination,
  splitFulfillmentFlow,
  uploadGuestProof,
  uploadRefundProof,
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
  { flat = false, receipts = null, late = false, status = 'CONFIRMED' } = {},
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
  assert.equal(r.orderStatus, status);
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

const CANCEL = ['order.cancel@COMPANY'];
const FIN = ['refund.read@COMPANY', 'refund.approve@COMPANY', 'refund.markPaid@COMPANY'];

/** Pemegang izin nyata (role + assignment COMPANY); hitungan pemegang membaca DB. */
async function person(fx, permissions = FIN, { status = 'ACTIVE', member = 'ACTIVE' } = {}) {
  const userId = randomUUID();
  await q(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $3, $4)`,
    [userId, `p-${userId.slice(0, 8)}@contoh.test`, `Orang ${userId.slice(0, 4)}`, status],
  );
  await q(
    `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
     VALUES ($1, $2, $3, 'ACTIVE', $4)`,
    [randomUUID(), fx.tenantId, userId, ACTOR],
  );
  await q(
    `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), fx.tenantId, fx.co, userId, member, ACTOR],
  );
  const roleId = randomUUID();
  await q(`INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`, [
    roleId,
    fx.tenantId,
    `RF_${roleId.slice(0, 8)}`,
    ACTOR,
  ]);
  for (const g of permissions) {
    const [key, scope] = g.split('@');
    await q(
      `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), fx.tenantId, roleId, key, scope, ACTOR],
    );
  }
  await q(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type,
        created_by)
     VALUES ($1, $2, $3, $4, $5, 'COMPANY', $6)`,
    [randomUUID(), fx.tenantId, fx.co, userId, roleId, ACTOR],
  );
  return { userId, call: staff({ ...fx, userId }, permissions) };
}

/** Company dengan `n` pemegang izin refund: fx.a, fx.b, fx.c. */
async function refundCompany(n = 2) {
  const fx = await payCompany();
  for (const k of ['a', 'b', 'c'].slice(0, n)) fx[k] = await person(fx);
  return fx;
}

const as = (fx, p, perms) => staff({ ...fx, userId: p.userId ?? p }, perms);
const version = async (id) =>
  (await q(`SELECT updated_at FROM refunds WHERE id = $1`, [id])).rows[0].updated_at.toISOString();

async function setDest(p, refundId, over = {}) {
  const r = await setRefundDestination(p.call, {
    refundId,
    bankName: 'Bank Contoh',
    accountNumber: '9876-5432 10',
    accountHolder: 'Budi Santoso',
    expectedUpdatedAt: await version(refundId),
    ...over,
  });
  return r.destinationId;
}

async function approve(p, refundId, over = {}) {
  const { rows } = await q(
    `SELECT id FROM refund_destinations WHERE refund_id = $1 ORDER BY version DESC LIMIT 1`,
    [refundId],
  );
  return approveRefund(p.call, {
    refundId,
    destinationId: rows[0]?.id ?? randomUUID(),
    expectedUpdatedAt: await version(refundId),
    idempotencyKey: randomUUID(),
    ...over,
  });
}

async function proofFor(p, refundId, bytes = jpeg()) {
  const r = await uploadRefundProof(p.call, {
    refundId,
    idempotencyKey: randomUUID(),
    readBody: async () => bytes,
  });
  return r.proofId;
}

const today = async (fx) =>
  (
    await q(
      `SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM-DD') AS d FROM companies
        WHERE id = $1`,
      [fx.co],
    )
  ).rows[0].d;

async function markPaid(fx, p, refundId, over = {}) {
  return markRefundPaid(p.call, {
    refundId,
    cashBankAccountId: fx.bank,
    transferredOn: await today(fx),
    proofId: over.proofId ?? (await proofFor(p, refundId)),
    expectedUpdatedAt: await version(refundId),
    idempotencyKey: randomUUID(),
    ...over,
  });
}

const fail = async (p, refundId) =>
  markRefundFailed(p.call, {
    refundId,
    reason: 'Ditolak bank',
    expectedUpdatedAt: await version(refundId),
    idempotencyKey: randomUUID(),
  });

const cancel = (fx, by, orderId) =>
  cancelOrder(as(fx, by, CANCEL), {
    orderId,
    reason: 'Permintaan customer',
    idempotencyKey: randomUUID(),
  });

async function cancelLines(fx, by, orderId, lines) {
  const { rows } = await q(`SELECT updated_at FROM orders WHERE id = $1`, [orderId]);
  return cancelOrderLines(as(fx, by, CANCEL), {
    orderId,
    lines: lines.map(([orderLineId, qty]) => ({ orderLineId, qty })),
    expectedUpdatedAt: rows[0].updated_at.toISOString(),
    reason: 'Stok rusak',
    idempotencyKey: randomUUID(),
  });
}

const lineOf = async (orderId) =>
  (await q(`SELECT id FROM order_lines WHERE order_id = $1 ORDER BY line_no`, [orderId])).rows.map(
    (r) => r.id,
  );

const refundRow = async (id) => (await q(`SELECT * FROM refunds WHERE id = $1`, [id])).rows[0];
const refundsOf = async (orderId) =>
  (await q(`SELECT * FROM refunds WHERE order_id = $1 ORDER BY created_at, id`, [orderId])).rows;
const paymentStatus = async (orderId) =>
  (await q(`SELECT status FROM payments WHERE order_id = $1`, [orderId])).rows[0].status;

async function journal(sourceId, purpose) {
  const { rows } = await q(
    `SELECT l.posting_purpose_line AS purpose, l.debit::text, l.credit::text
       FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id
      WHERE e.source_id = $1 AND e.posting_purpose = $2 ORDER BY l.line_no`,
    [sourceId, purpose],
  );
  return Object.fromEntries(rows.map((r) => [r.purpose, Number(r.debit) - Number(r.credit)]));
}

/** Saldo GL (kredit − debit) satu purpose untuk semua jurnal order. */
async function balance(orderId, purpose) {
  const { rows } = await q(
    `SELECT coalesce(sum(l.credit - l.debit), 0)::text AS v
       FROM journal_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE l.posting_purpose_line = $2 AND (
        e.source_id IN (SELECT id FROM sales_invoices WHERE order_id = $1)
        OR e.source_id IN (SELECT id FROM refunds WHERE order_id = $1)
        OR e.id IN (SELECT r.journal_entry_id FROM payment_receipts r
                      JOIN payments p ON p.id = r.payment_id WHERE p.order_id = $1))`,
    [orderId, purpose],
  );
  return Number(rows[0].v);
}

const heldShipping = async (orderId) =>
  Number(
    (
      await q(
        `SELECT coalesce(sum(CASE entry_type WHEN 'COLLECTED' THEN amount ELSE -amount END), 0) AS v
           FROM shipping_pass_through_entries WHERE order_id = $1`,
        [orderId],
      )
    ).rows[0].v,
  );

const noStock = (fx, price = '25000') => sku(fx, { price, track: false });

async function order(fx, { price = '25000', qty = 1, ...opts } = {}) {
  return paidOrder(fx, [{ skuId: await noStock(fx, price), qty, price }], opts);
}

/** Order yang dibatalkan; pembuat refund = `by` (staf). */
async function cancelledOrder(fx, by, opts = {}) {
  const o = await order(fx, opts);
  const { refundId } = await cancel(fx, by, o.orderId);
  return { ...o, refundId };
}

/** Alur lengkap sampai PAID dengan orang yang sah: setter mengisi, approver, setter membayar. */
async function complete(fx, refundId, { setter = fx.a, approver = fx.b, payer = fx.a } = {}) {
  await setDest(setter, refundId);
  await approve(approver, refundId);
  return markPaid(fx, payer, refundId);
}

async function same(promise, label) {
  const e = await rejectsCode(promise, 'FORBIDDEN', label);
  assert.equal(e.details?.reason, 'SAME_PERSON', label);
}
async function reason(promise, code, expected, label = expected) {
  const e = await rejectsCode(promise, code, label);
  assert.equal(e.details?.reason, expected, label);
  return e;
}

/** Pembuat staf di luar pemegang izin refund. */
const outsider = (fx) => fx.userId;

describe('AT-RFD-02/05 porsi ongkir dan P-04', () => {
  it('ORDER_CANCELLED: titipan penuh, deposit dan titipan order kembali 0', async () => {
    const fx = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx), { flat: true });
    assert.equal(Number((await refundRow(o.refundId)).shipping_amount), 15000);
    await setDest(fx.a, o.refundId);
    const d = await getRefund(fx.b.call, { refundId: o.refundId });
    assert.deepEqual(
      [d.approvalImpact.deposit, d.approvalImpact.shipping, d.approvalImpact.payable].map(Number),
      [25000, 15000, 40000],
    );
    await approve(fx.b, o.refundId);
    assert.deepEqual(await journal(o.refundId, 'P-04'), {
      CUSTOMER_DEPOSIT: 25000,
      SHIPPING_PASS_THROUGH: 15000,
      REFUND_PAYABLE: -40000,
    });
    assert.equal(await heldShipping(o.orderId), 0);
    assert.equal(await balance(o.orderId, 'SHIPPING_PASS_THROUGH'), 0);
    assert.equal(await balance(o.orderId, 'CUSTOMER_DEPOSIT'), 0);
    assert.equal(await balance(o.orderId, 'REFUND_PAYABLE'), 40000);
  });

  it('OVERPAYMENT porsi 0; batal sesudahnya membawa titipan; titipan = GL di setiap langkah', async () => {
    const fx = await refundCompany();
    const o = await order(fx, { flat: true, receipts: [10000, 35000] });
    const [over] = await refundsOf(o.orderId);
    assert.deepEqual(
      [over.reason, Number(over.amount), Number(over.shipping_amount)],
      ['OVERPAYMENT', 5000, 0],
    );
    await setDest(fx.a, over.id);
    await approve(fx.b, over.id);
    assert.deepEqual(await journal(over.id, 'P-04'), {
      CUSTOMER_DEPOSIT: 5000,
      REFUND_PAYABLE: -5000,
    });
    assert.equal(await balance(o.orderId, 'SHIPPING_PASS_THROUGH'), await heldShipping(o.orderId));
    const { refundId } = await cancel(fx, outsider(fx), o.orderId);
    await setDest(fx.a, refundId);
    await approve(fx.b, refundId);
    assert.deepEqual(await journal(refundId, 'P-04'), {
      CUSTOMER_DEPOSIT: 25000,
      SHIPPING_PASS_THROUGH: 15000,
      REFUND_PAYABLE: -40000,
    });
    assert.equal(await balance(o.orderId, 'CUSTOMER_DEPOSIT'), 0);
    assert.equal(await heldShipping(o.orderId), 0);
  });

  it('LINE_CANCELLED bertahap: hanya pembatalan terakhir membawa ongkir', async () => {
    const fx = await refundCompany();
    const o = await order(fx, { flat: true, qty: 2 });
    const [line] = await lineOf(o.orderId);
    await cancelLines(fx, outsider(fx), o.orderId, [[line, '1']]);
    await cancelLines(fx, outsider(fx), o.orderId, [[line, '1']]);
    const rows = await refundsOf(o.orderId);
    assert.deepEqual(
      rows.map((r) => [r.reason, Number(r.amount), Number(r.shipping_amount)]),
      [
        ['LINE_CANCELLED', 25000, 0],
        ['LINE_CANCELLED', 40000, 15000],
      ],
    );
    for (const r of rows) {
      await setDest(fx.a, r.id);
      await approve(fx.b, r.id);
    }
    assert.equal(await balance(o.orderId, 'CUSTOMER_DEPOSIT'), 0);
    assert.equal(await heldShipping(o.orderId), 0);
  });

  it('Refund kode lama (porsi NULL) = porsi kode baru, termasuk refund order yang lain', async () => {
    const fx = await refundCompany();
    const o = await order(fx, { flat: true, qty: 2 });
    const [line] = await lineOf(o.orderId);
    await cancelLines(fx, outsider(fx), o.orderId, [[line, '1']]);
    await cancelLines(fx, outsider(fx), o.orderId, [[line, '1']]);
    const rows = await refundsOf(o.orderId);
    await force(`UPDATE refunds SET shipping_amount = NULL WHERE order_id = $1`, [o.orderId]);
    await setDest(fx.a, rows[0].id);
    await approve(fx.b, rows[0].id);
    assert.deepEqual(
      (await refundsOf(o.orderId)).map((r) => Number(r.shipping_amount)),
      [0, 15000],
    );

    // Batal sebagian pada order yang masih berjalan: titipan tetap untuk pengiriman.
    const open = await order(fx, { flat: true, qty: 2 });
    const [first] = await lineOf(open.orderId);
    const c = await cancelLines(fx, outsider(fx), open.orderId, [[first, '1']]);
    await force(`UPDATE refunds SET shipping_amount = NULL WHERE id = $1`, [c.refundId]);
    await setDest(fx.a, c.refundId);
    await approve(fx.b, c.refundId);
    assert.equal(Number((await refundRow(c.refundId)).shipping_amount), 0);
    assert.equal(await heldShipping(open.orderId), 15000);
  });

  it('Titipan belum lengkap: pembatalan tetap berhasil, persetujuan ditolak sampai lengkap', async () => {
    const fx = await refundCompany();
    const o = await order(fx, { flat: true });
    await force(`DELETE FROM shipping_pass_through_entries WHERE order_id = $1`, [o.orderId]);
    const { refundId } = await cancel(fx, outsider(fx), o.orderId);
    assert.equal((await refundRow(refundId)).shipping_amount, null);
    await setDest(fx.a, refundId);
    const d = await getRefund(fx.b.call, { refundId });
    assert.deepEqual([d.shippingAmount, d.approvalImpact], [null, null]);
    assert.equal(d.actions.approve.reason, 'PASS_THROUGH_MISMATCH');
    await reason(approve(fx.b, refundId), 'INTERNAL_ERROR', 'PASS_THROUGH_MISMATCH');
    assert.equal((await refundRow(refundId)).status, 'REQUESTED');
    // Skrip susulan S7b yang sebenarnya (deployment 13.4).
    const script = readFileSync(
      new URL('../../../db/scripts/backfill-shipping-collected.sql', import.meta.url),
      'utf8',
    );
    await q(script.replace(/^\\.*$/gm, ''));
    await approve(fx.b, refundId);
    assert.equal(Number((await refundRow(refundId)).shipping_amount), 15000);
  });

  it('Alokasi receipt lama (sebelum DEF-R1A-89) mengikuti jurnal, bukan rumus sekarang', async () => {
    const fx = await refundCompany();
    const o = await order(fx, { flat: true, receipts: [13333, 13333, 13333, 1] });
    // Receipt ketiga dahulu dialokasikan 4999, bukan 5001: jurnal dan titipan sama-sama 14998.
    const { rows } = await q(
      `SELECT r.id, r.journal_entry_id FROM payment_receipts r JOIN payments p ON p.id = r.payment_id
        WHERE p.order_id = $1 ORDER BY r.recorded_at LIMIT 1 OFFSET 2`,
      [o.orderId],
    );
    await force(
      `UPDATE journal_lines SET credit = credit + CASE posting_purpose_line
          WHEN 'SHIPPING_PASS_THROUGH' THEN -2 ELSE 2 END
        WHERE journal_entry_id = $1 AND credit > 0`,
      [rows[0].journal_entry_id],
    );
    await force(
      `UPDATE shipping_pass_through_entries SET amount = amount - 2 WHERE source_id = $1`,
      [rows[0].id],
    );
    const { refundId } = await cancel(fx, outsider(fx), o.orderId);
    await setDest(fx.a, refundId);
    await approve(fx.b, refundId);
    assert.equal((await journal(refundId, 'P-04')).SHIPPING_PASS_THROUGH, 14998);
    assert.equal(await balance(o.orderId, 'CUSTOMER_DEPOSIT'), 0);
    assert.equal(await heldShipping(o.orderId), 0);
  });

  it('Late payment dengan ongkir: UNRESERVABLE, dan OUT_OF_WINDOW lunas serta parsial', async () => {
    const fx = await refundCompany();
    const cases = [
      ['LATE_PAYMENT_UNRESERVABLE', '40000', { unreservable: true }],
      ['LATE_PAYMENT_OUT_OF_WINDOW', '40000', {}],
      ['LATE_PAYMENT_OUT_OF_WINDOW', '10000', {}],
      ['LATE_PAYMENT_OUT_OF_WINDOW', '45000', {}],
    ];
    for (const [why, amount, opts] of cases) {
      const o = await lateRefund(fx, amount, { flat: true, ...opts });
      const [r] = await refundsOf(o.orderId);
      assert.deepEqual([r.reason, Number(r.amount)], [why, Number(amount)]);
      assert.equal(Number(r.shipping_amount), await heldShipping(o.orderId));
      assert.ok(Number(r.shipping_amount) > 0);
      await complete(fx, r.id);
      assert.equal(await heldShipping(o.orderId), 0);
      for (const p of ['CUSTOMER_DEPOSIT', 'SHIPPING_PASS_THROUGH', 'REFUND_PAYABLE'])
        assert.equal(await balance(o.orderId, p), 0, `${why} ${amount}: ${p}`);
      assert.equal(await paymentStatus(o.orderId), 'REFUNDED');
    }
  });

  it('Kebijakan belum disahkan → ditolak tanpa sisa', async () => {
    const fx = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx), { flat: true });
    await setDest(fx.a, o.refundId);
    await force(`DELETE FROM company_policy_approvals WHERE company_id = $1`, [fx.co]);
    await assert.rejects(approve(fx.b, o.refundId));
    assert.equal((await refundRow(o.refundId)).status, 'REQUESTED');
    assert.deepEqual(await journal(o.refundId, 'P-04'), {});
    assert.equal(await heldShipping(o.orderId), 15000);
  });
});

describe('AT-RFD-03 rekening tujuan', () => {
  it('Disamarkan, diaudit per panggilan, dan tidak tersimpan di tempat lain', async () => {
    const fx = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx));
    const before = await version(o.refundId);
    const set = await setRefundDestination(fx.a.call, {
      refundId: o.refundId,
      bankName: ' Bank  Contoh ',
      accountNumber: '9876.5432-10',
      accountHolder: 'Budi Santoso',
      expectedUpdatedAt: before,
    });
    assert.equal(set.accountNumberLast4, '3210');
    // Kiriman ulang: tanpa versi kedua.
    await reason(
      setDest(fx.a, o.refundId, { expectedUpdatedAt: before }),
      'CONFLICT',
      'STALE_REFUND',
    );
    const d = await getRefund(fx.b.call, { refundId: o.refundId });
    assert.equal(d.destination.accountNumberLast4, '3210');
    const list = await listRefunds(fx.b.call, {});
    for (const x of [set, d, list]) {
      assert.ok(!JSON.stringify(x).includes('9876543210'), 'nomor lengkap');
      assert.ok(!JSON.stringify(x).includes('Budi Santoso'), 'nama lengkap');
    }
    for (let i = 0; i < 2; i += 1) {
      const full = await refundDestination(fx.b.call, { refundId: o.refundId });
      assert.deepEqual([full.bankName, full.accountNumber], ['Bank Contoh', '9876543210']);
    }
    await approve(fx.b, o.refundId);
    await fail(fx.a, o.refundId);
    const { rows: audits } = await q(
      `SELECT count(*)::int AS n FROM audit_logs
        WHERE resource_id = $1 AND action = 'refund.destination_viewed'`,
      [o.refundId],
    );
    assert.equal(audits[0].n, 2);
    for (const t of ['audit_logs', 'outbox_events', 'refund_events', 'idempotency_records']) {
      const { rows } = await q(
        `SELECT count(*)::int AS n FROM ${t} x
          WHERE x.tenant_id = $1 AND (x::text LIKE '%9876543210%' OR x::text LIKE '%Budi Santoso%')`,
        [fx.tenantId],
      );
      assert.equal(rows[0].n, 0, t);
    }
    const { rows: keys } = await q(
      `SELECT count(*)::int AS n FROM idempotency_records
        WHERE tenant_id = $1 AND operation LIKE 'refund.setDestination%'`,
      [fx.tenantId],
    );
    assert.equal(keys[0].n, 0);
  });

  it('Rekening diganti setelah dilihat → DESTINATION_CHANGED; validasi; hak', async () => {
    const fx = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx));
    await reason(approve(fx.b, o.refundId), 'VALIDATION_FAILED', 'DESTINATION_REQUIRED');
    const first = await setDest(fx.a, o.refundId);
    await setDest(fx.a, o.refundId, { accountNumber: '11112222' });
    await reason(
      approve(fx.b, o.refundId, { destinationId: first }),
      'CONFLICT',
      'DESTINATION_CHANGED',
    );
    for (const over of [
      { accountNumber: '1234' },
      { accountNumber: '12345x' },
      { accountNumber: '１２３４５６' },
      { bankName: 'B' },
      { accountHolder: 'Budi\nSantoso' },
    ])
      await rejectsCode(setDest(fx.a, o.refundId, over), 'VALIDATION_FAILED', JSON.stringify(over));
    const reader = await person(fx, ['refund.read@COMPANY']);
    await rejectsCode(
      refundDestination(reader.call, { refundId: o.refundId }),
      'FORBIDDEN',
      'baca',
    );
    await rejectsCode(setDest(reader, o.refundId), 'FORBIDDEN', 'isi');
    const d = await getRefund(reader.call, { refundId: o.refundId });
    assert.equal(d.actions.viewSensitive, false);
    assert.equal(d.actions.approve.reason, 'PERMISSION');
  });
});

describe('AT-RFD-04 aturan dua orang [K]', () => {
  it('Refund sistem: pengisi tidak menyetujui, penyetuju tidak membayar', async () => {
    const fx = await refundCompany(2);
    const o = await cancelledOrder(fx, outsider(fx));
    await force(
      `UPDATE refunds SET created_actor_type = 'SYSTEM', created_by_user_id = NULL WHERE id = $1`,
      [o.refundId],
    );
    await setDest(fx.a, o.refundId);
    await same(approve(fx.a, o.refundId), 'pengisi menyetujui');
    assert.equal(
      (await getRefund(fx.a.call, { refundId: o.refundId })).actions.approve.reason,
      'SAME_PERSON',
    );
    await approve(fx.b, o.refundId);
    await same(markPaid(fx, fx.b, o.refundId), 'penyetuju membayar');
    await markPaid(fx, fx.a, o.refundId);
    const r = await refundRow(o.refundId);
    assert.deepEqual([r.approval_flag, r.payment_flag], [null, null]);
  });

  it('Pembuat staf dengan dua pemegang: pembuat tidak menyetujui; penyetuju boleh membayar', async () => {
    const fx = await refundCompany(2);
    const o = await cancelledOrder(fx, fx.a);
    await setDest(fx.a, o.refundId);
    await same(approve(fx.a, o.refundId), 'pembuat menyetujui');
    await approve(fx.b, o.refundId);
    await markPaid(fx, fx.b, o.refundId);
  });

  it('Pengisi = satu-satunya pemegang selain pembuat: SELF_APPROVED, lalu orang lain membayar', async () => {
    const fx = await refundCompany(2);
    const o = await cancelledOrder(fx, fx.a);
    await setDest(fx.b, o.refundId);
    await same(approve(fx.a, o.refundId), 'pembuat menyetujui');
    await approve(fx.b, o.refundId);
    assert.equal((await refundRow(o.refundId)).approval_flag, 'SELF_APPROVED');
    await same(markPaid(fx, fx.b, o.refundId), 'satu orang mengisi, menyetujui, membayar');
    // FAILED → B mengganti rekening, menyetujui, tetap tidak boleh membayar.
    await fail(fx.b, o.refundId);
    await setDest(fx.b, o.refundId, { accountNumber: '55556666' });
    await approve(fx.b, o.refundId);
    await same(markPaid(fx, fx.b, o.refundId), 'sesudah ganti rekening');
    await markPaid(fx, fx.a, o.refundId);
    const { rows } = await q(
      `SELECT flags FROM audit_logs WHERE resource_id = $1 AND action = 'refund.approved'`,
      [o.refundId],
    );
    assert.deepEqual(
      rows.map((r) => r.flags),
      [['SELF_APPROVED'], ['SELF_APPROVED']],
    );
  });

  it('Tiga pemegang: pengisi ditolak karena ada orang ketiga', async () => {
    const fx = await refundCompany(3);
    const o = await cancelledOrder(fx, fx.a);
    await setDest(fx.b, o.refundId);
    await same(approve(fx.b, o.refundId), 'pengisi, ada C');
    await approve(fx.c, o.refundId);
  });

  it('Satu pemegang boleh semuanya; pengguna dan membership nonaktif tidak dihitung', async () => {
    const fx = await refundCompany(1);
    await person(fx, FIN, { status: 'DISABLED' });
    await person(fx, FIN, { member: 'SUSPENDED' });
    await person(fx, ['refund.read@COMPANY']);
    const o = await cancelledOrder(fx, fx.a);
    await setDest(fx.a, o.refundId);
    const d = await getRefund(fx.a.call, { refundId: o.refundId });
    assert.deepEqual(d.actions.approve, { allowed: true, reason: null, selfApproved: true });
    await approve(fx.a, o.refundId);
    await markPaid(fx, fx.a, o.refundId);
    const r = await refundRow(o.refundId);
    // Penyetuju = pengisi, jadi pembayarannya juga ditandai.
    assert.deepEqual([r.approval_flag, r.payment_flag], ['SELF_APPROVED', 'SELF_APPROVED']);
    const { rows } = await q(
      `SELECT flags FROM audit_logs WHERE resource_id = $1 AND action = 'refund.paid'`,
      [o.refundId],
    );
    assert.deepEqual(rows[0].flags, ['SELF_APPROVED']);
  });
});

describe('AT-RFD-06 sisa pembulatan', () => {
  /** 3 unit @ 3333.3333 (tagihan 10000): batal 1, serahkan 1, batal 1 (menutup order). */
  async function mixed(fx) {
    const o = await order(fx, { price: '3333.3333', qty: 3 });
    const [line] = await lineOf(o.orderId);
    await cancelLines(fx, outsider(fx), o.orderId, [[line, '1']]);
    const call = staff(fx, FUL);
    const [row] = await fulfillmentsOf(o.orderId);
    let f = await getFulfillment(call, { fulfillmentId: row.id });
    if (f.status === 'PENDING') f = await allocateFulfillment(call, mut(f));
    const origin = await splitFulfillmentFlow(
      call,
      mut(f, { lines: [{ fulfillmentLineId: f.lines[0].id, qty: '1' }] }),
    );
    await handOverFulfillment(call, mut(origin));
    await cancelLines(fx, outsider(fx), o.orderId, [[line, '1']]);
    return { ...o, refunds: await refundsOf(o.orderId) };
  }

  for (const reverse of [false, true]) {
    it(`Ditutup pembatalan: deposit order 0 (urutan ${reverse ? 'terbalik' : 'dibuat'})`, async () => {
      const fx = await refundCompany();
      const o = await mixed(fx);
      assert.equal(o.refunds.length, 2);
      const ids = o.refunds.map((r) => r.id);
      if (reverse) ids.reverse();
      for (const id of ids) await setDest(fx.a, id);
      await approve(fx.b, ids[0]);
      assert.equal((await journal(ids[0], 'P-04')).ROUNDING_DIFFERENCE, undefined);
      const left = await balance(o.orderId, 'CUSTOMER_DEPOSIT');
      const last = o.refunds.find((r) => r.id === ids[1]);
      await approve(fx.b, ids[1]);
      const rounding = (await journal(ids[1], 'P-04')).ROUNDING_DIFFERENCE ?? 0;
      assert.notEqual(rounding, 0, 'kasus ini harus punya sisa');
      assert.ok(Math.abs(-rounding - (left - Number(last.amount))) < 1e-6);
      assert.ok(Math.abs(await balance(o.orderId, 'CUSTOMER_DEPOSIT')) < 1e-9);
    });
  }

  it('Ditutup handover: refund yang disetujui sesudahnya tidak membulatkan lagi', async () => {
    const fx = await refundCompany();
    const o = await order(fx, { price: '3333.3333', qty: 2 });
    const [line] = await lineOf(o.orderId);
    await cancelLines(fx, outsider(fx), o.orderId, [[line, '1']]);
    const call = staff(fx, FUL);
    const [row] = await fulfillmentsOf(o.orderId);
    let f = await getFulfillment(call, { fulfillmentId: row.id });
    if (f.status === 'PENDING') f = await allocateFulfillment(call, mut(f));
    await handOverFulfillment(call, mut(f));
    const [r] = await refundsOf(o.orderId);
    await setDest(fx.a, r.id);
    await approve(fx.b, r.id);
    assert.equal((await journal(r.id, 'P-04')).ROUNDING_DIFFERENCE, undefined);
    assert.ok(Math.abs(await balance(o.orderId, 'CUSTOMER_DEPOSIT')) < 1e-9);
  });
});

describe('AT-RFD-07/08/09 pembayaran', () => {
  it('P-07, REFUND_PAYABLE 0, payment REFUNDED; replay sama', async () => {
    const fx = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx), { flat: true });
    await setDest(fx.a, o.refundId);
    await approve(fx.b, o.refundId);
    const input = {
      refundId: o.refundId,
      cashBankAccountId: fx.bank,
      transferredOn: await today(fx),
      proofId: await proofFor(fx.a, o.refundId),
      expectedUpdatedAt: await version(o.refundId),
      idempotencyKey: randomUUID(),
    };
    const { rows: cash } = await q(
      `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, created_by)
       VALUES ($1, $2, $3, 'KAS-UJI', 'CASH', 'Kas uji', $4) RETURNING id`,
      [randomUUID(), fx.tenantId, fx.co, ACTOR],
    );
    const tomorrow = new Date(Date.parse(`${await today(fx)}T00:00:00Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10);
    for (const [field, over] of [
      ['cashBankAccountId', { cashBankAccountId: cash[0].id }],
      ['cashBankAccountId', { cashBankAccountId: randomUUID() }],
      ['transferredOn', { transferredOn: tomorrow }],
    ]) {
      const e = await rejectsCode(
        markRefundPaid(fx.a.call, { ...input, ...over, idempotencyKey: randomUUID() }),
        'VALIDATION_FAILED',
        field,
      );
      assert.ok(e.details.fieldErrors[field], field);
    }
    await reason(
      markRefundPaid(fx.a.call, {
        ...input,
        expectedUpdatedAt: new Date(0).toISOString(),
        idempotencyKey: randomUUID(),
      }),
      'CONFLICT',
      'STALE_REFUND',
    );
    const r1 = await markRefundPaid(fx.a.call, input);
    assert.deepEqual(await markRefundPaid(fx.a.call, input), r1);
    assert.equal(r1.paymentStatus, 'REFUNDED');
    assert.deepEqual(await journal(o.refundId, 'P-07'), { REFUND_PAYABLE: 40000, BANK: -40000 });
    assert.equal(await balance(o.orderId, 'REFUND_PAYABLE'), 0);
    const { rows } = await q(
      `SELECT from_status, to_status FROM payment_events
        WHERE payment_id = $1 AND event_type = 'REFUND_PAID'`,
      [o.paymentId],
    );
    assert.deepEqual(rows, [{ from_status: 'PAID', to_status: 'REFUNDED' }]);
    const { rows: ev } = await q(
      `SELECT event_type FROM outbox_events WHERE aggregate_id = $1 ORDER BY event_type`,
      [o.refundId],
    );
    assert.deepEqual(
      ev.map((e) => e.event_type),
      ['refund.approved', 'refund.paid', 'refund.requested'],
    );
  });

  it('EXPIRED lunas dan parsial di luar jendela → REFUNDED; batal sebelum lunas tetap CANCELLED', async () => {
    const fx = await refundCompany();
    for (const amount of ['25000', '10000']) {
      const o = await lateRefund(fx, amount);
      const [r] = await refundsOf(o.orderId);
      assert.equal(r.reason, 'LATE_PAYMENT_OUT_OF_WINDOW');
      const paid = await complete(fx, r.id);
      assert.equal(paid.paymentStatus, 'REFUNDED', amount);
      assert.equal(await paymentStatus(o.orderId), 'REFUNDED');
      assert.equal(await balance(o.orderId, 'CUSTOMER_DEPOSIT'), 0);
    }
    const o = await unpaidOrder(fx);
    await receive(fx, o, '10000');
    const { refundId } = await cancel(fx, outsider(fx), o.orderId);
    assert.equal((await complete(fx, refundId)).paymentStatus, 'CANCELLED');
  });

  it('FAILED → rekening baru → setujui ulang → PAID: satu P-04, titipan, P-07; bukti lama ditolak', async () => {
    const fx = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx), { flat: true });
    await setDest(fx.a, o.refundId);
    await approve(fx.b, o.refundId);
    const old = await proofFor(fx.a, o.refundId);
    await fail(fx.a, o.refundId);
    await reason(
      markPaid(fx, fx.a, o.refundId, { proofId: old }),
      'INVALID_STATE_TRANSITION',
      'REFUND_STATE',
    );
    await setDest(fx.a, o.refundId, { accountNumber: '55556666' });
    await approve(fx.b, o.refundId);
    await reason(
      markPaid(fx, fx.a, o.refundId, { proofId: old }),
      'VALIDATION_FAILED',
      'PROOF_OUTDATED',
    );
    await rejectsCode(
      markPaid(fx, fx.a, o.refundId, { transferredOn: '2020-01-01' }),
      'VALIDATION_FAILED',
      'sebelum persetujuan pertama',
    );
    // Persetujuan pertama kemarin: transfer kemarin tetap dapat dicatat.
    await force(
      `UPDATE refund_events SET occurred_at = occurred_at - interval '1 day'
        WHERE id = (SELECT id FROM refund_events WHERE refund_id = $1 AND to_status = 'APPROVED'
                     ORDER BY occurred_at LIMIT 1)`,
      [o.refundId],
    );
    const yesterday = new Date(Date.parse(`${await today(fx)}T00:00:00Z`) - 86_400_000)
      .toISOString()
      .slice(0, 10);
    await markPaid(fx, fx.a, o.refundId, { transferredOn: yesterday });
    const { rows } = await q(
      `SELECT posting_purpose, count(*)::int AS n FROM journal_entries WHERE source_id = $1
        GROUP BY 1 ORDER BY 1`,
      [o.refundId],
    );
    assert.deepEqual(rows, [
      { posting_purpose: 'P-04', n: 1 },
      { posting_purpose: 'P-07', n: 1 },
    ]);
    assert.equal(await heldShipping(o.orderId), 0);
  });

  it('PARTIALLY_REFUNDED: batal qty, handover, dan batal order tetap berjalan', async () => {
    const fx = await refundCompany();
    const o = await order(fx, { qty: 3, receipts: [80000] });
    const [over] = await refundsOf(o.orderId);
    assert.equal((await complete(fx, over.id)).paymentStatus, 'PARTIALLY_REFUNDED');
    const [line] = await lineOf(o.orderId);
    const c = await cancelLines(fx, outsider(fx), o.orderId, [[line, '1']]);
    assert.equal(Number(c.refundAmount), 25000);
    const call = staff(fx, FUL);
    const [row] = await fulfillmentsOf(o.orderId);
    let f = await getFulfillment(call, { fulfillmentId: row.id });
    if (f.status === 'PENDING') f = await allocateFulfillment(call, mut(f));
    await handOverFulfillment(call, mut(f));
    assert.equal((await complete(fx, c.refundId)).paymentStatus, 'PARTIALLY_REFUNDED');
    assert.equal(await balance(o.orderId, 'CUSTOMER_DEPOSIT'), 0);

    const o2 = await order(fx, { receipts: [30000] });
    const [x] = await refundsOf(o2.orderId);
    await complete(fx, x.id);
    const { refundId } = await cancel(fx, outsider(fx), o2.orderId);
    assert.equal(Number((await refundRow(refundId)).amount), 25000);
    assert.equal((await complete(fx, refundId)).paymentStatus, 'REFUNDED');
  });
});

describe('AT-RFD-10 bukti transfer', () => {
  it('Status, isi, refund lain, duplikat, tautan', async () => {
    const fx = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx));
    await setDest(fx.a, o.refundId);
    const objects = store.objects.size;
    let read = false;
    await reason(
      uploadRefundProof(fx.a.call, {
        refundId: o.refundId,
        idempotencyKey: randomUUID(),
        readBody: async () => {
          read = true;
          return jpeg();
        },
      }),
      'INVALID_STATE_TRANSITION',
      'REFUND_STATE',
    );
    assert.equal(read, false, 'body tidak dibaca');
    await approve(fx.b, o.refundId);
    await reason(proofFor(fx.a, o.refundId, Buffer.from('halo')), 'VALIDATION_FAILED', 'FILE_TYPE');
    await reason(proofFor(fx.a, o.refundId, Buffer.alloc(0)), 'VALIDATION_FAILED', 'FILE_SIZE');
    assert.equal(store.objects.size, objects, 'tanpa object yatim');

    const bytes = jpeg();
    const key = randomUUID();
    const up = (body) =>
      uploadRefundProof(fx.a.call, {
        refundId: o.refundId,
        idempotencyKey: key,
        readBody: async () => body,
      });
    const p1 = await up(bytes);
    assert.deepEqual(await up(bytes), p1, 'replay');
    await rejectsCode(up(jpeg()), 'IDEMPOTENCY_CONFLICT', 'file lain');
    await markPaid(fx, fx.a, o.refundId, { proofId: p1.proofId });

    const o2 = await cancelledOrder(fx, outsider(fx));
    await setDest(fx.a, o2.refundId);
    await approve(fx.b, o2.refundId);
    await rejectsCode(
      markPaid(fx, fx.a, o2.refundId, { proofId: p1.proofId }),
      'NOT_FOUND',
      'bukti refund lain',
    );
    const dup = await proofFor(fx.a, o2.refundId, bytes);
    const e = await reason(
      markPaid(fx, fx.a, o2.refundId, { proofId: dup }),
      'VALIDATION_FAILED',
      'DUPLICATE_PROOF',
    );
    assert.equal(e.details.orderNumbers.length, 1);
    await markPaid(fx, fx.a, o2.refundId, { proofId: dup, duplicateReason: 'Satu transfer' });
    assert.equal((await refundRow(o2.refundId)).duplicate_override_reason, 'Satu transfer');

    const link = await refundProofViewUrl(fx.b.call, { proofId: dup });
    assert.ok(link.url.includes(`refund-proofs/${fx.tenantId}`));
    const reader = await person(fx, ['refund.read@COMPANY']);
    await rejectsCode(refundProofViewUrl(reader.call, { proofId: dup }), 'FORBIDDEN', 'baca saja');
    const { rows } = await q(
      `SELECT count(*)::int AS n FROM audit_logs WHERE resource_id = $1 AND action = 'refund.proof_viewed'`,
      [dup],
    );
    assert.equal(rows[0].n, 1);
  });

  it('Bukti ke-11 ditolak; setelah FAILED dan setujui ulang diterima lagi', async () => {
    const fx = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx));
    await setDest(fx.a, o.refundId);
    await approve(fx.b, o.refundId);
    for (let i = 0; i < 10; i += 1) await proofFor(fx.a, o.refundId);
    const objects = store.objects.size;
    await reason(proofFor(fx.a, o.refundId), 'VALIDATION_FAILED', 'PROOF_LIMIT');
    assert.equal(store.objects.size, objects, 'object dihapus');
    await fail(fx.a, o.refundId);
    await approve(fx.b, o.refundId);
    await proofFor(fx.a, o.refundId);
  });
});

describe('AT-RFD-11 konkurensi [K]', () => {
  const settled = async (promises) => {
    const out = await Promise.allSettled(promises);
    return {
      ok: out.filter((x) => x.status === 'fulfilled').length,
      errors: out.filter((x) => x.status === 'rejected').map((x) => x.reason),
    };
  };

  /** Jumlah deadlock database; `runMutation` mengulang 40P01 sehingga tidak terlihat dari hasil. */
  const deadlocks = async () =>
    Number(
      (await q(`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`)).rows[0]
        .deadlocks,
    );

  it('approve menunggu kunci order lebih dulu (urutan order → payment → refund)', async () => {
    const fx = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx));
    await setDest(fx.a, o.refundId);
    const holder = await admin.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [o.orderId]);
      const pid = (await holder.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid;
      const run = approve(fx.b, o.refundId);
      let blocked = false;
      for (let i = 0; i < 300 && !blocked; i += 1) {
        const w = await q(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))`, [
          pid,
        ]);
        blocked = w.rowCount > 0;
        if (!blocked) await new Promise((res) => setTimeout(res, 10));
      }
      assert.ok(blocked, 'approve tidak menunggu order');
      // Selama menunggu order, payment dan refund belum dikunci.
      await holder.query(`SELECT 1 FROM payments WHERE id = $1 FOR UPDATE NOWAIT`, [o.paymentId]);
      await holder.query(`SELECT 1 FROM refunds WHERE id = $1 FOR UPDATE NOWAIT`, [o.refundId]);
      await holder.query('COMMIT');
      await run;
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('Berkas sama untuk dua order dibayar bersamaan: hanya satu tanpa alasan', async () => {
    const fx = await refundCompany();
    for (let i = 0; i < 4; i += 1) {
      const bytes = jpeg();
      const pair = [];
      for (let k = 0; k < 2; k += 1) {
        const o = await cancelledOrder(fx, outsider(fx));
        await setDest(fx.a, o.refundId);
        await approve(fx.b, o.refundId);
        pair.push([o.refundId, await proofFor(fx.a, o.refundId, bytes)]);
      }
      const r = await settled(pair.map(([id, proofId]) => markPaid(fx, fx.a, id, { proofId })));
      assert.equal(r.ok, 1);
      assert.equal(r.errors[0].details.reason, 'DUPLICATE_PROOF');
    }
  });

  it('Dua approve, dua markPaid, markPaid vs markFailed: tepat satu berhasil', async () => {
    const fx = await refundCompany(3);
    const o = await cancelledOrder(fx, outsider(fx), { flat: true });
    await setDest(fx.a, o.refundId);
    const a = await settled([approve(fx.b, o.refundId), approve(fx.c, o.refundId)]);
    assert.equal(a.ok, 1);
    assert.equal(a.errors[0].details.reason, 'REFUND_STATE');
    const proofs = [await proofFor(fx.a, o.refundId), await proofFor(fx.a, o.refundId)];
    const p = await settled(proofs.map((proofId) => markPaid(fx, fx.a, o.refundId, { proofId })));
    assert.equal(p.ok, 1);
    const { rows } = await q(
      `SELECT count(*)::int AS n FROM journal_entries WHERE source_id = $1`,
      [o.refundId],
    );
    assert.equal(rows[0].n, 2);

    const o2 = await cancelledOrder(fx, outsider(fx));
    await setDest(fx.a, o2.refundId);
    await approve(fx.b, o2.refundId);
    const proofId = await proofFor(fx.a, o2.refundId);
    const m = await settled([
      markPaid(fx, fx.a, o2.refundId, { proofId }),
      fail(fx.a, o2.refundId),
    ]);
    assert.equal(m.ok, 1);
  });

  it('approve vs setDestination: rekening yang disetujui selalu yang dilihat', async () => {
    const fx = await refundCompany();
    for (let i = 0; i < 4; i += 1) {
      const o = await cancelledOrder(fx, outsider(fx));
      const seen = await setDest(fx.a, o.refundId);
      const r = await settled([
        approve(fx.b, o.refundId, { destinationId: seen }),
        setDest(fx.a, o.refundId, { accountNumber: '55556666' }),
      ]);
      assert.equal(r.ok, 1);
      const row = await refundRow(o.refundId);
      assert.ok(row.destination_id === null || row.destination_id === seen);
    }
  });

  it('markPaid vs batal qty, approve vs handover penutup, unggah vs markFailed: tanpa deadlock', async () => {
    const fx = await refundCompany();
    const known = new Set(['REFUND_STATE', 'STALE_REFUND']);
    // Pool sendiri: statistik deadlock dikirim backend paling lambat saat koneksinya ditutup.
    const own = new Pool({ connectionString: APP_URL, max: 4 });
    const before = await deadlocks();
    const via = (p) => ({ ...p, call: { ...p.call, pool: own } });
    fx.a = via(fx.a);
    fx.b = via(fx.b);
    for (let i = 0; i < 3; i += 1) {
      const o = await order(fx, { price: '3333.3333', qty: 2, receipts: [7000] });
      const [over] = await refundsOf(o.orderId);
      const [line] = await lineOf(o.orderId);
      await setDest(fx.a, over.id);
      await approve(fx.b, over.id);
      const proofId = await proofFor(fx.a, over.id);
      const one = await settled([
        markPaid(fx, fx.a, over.id, { proofId }),
        cancelLines(fx, outsider(fx), o.orderId, [[line, '1']]),
      ]);
      assert.deepEqual(one.errors, []);
      const r = (await refundsOf(o.orderId)).find((x) => x.reason === 'LINE_CANCELLED');
      await setDest(fx.a, r.id);
      const call = staff(fx, FUL);
      const [row] = await fulfillmentsOf(o.orderId);
      let f = await getFulfillment(call, { fulfillmentId: row.id });
      if (f.status === 'PENDING') f = await allocateFulfillment(call, mut(f));
      const two = await settled([approve(fx.b, r.id), handOverFulfillment(call, mut(f))]);
      assert.deepEqual(two.errors, []);
      assert.ok(Math.abs(await balance(o.orderId, 'CUSTOMER_DEPOSIT')) < 1e-9);
      const three = await settled([proofFor(fx.a, r.id), fail(fx.a, r.id)]);
      for (const e of three.errors) assert.ok(known.has(e.details?.reason), e.message);
      assert.equal((await refundRow(r.id)).status, 'FAILED');
    }
    await own.end();
    assert.equal(await deadlocks(), before, 'deadlock');
  });
});

describe('AT-RFD-12 akses dan daftar', () => {
  const envelope = async (refundId, name) =>
    (
      await q(`SELECT payload FROM outbox_events WHERE aggregate_id = $1 AND event_type = $2`, [
        refundId,
        name,
      ])
    ).rows[0].payload;
  const consume = async (refundId, name) =>
    handleNotificationEvent(pool, SECRETS.identityKey, await envelope(refundId, name));
  async function sendAll(fx) {
    const sent = [];
    await runNotificationSendJob(pool, {
      sender: {
        send: async (m) => {
          sent.push(m);
          return { kind: 'SENT', messageId: randomUUID() };
        },
      },
      secrets: SECRETS,
    });
    return sent.filter((m) => m.tags.some((t) => t.value === fx.co));
  }

  it('Email refund_paid: sekali per refund, jumlah refund itu, tanpa rekening', async () => {
    const fx = await refundCompany();
    const o = await order(fx, { receipts: [30000] });
    const [over] = await refundsOf(o.orderId);
    await complete(fx, over.id);
    const { refundId } = await cancel(fx, outsider(fx), o.orderId);
    await complete(fx, refundId);
    for (const id of [over.id, refundId]) {
      assert.deepEqual(await consume(id, 'refund.paid'), { created: 1 });
      assert.deepEqual(await consume(id, 'refund.paid'), { created: 0 });
    }
    assert.equal(await consume(refundId, 'refund.approved'), 'SKIPPED');
    const sent = await sendAll(fx);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map((m) => /Rp[\d.]+/.exec(m.text)[0]).sort(), ['Rp25.000', 'Rp5.000']);
    for (const m of sent) {
      assert.match(m.subject, /sudah dikembalikan$/);
      assert.match(m.text, /sudah kami transfer pada \d+ \S+ \d{4} ke rekening/);
      for (const secret of ['9876543210', '3210', 'Bank Contoh'])
        assert.equal(`${m.text}${m.html}`.includes(secret), false, secret);
    }
    const bad = await envelope(refundId, 'refund.paid');
    for (const broken of [{ refundId: 'x' }, { orderId: undefined }])
      await assert.rejects(
        handleNotificationEvent(pool, SECRETS.identityKey, {
          ...bad,
          payload: { ...bad.payload, ...broken },
        }),
        /tanpa refundId/,
      );
  });

  it('refund_paid: refund belum PAID tidak dikirim; order manual meminta balasan email', async () => {
    const fx = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx));
    await setDest(fx.a, o.refundId);
    await approve(fx.b, o.refundId);
    await handleNotificationEvent(pool, SECRETS.identityKey, {
      ...(await envelope(o.refundId, 'refund.approved')),
      event_name: 'refund.paid',
    });
    assert.deepEqual(await sendAll(fx), []);
    const { rows } = await q(
      `SELECT status, last_error FROM notification_deliveries WHERE refund_id = $1`,
      [o.refundId],
    );
    assert.deepEqual(rows, [{ status: 'FAILED', last_error: 'REFUND_MISSING' }]);

    const m = await cancelledOrder(fx, outsider(fx));
    await force(`UPDATE orders SET created_actor_type = 'STAFF', created_by = $2 WHERE id = $1`, [
      m.orderId,
      fx.a.userId,
    ]);
    await complete(fx, m.refundId);
    await consume(m.refundId, 'refund.paid');
    const [mail] = await sendAll(fx);
    assert.match(mail.text, /Bila dana belum masuk, balas email ini\./);
    assert.ok(mail.replyTo);
  });

  it('order.view: PROCESSING sampai PAID; tanpa kegagalan, alasan, dan rekening', async () => {
    const fx = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx));
    const view = async () => {
      const v = await viewGuestOrder(sfCall(fx.site), { orderToken: o.orderToken });
      const text = JSON.stringify(v);
      for (const secret of ['9876543210', 'Ditolak bank', 'FAILED', 'APPROVED'])
        assert.equal(text.includes(secret), false, secret);
      return v.payment.refunds;
    };
    const row = { amount: '25000.0000', reason: 'ORDER_CANCELLED' };
    const waiting = [{ ...row, status: 'PROCESSING', transferredOn: null }];
    assert.deepEqual(await view(), waiting);
    await setDest(fx.a, o.refundId);
    await approve(fx.b, o.refundId);
    assert.deepEqual(await view(), waiting);
    await fail(fx.a, o.refundId);
    assert.deepEqual(await view(), waiting);
    await approve(fx.b, o.refundId);
    await markPaid(fx, fx.a, o.refundId);
    assert.deepEqual(await view(), [{ ...row, status: 'PAID', transferredOn: await today(fx) }]);
  });

  it('Company lain → NOT_FOUND; permission sebelum validasi; antrean dan filter', async () => {
    const fx = await refundCompany();
    const other = await refundCompany();
    const o = await cancelledOrder(fx, outsider(fx));
    const o2 = await cancelledOrder(fx, outsider(fx));
    const o3 = await cancelledOrder(fx, outsider(fx));
    await setDest(fx.a, o.refundId);
    await setDest(fx.a, o3.refundId);
    await approve(fx.b, o3.refundId);
    const seenProof = await proofFor(fx.a, o3.refundId);
    for (const [label, run] of [
      ['get', () => getRefund(other.a.call, { refundId: o.refundId })],
      ['destination', () => refundDestination(other.a.call, { refundId: o.refundId })],
      ['setDestination', () => setDest(other.a, o.refundId)],
      ['approve', () => approve(other.b, o.refundId)],
      ['bukti', () => proofFor(other.a, o.refundId)],
      ['markPaid', () => markPaid(other, other.a, o3.refundId, { proofId: seenProof })],
      ['markFailed', () => fail(other.a, o3.refundId)],
      ['viewUrl', () => refundProofViewUrl(other.a.call, { proofId: seenProof })],
    ])
      await rejectsCode(run(), 'NOT_FOUND', label);
    await markPaid(fx, fx.a, o3.refundId, { proofId: seenProof });
    const none = await person(fx, ['order.read@COMPANY']);
    await rejectsCode(listRefunds(none.call, { status: 'X' }), 'FORBIDDEN', 'daftar');
    await rejectsCode(
      approveRefund(none.call, { refundId: 'x', idempotencyKey: randomUUID() }),
      'FORBIDDEN',
      'setujui',
    );
    const ids = async (input) => (await listRefunds(fx.b.call, input)).items.map((r) => r.id);
    assert.deepEqual(await ids({}), [o.refundId, o2.refundId], 'terlama dulu');
    const p1 = await listRefunds(fx.b.call, { limit: 1 });
    assert.deepEqual(await ids({ limit: 1, cursor: p1.nextCursor }), [o2.refundId]);
    await complete(fx, o2.refundId);
    assert.deepEqual(await ids({}), [o.refundId]);
    assert.deepEqual(await ids({ status: 'PAID' }), [o3.refundId, o2.refundId], 'terbaru dulu');
    assert.deepEqual(await ids({ status: 'ALL', orderId: o2.orderId }), [o2.refundId]);
    assert.deepEqual(await ids({ status: 'ALL', orderNumber: p1.items[0].orderNumber }), [
      o.refundId,
    ]);
    assert.deepEqual(await listRefunds(other.a.call, { status: 'ALL' }), {
      items: [],
      nextCursor: null,
    });
    for (const bad of [{ status: 'X' }, { limit: 0 }, { cursor: 'zz' }, { orderNumber: '%' }])
      await rejectsCode(listRefunds(fx.b.call, bad), 'VALIDATION_FAILED', JSON.stringify(bad));
  });
});

async function unpaidOrder(fx, { flat = false, skuId } = {}) {
  const id = skuId ?? (await noStock(fx));
  const { cartToken } = await setCartLine(sfCall(fx.site), { skuId: id, qty: 1 });
  const res = await placeGuestOrder(
    coCall(fx.site),
    checkoutInput(cartToken, [{ skuId: id, unitPrice: '25000', qty: 1 }], {
      shippingMethodId: flat ? fx.flat : fx.pickup,
      ...(flat ? { shippingAmount: '15000', extra: { address: ADDRESS } } : {}),
    }),
  );
  const { rows } = await q(`SELECT id FROM payments WHERE order_id = $1`, [res.orderId]);
  return { ...res, paymentId: rows[0].id };
}

async function receive(fx, o, amount, beforeReceipt) {
  const up = await upload(fx, o.orderToken, jpeg());
  await beforeReceipt?.();
  return recordReceipt(staff(fx), receiptInput(o, up.proofId, fx, { amount }));
}

/**
 * Pembayaran yang dicatat setelah order kedaluwarsa: jendela sudah tutup, atau (`unreservable`)
 * masih terbuka tetapi stoknya habis.
 */
async function lateRefund(fx, amount, { flat = false, unreservable = false } = {}) {
  const skuId = unreservable ? await sku(fx, { price: '25000', stock: 1 }) : undefined;
  const o = await unpaidOrder(fx, { flat, skuId });
  await force(`UPDATE payments SET deadline_at = now() - interval '1 minute' WHERE id = $1`, [
    o.paymentId,
  ]);
  await runPaymentExpiryJob(pool);
  await receive(fx, o, amount, () =>
    unreservable
      ? force(`UPDATE inventory_balances SET quantity_on_hand = 0 WHERE sku_id = $1`, [skuId])
      : force(`UPDATE payments SET expired_at = now() - interval '8 days' WHERE id = $1`, [
          o.paymentId,
        ]),
  );
  return o;
}

describe('AT-REC-07 laporan deposit customer', () => {
  const REPORT = ['accounting.read@COMPANY'];
  const report = (fx, input = {}, perms = REPORT) => openDepositsReport(staff(fx, perms), input);

  /** Total laporan = Σ baris = saldo GL; mengembalikan baris per order. */
  async function reconciled(fx, label) {
    const r = await report(fx);
    const { rows } = await q(
      `SELECT coalesce(sum(l.credit - l.debit), 0)::float8 AS v FROM journal_lines l
        WHERE l.company_id = $1 AND l.posting_purpose_line = 'CUSTOMER_DEPOSIT'`,
      [fx.co],
    );
    assert.ok(Math.abs(Number(r.total) - rows[0].v) < 1e-6, `${label}: ${r.total} vs GL`);
    const sum = r.items.reduce((a, i) => a + Number(i.balance), 0);
    assert.ok(Math.abs(Number(r.total) - sum) < 1e-6, `${label}: total vs baris`);
    return new Map(r.items.map((i) => [i.orderId, i]));
  }
  const brief = (i) =>
    i && [
      Number(i.received),
      Number(i.invoiced),
      Number(i.refunded),
      Number(i.balance),
      i.waitingFor,
    ];

  async function handOver(fx, orderId, qty) {
    const call = staff(fx, FUL);
    const [row] = (await fulfillmentsOf(orderId)).filter((f) => f.status !== 'HANDED_OVER');
    let f = await getFulfillment(call, { fulfillmentId: row.id });
    if (f.status === 'PENDING') f = await allocateFulfillment(call, mut(f));
    if (qty !== undefined)
      f = await splitFulfillmentFlow(
        call,
        mut(f, { lines: [{ fulfillmentLineId: f.lines[0].id, qty }] }),
      );
    await handOverFulfillment(call, mut(f));
  }

  it('Total = GL dan yang ditunggu benar di setiap langkah; halaman, ekspor, izin', async () => {
    const fx = await refundCompany();
    const empty = await report(fx);
    assert.deepEqual([empty.items, empty.nextCursor, empty.total], [[], null, '0.0000']);

    // Bayar sebagian, lunas berongkir, lebih bayar.
    const partial = await order(fx, { receipts: [10000], status: 'PLACED' });
    const paid = await order(fx, { flat: true, qty: 2 });
    const over = await order(fx, { receipts: [30000] });
    let rows = await reconciled(fx, 'pembayaran');
    assert.deepEqual(brief(rows.get(partial.orderId)), [10000, 0, 0, 10000, ['PAYMENT']]);
    assert.deepEqual(brief(rows.get(paid.orderId)), [50000, 0, 0, 50000, ['HANDOVER']]);
    assert.deepEqual(brief(rows.get(over.orderId)), [30000, 0, 0, 30000, ['HANDOVER', 'REFUND']]);
    const any = rows.get(paid.orderId);
    assert.deepEqual([any.orderNumber, any.ageDays, any.opening], [paid.orderNumber, 0, false]);

    // Kirim sebagian, lalu sisanya.
    await handOver(fx, paid.orderId, '1');
    rows = await reconciled(fx, 'kirim sebagian');
    assert.deepEqual(brief(rows.get(paid.orderId)), [50000, 25000, 0, 25000, ['HANDOVER']]);
    await handOver(fx, paid.orderId);
    rows = await reconciled(fx, 'kirim semua');
    assert.equal(rows.get(paid.orderId), undefined, 'habis');

    // Selesai tetapi kelebihannya belum direfund, lalu direfund.
    await handOver(fx, over.orderId);
    rows = await reconciled(fx, 'lebih bayar terkirim');
    assert.deepEqual(brief(rows.get(over.orderId)), [30000, 25000, 0, 5000, ['REFUND']]);
    const [extra] = await refundsOf(over.orderId);
    await setDest(fx.a, extra.id);
    await approve(fx.b, extra.id);
    rows = await reconciled(fx, 'refund disetujui');
    assert.equal(rows.get(over.orderId), undefined);
    await markPaid(fx, fx.a, extra.id);
    await reconciled(fx, 'refund dibayar');

    // Batal.
    const cancelled = await cancelledOrder(fx, outsider(fx), { flat: true });
    rows = await reconciled(fx, 'batal');
    assert.deepEqual(brief(rows.get(cancelled.orderId)), [25000, 0, 0, 25000, ['REFUND']]);
    await setDest(fx.a, cancelled.refundId);
    await approve(fx.b, cancelled.refundId);
    rows = await reconciled(fx, 'batal direfund');
    assert.equal(rows.get(cancelled.orderId), undefined);

    // Sisa pembulatan: 2 × 3.333,3333 ditagih 6.667; satu diserahkan, satu batal (refund 3.333).
    const odd = await order(fx, { price: '3333.3333', qty: 2 });
    await handOver(fx, odd.orderId, '1');
    const [line] = await lineOf(odd.orderId);
    await cancelLines(fx, outsider(fx), odd.orderId, [[line, '1']]);
    rows = await reconciled(fx, 'pembulatan');
    assert.deepEqual(brief(rows.get(odd.orderId)), [
      6667,
      3333.3333,
      0,
      3333.6667,
      ['REFUND', 'ROUNDING'],
    ]);

    // Halaman: kursor melanjutkan tanpa baris hilang atau ganda.
    const all = (await report(fx)).items.map((i) => i.orderId);
    const paged = [];
    let cursor;
    do {
      const page = await report(fx, { limit: 1, ...(cursor ? { cursor } : {}) });
      paged.push(...page.items.map((i) => i.orderId));
      cursor = page.nextCursor;
    } while (cursor !== null);
    assert.deepEqual(paged, all);
    assert.ok(all.length >= 2);
    await rejectsCode(report(fx, { cursor: 'bukan' }), 'VALIDATION_FAILED', 'cursor');

    await rejectsCode(report(fx, {}, ['order.read@COMPANY']), 'FORBIDDEN', 'tanpa izin');
    await rejectsCode(exportOpenDeposits(staff(fx, REPORT)), 'FORBIDDEN', 'ekspor tanpa izin');
    const file = await exportOpenDeposits(
      staff(fx, [...REPORT, 'accounting.export.create@COMPANY']),
    );
    assert.equal(file.rowCount, all.length);
    assert.match(file.content, /nomor_order,diterima_pada/);
    assert.ok(file.content.includes(partial.orderNumber) && file.content.includes('pelunasan'));
    assert.ok(!/Budi|@contoh/.test(file.content), 'tanpa data customer');
    const { rows: log } = await q(
      `SELECT after_snapshot AS a FROM audit_logs WHERE company_id = $1 AND action = 'report.exported'`,
      [fx.co],
    );
    assert.deepEqual(log, [{ a: { report: 'OPEN_DEPOSITS', rowCount: all.length } }]);
  });

  it('Saldo yang tidak cocok dengan status pesanan tidak diberi sebab', async () => {
    const fx = await refundCompany();
    const o = await order(fx);
    await handOver(fx, o.orderId);
    await force(
      `UPDATE sales_invoices SET subtotal_net = subtotal_net - 5000, total = total - 5000 WHERE order_id = $1`,
      [o.orderId],
    );
    const [row] = (await report(fx)).items;
    assert.deepEqual([Number(row.balance), row.waitingFor], [5000, []]);
    const file = await exportOpenDeposits(
      staff(fx, [...REPORT, 'accounting.export.create@COMPANY']),
    );
    assert.match(file.content, /tidak cocok dengan status pesanan/);
  });
});
