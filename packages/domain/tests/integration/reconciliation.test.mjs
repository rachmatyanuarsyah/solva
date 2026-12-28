/**
 * R1a S10b — rekonsiliasi dan hitung ulang proyeksi (kontrak
 * docs/contracts/r1a/15-kontrak-rekonsiliasi.md §3–§5; FR-094, DEC-R1A-96..106).
 *
 *   AT-INV-02      Bukti saldo berjalan yang rusak: posting tetap benar, R-06, lalu pulih.
 *   AT-INV-04 [K]  Proyeksi dikosongkan → hitung ulang identik, termasuk dua transaksi yang dibalik.
 *   AT-INV-05 [K]  Skenario campuran stok dan uang → PASSED.
 *   AT-INV-06 [K]  Saldo stok diubah langsung → FAILED dengan R-01.
 *   AT-REC-02      Satu perusakan per kode dan per purpose; mapping yang dipindah tidak berselisih.
 *   AT-REC-03 [K]  Posting selama run berjalan tidak menimbulkan selisih palsu.
 *   AT-REC-04      Jadwal, klaim, percobaan ulang, INTERNAL, dan pagar percobaan lama.
 *   AT-REC-05 [K]  Hitung ulang: penolakan, langkah §5.3, bersamaan dengan posting, izin, audit.
 *   AT-REC-06      Penerima dan frekuensi email; angka tersembunyi tanpa izin.
 *   AT-REC-07      Laporan valuasi dan deposit saldo awal = GL.
 *   AT-REC-08      100 ribu movement < 60 detik.
 *
 * Data sintetis. Prasyarat: migration 0001…0029, role app_rw.
 */
/* global process, performance, console, AbortController */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  STRICT_POLICY_GATE,
  allocateFulfillment,
  approveManualJournal,
  approveMapping,
  approveOpeningBalance,
  approvePurchaseOrder,
  approveRefund,
  approveStockCount,
  bookShipment,
  cancelOrderLines,
  configurePolicyGate,
  createManualJournal,
  createOpeningBalance,
  createOpeningOrder,
  createPurchaseOrder,
  createStockCount,
  createSupplier,
  ensureCompanyWarehouses,
  exportValuation,
  getFulfillment,
  getOrder,
  getReconciliationRun,
  getRefund,
  handOverFulfillment,
  handleNotificationEvent,
  importOpeningLines,
  inventoryValuation,
  listReconciliationExceptions,
  listReconciliationRuns,
  markRefundPaid,
  openDepositsReport,
  parseReconciliationSchedule,
  postGoodsReceipt,
  postInventory,
  postOpeningBalance,
  postStockCount,
  postSupplierBill,
  previewProjectionRebuild,
  proposeMapping,
  rebuildProjection,
  recordStockCounts,
  recordSupplierPayment,
  renderNotification,
  requestReconciliation,
  reverseGoodsReceipt,
  runInventoryUnit,
  runReconciliationJob,
  saveSupplierBillDraft,
  seedRegistry,
  setRefundDestination,
  startStockCount,
  submitManualJournal,
  submitStockCount,
  uploadRefundProof,
  validateOpeningBalance,
} from '../../dist/index.js';
import { runChecks } from '../../dist/reconciliation/checks.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
let admin;
let pool;
let tenantId;

const IMPORT = 'accounting.openingBalance.import';
const APPROVE = 'accounting.openingBalance.approve';
const FINANCE = [
  IMPORT,
  APPROVE,
  'accounting.openingBalance.post',
  'accounting.read',
  'accounting.journal.createManual',
  'accounting.journal.approve',
  'purchasing.read',
  'purchasing.bill.manage',
  'purchasing.po.manage',
  'purchasing.payment.record',
  'accounting.export.create',
  'order.createManual',
  'order.read',
  'order.cancel',
  'payment.read',
  'payment.proof.review',
  'payment.recordReceipt',
  'refund.read',
  'refund.approve',
  'refund.markPaid',
  'fulfillment.read',
  'fulfillment.allocate',
  'fulfillment.pack',
  'fulfillment.handOver',
  'shipment.book',
  'customer.read',
  'inventory.read',
  'inventory.cost.read',
  'inventory.reconciliation.run',
  'inventory.reconciliation.read',
  'inventory.projection.rebuild',
  'inventory.stockCount.create',
  'inventory.stockCount.submit',
  'inventory.stockCount.approve',
  'inventory.stockCount.post',
  'accounting.mapping.manage',
  'purchasing.po.approve',
  'purchasing.receipt.post',
];

const q = (sql, params) => admin.query(sql, params);
const key = () => randomUUID();
const TODAY = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
const CUT = TODAY;

async function rejectsCode(promise, code, message, reason) {
  let caught;
  await assert.rejects(promise, (err) => {
    caught = err;
    assert.equal(err.code, code, `${message}: dapat ${err.code} (${err.message})`);
    if (reason !== undefined) assert.equal(err.details?.reason, reason, message);
    return true;
  });
  return caught;
}

async function makeUser(name = 'Fina') {
  const id = randomUUID();
  await q(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $3, 'ACTIVE')`,
    [id, `rec-${id.slice(0, 8)}@contoh.test`, name],
  );
  return id;
}

async function grant(co, userId, keys = FINANCE) {
  await q(
    `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
     VALUES ($1, $2, $3, 'ACTIVE', $3) ON CONFLICT (tenant_id, user_id) DO NOTHING`,
    [key(), tenantId, userId],
  );
  await q(
    `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $4)`,
    [key(), tenantId, co.companyId, userId],
  );
  const role = randomUUID();
  await q(`INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`, [
    role,
    tenantId,
    `REC_${role.slice(0, 8)}`,
    userId,
  ]);
  await q(
    `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
     SELECT gen_random_uuid(), $1, $2, k, 'COMPANY', $3 FROM unnest($4::text[]) k`,
    [tenantId, role, userId, keys],
  );
  await q(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
     VALUES ($1, $2, $3, $4, $5, 'COMPANY', $4)`,
    [key(), tenantId, co.companyId, userId, role],
  );
}

const call = (co, userId = co.u1, keys = FINANCE) => ({
  pool,
  ctx: {
    correlationId: randomUUID(),
    audience: 'STAFF',
    userId,
    tenantId,
    companyId: co.companyId,
    storefrontId: null,
    customerAccountId: null,
    permissions: new Set(keys.map((k) => `${k}@COMPANY`)),
    platformRoles: new Set(),
    mfaSatisfied: true,
  },
});

/** Company baru berakuntansi mulai bulan berjalan, dua orang Finance, gudang, dan supplier. */
async function company({ holders = 2, approve = true } = {}) {
  const co = { companyId: randomUUID(), u1: await makeUser('Fina'), u2: await makeUser('Budi') };
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $4, $4, 'ACTIVE', $3)`,
      [co.companyId, tenantId, co.u1, `PT REC ${co.companyId.slice(0, 8)}`],
    );
    ({ defaultWarehouseId: co.wh } = await ensureCompanyWarehouses(c, {
      tenantId,
      companyId: co.companyId,
      createdBy: co.u1,
    }));
    await c.query(`SELECT accounting_provision_company($1, $2, $3)`, [
      tenantId,
      co.companyId,
      co.u1,
    ]);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  if (approve)
    await q(
      `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id,
          approval_kind, approved_by, signer_title, build_ref, checklist_ref, created_by)
       SELECT $1, $2, $3, v.id, 'INTERNAL', $4, 'Direktur', 'test', 'C.1 sintetis', $4
         FROM posting_policy_versions v ORDER BY v.version_no DESC LIMIT 1`,
      [key(), tenantId, co.companyId, co.u1],
    );
  await grant(co, co.u1);
  if (holders > 1) await grant(co, co.u2);
  co.uom = randomUUID();
  co.product = randomUUID();
  await q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
    [co.uom, tenantId, co.companyId, co.u1],
  );
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
     VALUES ($1, $2, $3, 'Kopi', 'kopi', 'ACTIVE', $4)`,
    [co.product, tenantId, co.companyId, co.u1],
  );
  await sku(co, ['KOPI-A', 'KOPI-B', 'Kopi-a']);
  co.whCode = (await q(`SELECT code FROM warehouses WHERE id = $1`, [co.wh])).rows[0].code;
  for (const [supplierType, name] of [
    ['GOODS', 'PT Bahan Baku'],
    ['COURIER', 'JNE'],
  ])
    await createSupplier(call(co), {
      supplierType,
      name,
      paymentTermDays: 14,
      idempotencyKey: key(),
    });
  return co;
}

async function sku(co, codes, track = true) {
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
        base_price, track_inventory, created_by)
     SELECT gen_random_uuid(), $1, $2, $3, c, c, $4, 1000, $5, $6 FROM unnest($7::text[]) c`,
    [tenantId, co.companyId, co.product, co.uom, track, co.u1, codes],
  );
}

const act = (d, extra = {}) => ({
  openingBalanceId: d.openingBalanceId,
  expectedUpdatedAt: d.updatedAt,
  idempotencyKey: key(),
  ...extra,
});
const create = (co, cutOverDate = CUT, user = co.u1) =>
  createOpeningBalance(call(co, user), { cutOverDate, idempotencyKey: key() });
const load = (co, d, lineType, content, user = co.u1) =>
  importOpeningLines(call(co, user), act(d, { lineType, content }));

const stockCsv = (co, rows) =>
  [
    'kode_gudang,kode_lokasi,kode_sku,qty,harga_per_satuan',
    ...rows.map((r) => `${co.whCode},,${r}`),
  ].join('\n');

const post = (co, d, user = co.u1) => postOpeningBalance(call(co, user), act(d));

const count = async (co, table) =>
  (await q(`SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1`, [co.companyId])).rows[0]
    .n;

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
  pool = new Pool({ connectionString: APP_URL, max: 10 });
  configurePolicyGate(STRICT_POLICY_GATE);
  const c = await admin.connect();
  try {
    await seedRegistry(c);
  } finally {
    c.release();
  }
  const plan = randomUUID();
  tenantId = randomUUID();
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'REC')`, [
    plan,
    `REC-${plan.slice(0, 8)}`,
  ]);
  await q(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenantId, `rec-${tenantId.slice(0, 8)}`, plan],
  );
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

/** Company dengan storefront order manual, metode ambil dan kirim, dan id SKU. */
async function shop(options) {
  const co = await company(options);
  const [channel, sf] = [key(), key()];
  co.pickup = key();
  co.flat = key();
  await q(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'MANUAL', 'Order manual', $4)`,
    [channel, tenantId, co.companyId, co.u1],
  );
  await q(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, kind, created_by)
     VALUES ($1, $2, $3, $4, 'Order manual', 'MANUAL_ORDER', $5)`,
    [sf, tenantId, co.companyId, channel, co.u1],
  );
  await q(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name,
        method_type, pickup_note, flat_fee, created_by)
     VALUES ($1, $3, $4, $5, 'AMBIL', 'Ambil', 'PICKUP', 'Gudang', NULL, $6),
            ($2, $3, $4, $5, 'KURIR', 'Kurir', 'FLAT_RATE', NULL, 15000, $6)`,
    [co.pickup, co.flat, tenantId, co.companyId, sf, co.u1],
  );
  await sku(co, ['JASA'], false);
  const { rows } = await q(`SELECT id, sku_code FROM skus WHERE company_id = $1`, [co.companyId]);
  co.sku = Object.fromEntries(rows.map((r) => [r.sku_code, r.id]));
  return co;
}

const ADDRESS = {
  recipientName: 'Ani Lestari',
  phone: '081234567891',
  line1: 'Jl. Melati 5',
  district: 'Coblong',
  city: 'Bandung',
  province: 'Jawa Barat',
  postalCode: '40132',
};
/** `lines`: [kode SKU, qty, harga]. */
const oldInput = (co, lines, fee = '20000', extra = {}) => ({
  opening: true,
  customer: {
    email: `ani-${key().slice(0, 6)}@contoh.test`,
    fullName: 'Ani Lestari',
    phone: '081234567891',
  },
  shippingMethodId: fee === null ? co.pickup : co.flat,
  shippingFee: fee ?? '0',
  ...(fee === null ? {} : { address: ADDRESS }),
  lines: lines.map(([code, qty, unitPrice]) => ({ skuId: co.sku[code], qty, unitPrice })),
  idempotencyKey: key(),
  ...extra,
});
const oldOrder = (co, lines, fee, user = co.u1) =>
  createOpeningOrder(call(co, user), oldInput(co, lines, fee));

/** Dokumen berisi stok, utang, dan pesanan lama; siap diposting. */
async function readyWith(co, orders, { stock = ['KOPI-A,3000,100000', 'KOPI-B,2000,50000'] } = {}) {
  let d = await create(co);
  d = await load(co, d, 'STOCK', stockCsv(co, stock));
  d = await load(
    co,
    d,
    'AP_OPEN',
    `tipe_supplier;nama_supplier;nomor_tagihan;tanggal_tagihan;jatuh_tempo;sisa\nGOODS;PT Bahan Baku;INV-7;2020-01-05;31/12/2099;120000000`,
  );
  d = await load(co, d, 'CASH_BANK', 'kode_kas_bank,saldo\nBANK-1,80000000');
  d = await load(
    co,
    d,
    'GRNI_OPEN',
    'nama_supplier,referensi_penerimaan,nilai\nPT Bahan Baku,SJ-1,2500000',
  );
  d = await load(co, d, 'CUSTOMER_DEPOSIT', depositCsv(orders));
  d = await validateOpeningBalance(call(co), act(d));
  return approveOpeningBalance(call(co, co.u2), act(d));
}
const depositCsv = (orders) =>
  [
    'nomor_order,jumlah',
    ...orders.map((o) => `${o.orderNumber.toLowerCase()},${Number(o.totals.total)}`),
  ].join('\n');
const fulfillments = async (co, orderId) => {
  const { rows } = await q(
    `SELECT id FROM fulfillments WHERE order_id = $1 AND status <> 'CANCELLED' ORDER BY created_at, id`,
    [orderId],
  );
  return Promise.all(rows.map((r) => getFulfillment(call(co), { fulfillmentId: r.id })));
};
const fact = (f, extra = {}) => ({
  fulfillmentId: f.id,
  expectedUpdatedAt: f.updatedAt,
  idempotencyKey: key(),
  ...extra,
});
const deliver = async (co, f) =>
  handOverFulfillment(call(co), fact(await allocateFulfillment(call(co), fact(f))));

// ---------------------------------------------------------------------------
// Bantuan rekonsiliasi
// ---------------------------------------------------------------------------

const errors = [];
const job = (options = {}) =>
  runReconciliationJob(pool, { onError: (c, e) => errors.push([c.companyId, e]), ...options });

/** Jadwal sampai besok dianggap sudah ada supaya `run` di uji hanya yang diminta. */
async function quiet(co) {
  await q(
    `INSERT INTO inventory_reconciliation_runs (id, tenant_id, company_id, trigger, scheduled_for)
     VALUES ($1, $2, $3, 'SCHEDULED', now() + interval '1 day')`,
    [key(), tenantId, co.companyId],
  );
}

const exceptions = async (co, runId, keys = FINANCE) =>
  (await listReconciliationExceptions(call(co, co.u1, keys), { runId, limit: 100 })).items;

/** Jalankan satu pemeriksaan manual dan kembalikan hasilnya. */
async function check(co, options) {
  const { runId } = await requestReconciliation(call(co), { idempotencyKey: key() });
  await job(options);
  const run = await getReconciliationRun(call(co), { runId });
  return { ...run, items: await exceptions(co, runId) };
}
const codes = (run) =>
  [...new Set(run.items.map((i) => `${i.check} ${i.part ?? ''}`.trim()))].sort();
async function passes(co, label) {
  const run = await check(co);
  assert.deepEqual([run.status, run.items], ['PASSED', []], label);
  return run;
}

/** Tulis sebagai superuser tanpa trigger (simulasi korupsi). */
async function corrupt(sql, params) {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    const r = await c.query(sql, params);
    await c.query('COMMIT');
    return r;
  } finally {
    c.release();
  }
}

const store = new MemoryObjectStore();
const bankOf = async (co) =>
  (
    await q(`SELECT id FROM cash_bank_accounts WHERE company_id = $1 AND kind = 'BANK'`, [
      co.companyId,
    ])
  ).rows[0].id;

const engine = (co, postingType, lines, extra = {}) =>
  runInventoryUnit(pool, call(co).ctx, (tx) =>
    postInventory(
      tx,
      { tenantId, companyId: co.companyId, userId: co.u1, correlationId: randomUUID() },
      {
        postingType,
        sourceType: 'TEST',
        sourceId: randomUUID(),
        idempotencyKey: key(),
        documentDate: TODAY,
        occurredAt: new Date().toISOString(),
        lines,
        ...extra,
      },
    ),
  );
const adjust = (co, code, qty, cost = '10', extra = {}) =>
  engine(co, 'ADJUSTMENT', [
    {
      warehouseId: co.wh,
      skuId: co.sku[code],
      movementType: Number(qty) > 0 ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT',
      quantity: String(Math.abs(Number(qty))),
      ...(Number(qty) > 0 ? { fallbackUnitCost: cost } : {}),
      ...extra,
    },
  ]);
const undo = (co, posting) =>
  engine(co, 'REVERSAL', [], { reversalOfPostingId: posting.postingId });

const PROJECTION = `
  SELECT s.sku_code, b.quantity_on_hand::text AS on_hand, b.quantity_reserved::text AS reserved,
         c.inventory_value::text AS value, c.average_cost::text AS avg,
         c.last_cost_ledger_id::text AS last_id,
         (SELECT jsonb_object_agg(d.location_id, d.quantity_on_hand)
            FROM inventory_balance_details d
           WHERE d.company_id = b.company_id AND d.warehouse_id = b.warehouse_id
             AND d.sku_id = b.sku_id AND d.quantity_on_hand <> 0) AS locations
    FROM inventory_balances b
    JOIN inventory_cost_balances c USING (company_id, warehouse_id, sku_id)
    JOIN skus s ON s.id = b.sku_id
   WHERE b.company_id = $1 ORDER BY s.sku_code`;
const projection = async (co) => (await q(PROJECTION, [co.companyId])).rows;

const pool1 = (co, code) => ({ warehouseId: co.wh, skuId: co.sku[code] });
const rebuild = (co, code, extra = {}, user = co.u1, keys = FINANCE) =>
  rebuildProjection(call(co, user, keys), {
    ...pool1(co, code),
    reason: 'saldo tidak cocok',
    idempotencyKey: key(),
    ...extra,
  });

/** Pesanan lama, handover, tagihan kurir, refund, penerimaan, pembayaran, opname, pembalikan. */
async function busy() {
  const co = await shop();
  await quiet(co);
  const a = await oldOrder(co, [['KOPI-A', 3, '50000']]);
  const b = await oldOrder(co, [['KOPI-B', 2, '30000']]);
  const c = await oldOrder(co, [['KOPI-A', 5, '11111']], null);
  await post(co, await readyWith(co, [a, b, c]));
  const [sent] = await fulfillments(co, a.orderId);
  await deliver(co, sent);
  const shipment = await bookShipment(call(co), {
    fulfillmentId: sent.id,
    courierCode: 'JNE',
    trackingNumber: `JNE${key().slice(0, 8).toUpperCase()}`,
    idempotencyKey: key(),
  });
  const { rows: courier } = await q(
    `SELECT id FROM suppliers WHERE company_id = $1 AND supplier_type = 'COURIER'`,
    [co.companyId],
  );
  const charge = await saveSupplierBillDraft(call(co), {
    supplierId: courier[0].id,
    billNumber: 'JNE-1',
    billDate: TODAY,
    total: '23000',
    lines: [{ shipmentId: shipment.id, chargeKind: 'MAIN', amount: '23000' }],
    idempotencyKey: key(),
  });
  await postSupplierBill(call(co), {
    supplierBillId: charge.supplierBillId,
    expectedUpdatedAt: charge.updatedAt,
    idempotencyKey: key(),
  });
  const order = await getOrder(call(co), { orderId: b.orderId });
  await cancelOrderLines(call(co), {
    orderId: b.orderId,
    expectedUpdatedAt: order.updatedAt,
    lines: [{ orderLineId: order.lines[0].id, qty: '1' }],
    reason: 'stok rusak',
    idempotencyKey: key(),
  });
  const { rows: refund } = await q(`SELECT id FROM refunds WHERE order_id = $1`, [b.orderId]);
  const version = async () => (await getRefund(call(co), { refundId: refund[0].id })).updatedAt;
  const { destinationId } = await setRefundDestination(call(co), {
    refundId: refund[0].id,
    expectedUpdatedAt: await version(),
    bankName: 'Bank Uji',
    accountNumber: '7654321098',
    accountHolder: 'Ani Lestari',
  });
  await approveRefund(call(co, co.u2), {
    refundId: refund[0].id,
    expectedUpdatedAt: await version(),
    destinationId,
    idempotencyKey: key(),
  });
  const { proofId } = await uploadRefundProof(
    { ...call(co), store },
    {
      refundId: refund[0].id,
      idempotencyKey: key(),
      readBody: async () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(64)]),
    },
  );
  await markRefundPaid(call(co), {
    refundId: refund[0].id,
    cashBankAccountId: await bankOf(co),
    transferredOn: TODAY,
    proofId,
    expectedUpdatedAt: await version(),
    idempotencyKey: key(),
  });
  const { rows: supplier } = await q(
    `SELECT id FROM suppliers WHERE company_id = $1 AND supplier_type = 'GOODS'`,
    [co.companyId],
  );
  let po = await createPurchaseOrder(call(co), {
    supplierId: supplier[0].id,
    orderDate: TODAY,
    lines: [
      {
        skuId: co.sku['KOPI-B'],
        warehouseId: co.wh,
        purchaseUomId: co.uom,
        conversionToBase: '1',
        quantity: '7',
        unitPrice: '333',
      },
    ],
    idempotencyKey: key(),
  });
  po = await approvePurchaseOrder(call(co, co.u2), {
    purchaseOrderId: po.purchaseOrderId,
    expectedUpdatedAt: po.updatedAt,
    idempotencyKey: key(),
  });
  const { rows: line } = await q(
    `SELECT id FROM purchase_order_lines WHERE purchase_order_id = $1`,
    [po.purchaseOrderId],
  );
  const receive = async (quantity) =>
    postGoodsReceipt(call(co), {
      purchaseOrderId: po.purchaseOrderId,
      warehouseId: co.wh,
      expectedUpdatedAt: (
        await q(`SELECT updated_at FROM purchase_orders WHERE id = $1`, [po.purchaseOrderId])
      ).rows[0].updated_at.toISOString(),
      lines: [{ purchaseOrderLineId: line[0].id, quantity }],
      idempotencyKey: key(),
    });
  await receive('4');
  const wrong = await receive('3');
  await reverseGoodsReceipt(call(co, co.u2), {
    goodsReceiptId: wrong.goodsReceiptId,
    reason: 'salah input',
    expectedUpdatedAt: wrong.updatedAt,
    idempotencyKey: key(),
  });
  const { rows: bill } = await q(
    `SELECT id, updated_at FROM supplier_bills WHERE company_id = $1 AND supplier_id = $2`,
    [co.companyId, supplier[0].id],
  );
  await recordSupplierPayment(call(co), {
    supplierBillId: bill[0].id,
    expectedUpdatedAt: bill[0].updated_at.toISOString(),
    cashBankAccountId: await bankOf(co),
    paidOn: TODAY,
    amount: '20000000',
    reference: 'TRF-1',
    idempotencyKey: key(),
  });
  await adjust(co, 'KOPI-A', -7);
  // Opname: satu lebih dari sistem.
  let sc = await createStockCount(call(co), {
    warehouseId: co.wh,
    skuIds: [co.sku['KOPI-A']],
    idempotencyKey: key(),
  });
  const step = (fn, user = co.u1, extra = {}) =>
    fn(call(co, user), {
      stockCountId: sc.id,
      expectedUpdatedAt: sc.updatedAt,
      idempotencyKey: key(),
      ...extra,
    });
  sc = await step(startStockCount);
  const [counted] = sc.lines;
  sc = await step(recordStockCounts, co.u1, {
    counts: [
      {
        skuId: counted.skuId,
        locationId: counted.locationId,
        countedQty: String(Number(counted.snapshotQty) + 1),
      },
    ],
  });
  sc = await step(submitStockCount);
  sc = await step(approveStockCount, co.u2);
  sc = await step(postStockCount, co.u2);
  assert.ok(sc.postingId, 'selisih opname diposting');
  await undo(co, await adjust(co, 'KOPI-B', 3));
  // Dua transaksi masuk, keduanya dibalik: pool kembali tanpa riwayat biaya (`13` §5.3).
  const x = await adjust(co, 'Kopi-a', 4, '5');
  const y = await adjust(co, 'Kopi-a', 2, '9');
  await undo(co, x);
  await undo(co, y);
  return { co, a, b, c };
}

/** Company kecil: 10 KOPI-A senilai 1.000. */
async function small() {
  const co = await shop();
  await quiet(co);
  await adjust(co, 'KOPI-A', 10, '100');
  return co;
}

const setPool = (co, code, set, table = 'inventory_balances') =>
  corrupt(`UPDATE ${table} SET ${set} WHERE company_id = $1 AND sku_id = $2`, [
    co.companyId,
    co.sku[code],
  ]);

describe('S10b rekonsiliasi', () => {
  it('AT-INV-04 [K], AT-INV-05 [K]: skenario campuran PASSED; proyeksi kosong dibangun identik', async () => {
    const { co } = await busy();
    await passes(co, 'setelah skenario');
    const want = await projection(co);
    assert.equal(want.length, 3);
    const empty = want.find((r) => r.sku_code === 'Kopi-a');
    assert.deepEqual([empty.on_hand, empty.last_id], ['0.000000', null]);
    assert.ok(
      want.some((r) => Number(r.reserved) > 0),
      'ada reservasi',
    );

    await corrupt(
      `UPDATE inventory_balances SET quantity_on_hand = 0, quantity_reserved = 0 WHERE company_id = $1`,
      [co.companyId],
    );
    await corrupt(
      `UPDATE inventory_cost_balances SET inventory_value = 0, average_cost = 0,
              last_cost_ledger_id = NULL WHERE company_id = $1`,
      [co.companyId],
    );
    await corrupt(`DELETE FROM inventory_balance_details WHERE company_id = $1`, [co.companyId]);
    for (const code of ['KOPI-A', 'KOPI-B', 'Kopi-a']) await rebuild(co, code);
    assert.deepEqual(await projection(co), want);
    await job();
    await passes(co, 'setelah dibangun ulang');
    // Pool tanpa riwayat biaya tetap meminta unit cost.
    await rejectsCode(
      adjust(co, 'Kopi-a', 1, undefined, { fallbackUnitCost: undefined }),
      'VALIDATION_FAILED',
      'tanpa unit cost',
    );
  });

  it('AT-INV-06 [K]: saldo stok yang diubah langsung → FAILED dengan R-01; hitung ulang memulihkan', async () => {
    const co = await small();
    await setPool(co, 'KOPI-A', 'quantity_on_hand = 12');
    const run = await check(co);
    assert.equal(run.status, 'FAILED');
    assert.equal(run.exceptionsByCheck['R-01'], 1);
    const r01 = run.items.find((i) => i.check === 'R-01');
    assert.deepEqual([r01.skuCode, r01.expected, r01.actual], ['KOPI-A', '10.000000', '12.000000']);
    const pv = await previewProjectionRebuild(call(co), pool1(co, 'KOPI-A'));
    assert.deepEqual(
      [pv.before.quantityOnHand, pv.after.quantityOnHand, pv.changed, pv.problem],
      ['12.000000', '10.000000', true, null],
    );
    const r = await rebuild(co, 'KOPI-A');
    await job();
    assert.equal((await getReconciliationRun(call(co), { runId: r.runId })).status, 'PASSED');
  });

  it('AT-REC-02: setiap perusakan proyeksi dan ledger menghasilkan kodenya', async () => {
    const cases = [
      ['R-02 LOCATION', 'inventory_balance_details', 'quantity_on_hand = 9'],
      ['R-03', 'inventory_balances', 'quantity_reserved = 1'],
      ['R-05', 'inventory_cost_balances', 'inventory_value = 900, average_cost = 90'],
      ['R-08 AVERAGE', 'inventory_cost_balances', 'average_cost = 99'],
      ['R-08 COST_HISTORY', 'inventory_cost_balances', 'last_cost_ledger_id = NULL'],
      ['R-06 RUNNING_QUANTITY', 'inventory_cost_ledger', 'balance_quantity_after = 11'],
      ['R-06 RUNNING_VALUE', 'inventory_cost_ledger', 'balance_value_after = 1'],
    ];
    const extra = { 'R-02 LOCATION': ['R-02 LOCATION', 'R-02 TOTAL'] };
    for (const [code, table, set] of cases) {
      const co = await small();
      await setPool(co, 'KOPI-A', set, table);
      assert.deepEqual(codes(await check(co)), extra[code] ?? [code], code);
    }

    const over = await small();
    await corrupt(`ALTER TABLE inventory_balances DROP CONSTRAINT inventory_balances_reserved_ck`);
    try {
      await setPool(over, 'KOPI-A', 'quantity_reserved = 11');
      assert.deepEqual(codes(await check(over)), ['R-03', 'R-04']);
    } finally {
      await setPool(over, 'KOPI-A', 'quantity_reserved = 0');
      await admin.query(
        `ALTER TABLE inventory_balances ADD CONSTRAINT inventory_balances_reserved_ck CHECK (
           quantity_reserved >= 0 AND quantity_reserved <= quantity_on_hand)`,
      );
    }

    // Stok 0 dengan sisa nilai.
    const zero = await small();
    await adjust(zero, 'KOPI-A', -10);
    await setPool(zero, 'KOPI-A', 'inventory_value = 5', 'inventory_cost_balances');
    assert.deepEqual(codes(await check(zero)), ['R-05', 'R-08 VALUE']);

    const lost = await small();
    await corrupt(
      `UPDATE inventory_cost_balances SET last_cost_ledger_id = NULL WHERE company_id = $1`,
      [lost.companyId],
    );
    await corrupt(`DELETE FROM inventory_cost_ledger WHERE company_id = $1`, [lost.companyId]);
    const r07 = await check(lost);
    assert.deepEqual(codes(r07), ['R-05', 'R-06 TOTAL', 'R-07']);
    assert.equal(r07.items.find((i) => i.check === 'R-07').movementIds.length, 1);
    await rejectsCode(rebuild(lost, 'KOPI-A'), 'CONFLICT', 'ledger hilang', 'LEDGER_INCONSISTENT');

    const row = await small();
    await setPool(
      row,
      'KOPI-A',
      'quantity_delta = 11, balance_quantity_after = 11',
      'inventory_cost_ledger',
    );
    assert.deepEqual(codes(await check(row)), ['R-06 ROW', 'R-06 TOTAL']);
    await rejectsCode(rebuild(row, 'KOPI-A'), 'CONFLICT', 'delta berbeda', 'LEDGER_INCONSISTENT');

    // Stok di gudang transit: transfer baru ada di R1b.
    const transit = await small();
    await corrupt(
      `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id, quantity_on_hand)
       SELECT gen_random_uuid(), tenant_id, company_id, id, $2, 4 FROM warehouses
        WHERE company_id = $1 AND warehouse_type = 'IN_TRANSIT'`,
      [transit.companyId, transit.sku['KOPI-A']],
    );
    assert.deepEqual(codes(await check(transit)), [
      'R-01',
      'R-02 TOTAL',
      'R-06 TOTAL',
      'R-09 QUANTITY',
    ]);
  });

  it('AT-REC-02: setiap purpose R-11', async () => {
    const { co } = await busy();
    const cases = [
      [
        'CUSTOMER_DEPOSIT',
        `UPDATE refunds SET deposit_amount = deposit_amount + 1 WHERE company_id = $1`,
      ],
      // Refund yang sudah dibayar tercatat belum dibayar: 30.000 kembali menjadi utang.
      [
        'REFUND_PAYABLE',
        `UPDATE refunds SET status = 'APPROVED', cash_bank_account_id = NULL, transferred_on = NULL,
                proof_id = NULL, paid_by = NULL, paid_at = NULL, payment_flag = NULL,
                payment_journal_id = NULL WHERE company_id = $1`,
        30_000,
      ],
      [
        'ACCOUNTS_PAYABLE',
        `UPDATE supplier_bills SET amount_paid = amount_paid + 1
          WHERE company_id = $1 AND amount_paid > 0`,
      ],
      ['GRNI', `UPDATE opening_grni_items SET value = value + 1 WHERE company_id = $1`],
      [
        'SHIPPING_PASS_THROUGH',
        `INSERT INTO shipping_pass_through_entries (id, tenant_id, company_id, order_id, entry_type,
             amount, source_type, source_id)
         SELECT gen_random_uuid(), tenant_id, company_id, order_id, 'REFUNDED', 1, 'REFUND', gen_random_uuid()
           FROM shipping_pass_through_entries WHERE company_id = $1 LIMIT 1`,
      ],
      // Belum dipakai di R1a: setiap baris jurnalnya adalah selisih.
      [
        'UNIQUE_CODE_CLEARING',
        `INSERT INTO journal_lines (id, tenant_id, company_id, journal_entry_id, line_no, account_id,
             credit, posting_purpose_line, created_by)
         SELECT gen_random_uuid(), tenant_id, company_id, journal_entry_id, 99, account_id, 1,
                'UNIQUE_CODE_CLEARING', created_by
           FROM journal_lines WHERE company_id = $1 LIMIT 1`,
      ],
    ];
    const seen = new Set();
    for (const [purpose, sql, diff = 1] of cases) {
      await corrupt(sql, [co.companyId]);
      seen.add(purpose);
      const run = await check(co);
      assert.deepEqual(codes(run), [...seen].map((p) => `R-11 ${p}`).sort(), `setelah ${purpose}`);
      const item = run.items.find((i) => i.part === purpose);
      assert.equal(Math.abs(Number(item.expected) - Number(item.actual)), diff, purpose);
    }
  });

  it('AT-REC-02: mapping pindah ke akun berjurnal manual, juga bersamaan, tidak berselisih', async () => {
    const co = await small();
    const account = async (code) =>
      (await q(`SELECT id FROM accounts WHERE company_id = $1 AND code = $2`, [co.companyId, code]))
        .rows[0].id;
    const target = randomUUID();
    await q(
      `INSERT INTO accounts (id, tenant_id, company_id, code, name, account_type, parent_id, is_header,
          normal_balance, status, created_by)
       SELECT $1, tenant_id, company_id, '2-9999', 'Uji', account_type, parent_id, false,
              normal_balance, 'ACTIVE', created_by
         FROM accounts WHERE id = (SELECT account_id FROM account_mappings
           WHERE company_id = $2 AND purpose = 'GRNI' AND valid_to IS NULL)`,
      [target, co.companyId],
    );
    const manual = async () => {
      let j = await createManualJournal(call(co), {
        description: 'Uji',
        lines: [
          { accountId: await account('1-2100'), debit: '1000', credit: '0' },
          { accountId: target, debit: '0', credit: '1000' },
        ],
        idempotencyKey: key(),
      });
      const step = (fn, user) =>
        fn(call(co, user), {
          journalEntryId: j.id,
          expectedUpdatedAt: j.updatedAt,
          idempotencyKey: key(),
        });
      j = await step(submitManualJournal, co.u1);
      return () => step(approveManualJournal, co.u2);
    };
    await (
      await manual()
    )();
    const waiting = await manual();
    const request = await proposeMapping(call(co), {
      purpose: 'GRNI',
      accountId: target,
      reason: 'uji pindah',
      idempotencyKey: key(),
    });
    const results = await Promise.allSettled([
      approveMapping(call(co, co.u2), {
        requestId: request.id,
        expectedUpdatedAt: request.updatedAt,
        idempotencyKey: key(),
      }),
      waiting(),
    ]);
    assert.equal(results[0].status, 'fulfilled', String(results[0].reason));
    if (results[1].status === 'rejected')
      assert.equal(results[1].reason.code, 'CONTROL_ACCOUNT_LOCKED');
    await passes(co, 'setelah mapping pindah');
    // Jurnal manual yang masuk selama akunnya sudah menjadi control account (penjaga dilewati).
    await corrupt(
      `UPDATE journal_entries SET posted_at = clock_timestamp()
        WHERE id = (SELECT id FROM journal_entries WHERE company_id = $1 AND entry_type = 'MANUAL'
                       AND status = 'POSTED' ORDER BY posted_at LIMIT 1)`,
      [co.companyId],
    );
    const locked = await check(co);
    assert.deepEqual(codes(locked), ['R-11 GRNI']);
    assert.deepEqual([locked.items[0].expected, locked.items[0].actual], ['0.0000', '1000.0000']);
  });

  it('AT-REC-03 [K]: posting yang selesai di tengah run tidak menimbulkan selisih', async () => {
    const co = await small();
    const mid = await check(co, { afterSnapshot: () => adjust(co, 'KOPI-A', 5) });
    assert.equal(mid.status, 'PASSED');
    // Terus-menerus: posting berjalan sepanjang beberapa run.
    let stop = false;
    const posting = (async () => {
      let n = 0;
      while (!stop) {
        await adjust(co, n % 2 === 0 ? 'KOPI-A' : 'KOPI-B', 3, '7');
        await adjust(co, n % 2 === 0 ? 'KOPI-A' : 'KOPI-B', -1);
        n += 1;
      }
      return n;
    })();
    for (let i = 0; i < 5; i += 1) await passes(co, `run ${String(i)}`);
    stop = true;
    assert.ok((await posting) > 0);
  });
});

describe('S10b laporan', () => {
  const inventoryGl = async (co) =>
    (
      await q(
        `SELECT coalesce(sum(debit - credit), 0)::float8 AS v FROM journal_lines
          WHERE company_id = $1 AND posting_purpose_line = 'INVENTORY'`,
        [co.companyId],
      )
    ).rows[0].v;

  it('AT-REC-07: valuasi = GL persediaan; deposit saldo awal bertanda; halaman, ekspor, izin', async () => {
    const { co, b, c } = await busy();
    const v = await inventoryValuation(call(co));
    assert.equal(Number(v.total), await inventoryGl(co));
    assert.equal(
      v.items.reduce((a, i) => a + Number(i.value), 0),
      Number(v.total),
    );
    assert.deepEqual(v.warehouses, [
      {
        warehouseId: co.wh,
        code: v.items[0].warehouseCode,
        name: v.items[0].warehouseName,
        value: v.total,
      },
    ]);
    assert.deepEqual(
      v.items.map((i) => i.skuCode).sort(),
      ['KOPI-A', 'KOPI-B'],
      'pool kosong tidak tampil',
    );
    const first = await inventoryValuation(call(co), { limit: 1 });
    const second = await inventoryValuation(call(co), { limit: 1, cursor: first.nextCursor });
    assert.deepEqual([...first.items, ...second.items], v.items);
    assert.equal(second.nextCursor, null);
    assert.deepEqual([second.total, second.warehouses], [v.total, v.warehouses], 'seluruh laporan');
    // Stok 0 dengan sisa nilai tetap tampil.
    await setPool(co, 'Kopi-a', 'inventory_value = 5', 'inventory_cost_balances');
    assert.ok((await inventoryValuation(call(co))).items.some((i) => i.skuCode === 'Kopi-a'));
    await setPool(co, 'Kopi-a', 'inventory_value = 0', 'inventory_cost_balances');

    const COST = 'inventory.cost.read';
    await rejectsCode(
      inventoryValuation(call(co, co.u1, ['inventory.read'])),
      'FORBIDDEN',
      'nilai',
    );
    await rejectsCode(exportValuation(call(co, co.u1, [COST])), 'FORBIDDEN', 'ekspor');
    const file = await exportValuation(call(co, co.u1, [COST, 'accounting.export.create']));
    assert.equal(file.rowCount, 2);
    assert.match(file.content, /KOPI-A/);

    const d = await openDepositsReport(call(co));
    assert.deepEqual(
      d.items.map((i) => [i.orderId, Number(i.balance), i.waitingFor, i.opening]).sort(),
      [
        [b.orderId, 30000, ['HANDOVER'], true],
        [c.orderId, 55555, ['HANDOVER'], true],
      ].sort(),
    );
    assert.equal(Number(d.total), 85555);
  });
});

describe('S10b antrean', () => {
  const runs = async (co) =>
    (
      await q(
        `SELECT id, trigger, status, attempts, scheduled_for, error_code, claimed_until
           FROM inventory_reconciliation_runs WHERE company_id = $1 ORDER BY started_at, id`,
        [co.companyId],
      )
    ).rows;

  it('AT-REC-04: jadwal sekali walau dua worker; hanya yang terakhir; mulai sejak company dibuat', async () => {
    const co = await company();
    await job();
    assert.deepEqual(await runs(co), [], 'jadwal sebelum company dibuat dilewati');
    await corrupt(
      `UPDATE companies SET created_at = now() - interval '5 days', timezone = 'Asia/Jakarta' WHERE id = $1`,
      [co.companyId],
    );
    await Promise.all([job(), job(), job()]);
    await job();
    const [run, ...rest] = await runs(co);
    assert.deepEqual([rest.length, run.trigger, run.status], [0, 'SCHEDULED', 'PASSED']);
    // 01:00 WIB = 18:00 UTC, dalam 24 jam terakhir.
    assert.equal(run.scheduled_for.toISOString().slice(11, 16), '18:00');
    assert.ok(Date.now() - run.scheduled_for.getTime() < 24 * 3600_000);

    // Nilai tersimpan tidak sah → default, dan dilaporkan.
    await q(
      `INSERT INTO config_parameters (id, tenant_id, company_id, parameter_key, value, version, created_by)
       VALUES ($1, $2, $3, 'inventory.reconciliation.schedule', '"0 1 * * 1"', 1, $4)`,
      [key(), tenantId, co.companyId, co.u1],
    );
    const invalid = [];
    await job({ onInvalidSchedule: (c) => invalid.push(c.companyId) });
    assert.equal(invalid.filter((id) => id === co.companyId).length, 1);
    assert.equal((await runs(co)).length, 1);
  });

  it('AT-REC-04: format jadwal', () => {
    assert.deepEqual(parseReconciliationSchedule('0 1 * * *'), { minute: 0, hours: [1] });
    assert.deepEqual(parseReconciliationSchedule('30 13,1 * * *'), { minute: 30, hours: [1, 13] });
    assert.deepEqual(parseReconciliationSchedule('5 */7 * * *'), {
      minute: 5,
      hours: [0, 7, 14, 21],
    });
    for (const bad of [
      '* 1 * * *',
      '0 * * * *',
      '0 24 * * *',
      '60 1 * * *',
      '0 */0 * * *',
      '0 */24 * * *',
      '0 1 * * 1',
      '0 1 1 * *',
      '0 1-3 * * *',
      '0  1 * * *',
      '',
      7,
      null,
    ])
      assert.equal(parseReconciliationSchedule(bad), null, String(bad));
  });

  it('AT-REC-04: run menunggu dipakai ulang; klaim kedaluwarsa diulang; tiga kali gagal → INTERNAL', async () => {
    const co = await small();
    await job();
    const ask = () => requestReconciliation(call(co), { idempotencyKey: key() });
    const asked = await Promise.all([ask(), ask(), ask(), ask()]);
    const { runId } = asked[0];
    assert.equal(new Set(asked.map((a) => a.runId)).size, 1, 'permintaan bersamaan');
    assert.equal((await ask()).runId, runId, 'masih menunggu');
    const boom = () => Promise.reject(new Error('uji gagal'));
    const state = async () => (await runs(co)).find((r) => r.id === runId);
    const expire = () =>
      corrupt(
        `UPDATE inventory_reconciliation_runs SET claimed_until = now() - interval '1 second' WHERE id = $1`,
        [runId],
      );
    errors.length = 0;
    await job({ afterSnapshot: boom });
    assert.deepEqual([(await state()).attempts, (await state()).status], [1, 'RUNNING']);
    assert.ok(errors.some(([, e]) => /uji gagal/.test(e.message)));
    await job();
    assert.equal((await state()).attempts, 1, 'menunggu jeda percobaan');
    const other = await ask();
    assert.notEqual(other.runId, runId, 'run yang sudah dikerjakan tidak dipakai ulang');

    // Percobaan lama yang masih hidup tidak dapat menulis hasil.
    await expire();
    await job({
      afterSnapshot: async () => {
        if ((await state()).attempts !== 2) return;
        await corrupt(`UPDATE inventory_reconciliation_runs SET attempts = 3 WHERE id = $1`, [
          runId,
        ]);
      },
    });
    assert.deepEqual([(await state()).attempts, (await state()).status], [3, 'RUNNING']);
    const { rows: ev } = await q(
      `SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = $1`,
      [runId],
    );
    assert.equal(ev[0].n, 0, 'tanpa event');
    await expire();
    errors.length = 0;
    await job();
    assert.ok(
      errors.some(([id]) => id === co.companyId),
      'run yang habis percobaannya dilaporkan',
    );
    const done = await getReconciliationRun(call(co), { runId });
    assert.deepEqual(
      [done.status, done.errorCode, done.exceptionCount, done.exceptionsByCheck],
      ['FAILED', 'INTERNAL', null, null],
    );
    assert.equal((await getReconciliationRun(call(co), { runId: other.runId })).status, 'PASSED');
    const list = await listReconciliationRuns(call(co), { limit: 1 });
    assert.equal(list.items[0].runId, other.runId, 'terbaru dulu');
    const next = await listReconciliationRuns(call(co), { limit: 1, cursor: list.nextCursor });
    assert.equal(next.items[0].runId, runId);
  });

  it('AT-REC-04: proses yang berhenti tidak mengklaim run berikutnya', async () => {
    const co = await small();
    await job();
    const { runId } = await requestReconciliation(call(co), { idempotencyKey: key() });
    const controller = new AbortController();
    const stop = () => {
      controller.abort();
      return Promise.resolve();
    };
    await job({ signal: controller.signal, afterSnapshot: stop });
    const next = await requestReconciliation(call(co), { idempotencyKey: key() });
    await job({ signal: controller.signal });
    const state = async (id) => (await runs(co)).find((r) => r.id === id);
    assert.deepEqual(
      [(await state(runId)).status, (await state(runId)).attempts],
      ['RUNNING', 1],
      'dihentikan di antara kueri',
    );
    assert.equal((await state(next.runId)).attempts, 0, 'tidak diklaim');
  });

  it('AT-REC-06: email untuk run terjadwal dan saat berubah gagal; penerima; angka tersembunyi', async () => {
    const co = await small();
    await job();
    await setPool(
      co,
      'KOPI-A',
      'inventory_value = 900, average_cost = 90',
      'inventory_cost_balances',
    );
    const event = async (runId) =>
      (await q(`SELECT payload, event_type FROM outbox_events WHERE aggregate_id = $1`, [runId]))
        .rows[0];
    const first = await check(co);
    const e1 = await event(first.runId);
    assert.equal(e1.event_type, 'inventory.reconciliation.failed');
    const payload = e1.payload.payload ?? e1.payload;
    assert.equal(payload.notify, true, 'lulus → gagal');
    const second = await check(co);
    const p2 = (await event(second.runId)).payload;
    assert.equal((p2.payload ?? p2).notify, false, 'masih gagal');
    await q(
      `INSERT INTO inventory_reconciliation_runs (id, tenant_id, company_id, trigger, scheduled_for)
       VALUES ($1, $2, $3, 'SCHEDULED', now())`,
      [key(), tenantId, co.companyId],
    );
    await job();
    const scheduled = (await runs(co)).filter((r) => r.trigger === 'SCHEDULED').at(-1);
    const p3 = (await event(scheduled.id)).payload;
    assert.equal((p3.payload ?? p3).notify, true, 'terjadwal selalu');

    // Penerima: pemegang izin menjalankan, bukan semua Finance.
    const clerk = await makeUser('Cici');
    await grant(co, clerk, ['payment.proof.review']);
    const identity = createHash('sha256').update('uji').digest();
    const envelope = (notify) => ({
      event_id: randomUUID(),
      event_name: 'inventory.reconciliation.failed',
      tenant_id: tenantId,
      company_id: co.companyId,
      payload: { runId: first.runId, status: 'FAILED', exceptionCount: 1, notify },
    });
    assert.equal(await handleNotificationEvent(pool, identity, envelope(false)), 'SKIPPED');
    assert.deepEqual(await handleNotificationEvent(pool, identity, envelope(true)), { created: 2 });
    const mail = renderNotification('reconciliation_failed', { storefrontName: 'Solva' });
    assert.ok(!/\d/.test(mail.text), 'tanpa angka');

    const RECON = 'inventory.reconciliation.read';
    const [hidden] = await exceptions(co, first.runId, [RECON]);
    assert.deepEqual(
      [hidden.check, hidden.skuCode, hidden.expected, hidden.actual, hidden.amountHidden],
      ['R-05', 'KOPI-A', null, null, true],
    );
    const [shown] = await exceptions(co, first.runId, [RECON, 'inventory.cost.read']);
    assert.deepEqual([shown.expected, shown.actual], ['1000.0000', '900.0000']);
    await rejectsCode(exceptions(co, first.runId, ['inventory.read']), 'FORBIDDEN', 'tanpa izin');
    const stranger = await company();
    await rejectsCode(exceptions(stranger, first.runId), 'NOT_FOUND', 'company lain');
  });
});

describe('S10b hitung ulang', () => {
  it('AT-INV-02: bukti rusak tidak memengaruhi posting; hitung ulang tetap dicatat dan memulihkan', async () => {
    const co = await small();
    await setPool(co, 'KOPI-A', 'balance_quantity_after = 999', 'inventory_cost_ledger');
    await adjust(co, 'KOPI-A', -4);
    const [p] = await projection(co);
    assert.deepEqual([p.on_hand, p.value], ['6.000000', '600.0000'], 'posting memakai proyeksi');
    assert.deepEqual(codes(await check(co)), ['R-06 RUNNING_QUANTITY']);
    const before = await projection(co);
    const r = await rebuild(co, 'KOPI-A');
    assert.deepEqual([r.changed, r.before, r.runId === null], [true, r.after, false]);
    assert.deepEqual(await projection(co), before);
    await job();
    await passes(co, 'setelah dicatat');
    // Bukti sesudah rebuild tetap diperiksa.
    await adjust(co, 'KOPI-A', 1);
    await passes(co, 'posting sesudah rebuild');
    const again = await rebuild(co, 'KOPI-A');
    assert.deepEqual([again.changed, again.runId], [false, null]);
    assert.equal(await count(co, 'inventory_projection_rebuilds'), 1);
  });

  it('AT-REC-05 [K]: rusak, dua penjualan, lalu setiap langkah §5.3 berakhir PASSED', async () => {
    const details = async (promise, reason) =>
      (await rejectsCode(promise, 'CONFLICT', reason, reason)).details;
    const broken = async (set, costSet) => {
      const co = await small();
      if (set) {
        await setPool(co, 'KOPI-A', `quantity_on_hand = ${set}`);
        await setPool(co, 'KOPI-A', `quantity_on_hand = ${set}`, 'inventory_balance_details');
      }
      if (costSet) await setPool(co, 'KOPI-A', costSet, 'inventory_cost_balances');
      return co;
    };

    // Rusak lalu satu posting: ledger benar, buktinya salah.
    const plain = await broken('9');
    await adjust(plain, 'KOPI-A', -1);
    await rebuild(plain, 'KOPI-A');
    await job();
    await passes(plain, 'rusak, posting, hitung ulang');

    // Stok negatif: 10 sebenarnya, 14 di layar, terjual 8 lalu 4.
    const negative = await broken('14');
    await adjust(negative, 'KOPI-A', -8);
    await adjust(negative, 'KOPI-A', -4);
    const short = await details(rebuild(negative, 'KOPI-A'), 'REBUILD_BELOW_ZERO');
    assert.equal(short.quantityShort, '2.000000');
    assert.equal(short.locations[0].quantityShort, '2.000000');
    const pv = await previewProjectionRebuild(call(negative), pool1(negative, 'KOPI-A'));
    assert.equal(pv.problem.code, 'REBUILD_BELOW_ZERO');
    assert.deepEqual(Object.values(pv.locationCodes).length, 1);
    await adjust(negative, 'KOPI-A', short.quantityShort);
    await rebuild(negative, 'KOPI-A');
    await job();
    // Stok 0 dengan sisa nilai: masuk 1 lalu keluar 1.
    const left = await check(negative);
    if (left.status === 'FAILED') {
      assert.deepEqual(codes(left), ['R-08 VALUE']);
      await adjust(negative, 'KOPI-A', 1);
      await adjust(negative, 'KOPI-A', -1);
    }
    await passes(negative, 'stok negatif');

    // Nilai negatif: 1.000 sebenarnya, 2.000 di layar, terjual 9.
    const value = await broken(null, 'inventory_value = 2000, average_cost = 200');
    await adjust(value, 'KOPI-A', -9);
    const v = await details(rebuild(value, 'KOPI-A'), 'REBUILD_BELOW_ZERO');
    assert.deepEqual(
      [v.quantityShort, v.valueShort, v.quantityForValue],
      ['0.000000', '800.0000', '4.000000'],
    );
    await adjust(value, 'KOPI-A', v.quantityForValue);
    await rebuild(value, 'KOPI-A');
    await adjust(value, 'KOPI-A', -Number(v.quantityForValue));
    await job();
    await passes(value, 'nilai negatif');

    // Reservasi melebihi stok sebenarnya.
    const reserved = await shop();
    await quiet(reserved);
    const o = await oldOrder(reserved, [['KOPI-A', 3, '1000']]);
    await post(reserved, await readyWith(reserved, [o], { stock: ['KOPI-A,3,100'] }));
    await setPool(reserved, 'KOPI-A', 'quantity_on_hand = 5');
    await setPool(reserved, 'KOPI-A', 'quantity_on_hand = 5', 'inventory_balance_details');
    await adjust(reserved, 'KOPI-A', -2);
    const r = await details(rebuild(reserved, 'KOPI-A'), 'REBUILD_BELOW_RESERVED');
    assert.equal(r.quantityShort, '2.000000');
    await adjust(reserved, 'KOPI-A', 2);
    await rebuild(reserved, 'KOPI-A');
    await job();
    await passes(reserved, 'reservasi');
  });

  it('AT-REC-05 [K]: bersamaan dengan posting pool yang sama, tanpa deadlock dan tanpa posting hilang', async () => {
    const co = await small();
    await setPool(co, 'KOPI-A', 'quantity_on_hand = 30');
    await setPool(co, 'KOPI-A', 'quantity_on_hand = 30', 'inventory_balance_details');
    // Pool sendiri: penghitung deadlock lengkap setelah semua koneksinya ditutup.
    const deadlocks = async () =>
      (
        await q(
          `SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`,
        )
      ).rows[0].n;
    const was = await deadlocks();
    const shared = pool;
    pool = new Pool({ connectionString: APP_URL, max: 10 });
    const work = [];
    for (let i = 0; i < 12; i += 1) {
      work.push(adjust(co, 'KOPI-A', i % 3 === 0 ? -1 : 2));
      if (i % 3 === 0) work.push(rebuild(co, 'KOPI-A'));
    }
    try {
      await Promise.all(work);
    } finally {
      await pool.end();
      pool = shared;
    }
    assert.equal(await deadlocks(), was, 'tanpa deadlock, juga yang tertutup percobaan ulang');
    await rebuild(co, 'KOPI-A');
    const [p] = await projection(co);
    assert.equal(p.on_hand, '22.000000', '10 + 8×2 − 4×1');
    await job();
    await passes(co, 'setelah bersamaan');
  });

  it('AT-REC-05: izin, alasan, idempotency, audit, dan data lama tidak berubah', async () => {
    const co = await small();
    const only = ['inventory.projection.rebuild'];
    await rejectsCode(
      rebuild(co, 'KOPI-A', {}, co.u1, ['inventory.cost.read']),
      'FORBIDDEN',
      'tanpa izin',
    );
    await rejectsCode(rebuild(co, 'KOPI-A', {}, co.u1, only), 'FORBIDDEN', 'tanpa izin nilai');
    await rejectsCode(
      previewProjectionRebuild(call(co, co.u1, only), pool1(co, 'KOPI-A')),
      'FORBIDDEN',
      'pratinjau tanpa izin nilai',
    );
    await rejectsCode(rebuild(co, 'KOPI-A', { reason: ' x ' }), 'VALIDATION_FAILED', 'alasan');
    await rejectsCode(
      rebuild(co, 'KOPI-A', { skuId: randomUUID() }),
      'NOT_FOUND',
      'barang tanpa stok',
    );
    const stranger = await shop();
    await rejectsCode(
      rebuild(stranger, 'KOPI-A', pool1(co, 'KOPI-A')),
      'NOT_FOUND',
      'company lain',
    );

    await setPool(co, 'KOPI-A', 'quantity_on_hand = 11');
    const ledger = () =>
      q(
        `SELECT md5(string_agg(l::text, '|' ORDER BY id)) AS h FROM inventory_cost_ledger l WHERE company_id = $1`,
        [co.companyId],
      );
    const was = (await ledger()).rows;
    const input = { ...pool1(co, 'KOPI-A'), reason: 'salah hitung', idempotencyKey: key() };
    const r = await rebuildProjection(call(co), input);
    assert.deepEqual(await rebuildProjection(call(co), input), r, 'kunci sama');
    assert.deepEqual((await ledger()).rows, was);
    const { rows } = await q(
      `SELECT action, before_snapshot->>'quantityOnHand' AS b, after_snapshot->>'quantityOnHand' AS a,
              after_snapshot->>'reason' AS reason
         FROM audit_logs WHERE company_id = $1 AND action = 'inventory.projection.rebuilt'`,
      [co.companyId],
    );
    assert.deepEqual(rows, [
      {
        action: 'inventory.projection.rebuilt',
        b: '11.000000',
        a: '10.000000',
        reason: 'salah hitung',
      },
    ]);
  });

  it('AT-REC-08: tidak ada kueri pemeriksaan yang membaca ledger berulang per pool', async () => {
    const co = await small();
    const scope = { tenantId, companyId: co.companyId };
    const plans = [];
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)`,
        [tenantId, co.companyId],
      );
      // Setiap kueri dijalankan, dan rencananya dicatat.
      const explain = {
        query: async (sql, params) => {
          if (/^\s*SELECT/.test(sql)) {
            const { rows } = await c.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
            plans.push([sql, rows[0]['QUERY PLAN'][0].Plan]);
          }
          return c.query(sql, params);
        },
      };
      await runChecks(explain, scope);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    assert.ok(plans.length >= 9);
    const inspect = (sql, node) => {
      const children = node.Plans ?? [];
      const inner = children.find((n) => n['Parent Relationship'] === 'Inner');
      if (node['Node Type'] === 'Nested Loop')
        assert.equal(inner['Node Type'], 'Values Scan', `nested loop: ${sql}`);
      assert.notEqual(node['Parent Relationship'], 'SubPlan', `subplan per baris: ${sql}`);
      for (const n of children) inspect(sql, n);
    };
    for (const [sql, plan] of plans) inspect(sql, plan);
  });

  it('AT-REC-08: 100 ribu movement < 60 detik', async () => {
    const co = await small();
    const N = 100_000;
    const SKUS = 2_000;
    // Statistik diambil sebelum data masuk: planner mengira tabelnya masih kecil.
    await q('ANALYZE inventory_movements, inventory_cost_ledger, inventory_balances');
    // Setiap SKU masuk 1 senilai 10 berulang kali.
    await sku(
      co,
      Array.from({ length: SKUS }, (_, i) => `BIG-${String(i)}`),
    );
    // Satu movement per SKU di setiap posting.
    await corrupt(
      `INSERT INTO inventory_postings (id, tenant_id, company_id, posting_type, source_type, source_id,
              idempotency_key, request_hash, occurred_at, document_date, effective_period_id,
              created_by, correlation_id)
       SELECT gen_random_uuid(), p.tenant_id, p.company_id, 'ADJUSTMENT', 'BIG', p.source_id,
              'big-' || g, p.request_hash, p.occurred_at, p.document_date, p.effective_period_id,
              p.created_by, p.correlation_id
         FROM inventory_postings p, generate_series(1, $2::int) g WHERE p.company_id = $1`,
      [co.companyId, N / SKUS],
    );
    await corrupt(
      `WITH m AS (INSERT INTO inventory_movements (id, tenant_id, company_id, inventory_posting_id,
                    warehouse_id, location_id, sku_id, movement_type, quantity_delta, source_type,
                    source_id, document_date, created_by, correlation_id)
                  SELECT gen_random_uuid(), p.tenant_id, p.company_id, p.id, l.warehouse_id, l.id, s.id,
                         'ADJUSTMENT_IN', 1, 'BIG', p.source_id, p.document_date, p.created_by,
                         p.correlation_id
                    FROM inventory_postings p
                    JOIN skus s ON s.company_id = p.company_id AND s.sku_code LIKE 'BIG-%'
                    JOIN warehouse_locations l ON l.warehouse_id = $2 AND l.is_default
                   WHERE p.company_id = $1 AND p.source_type = 'BIG'
                  RETURNING *)
       INSERT INTO inventory_cost_ledger (tenant_id, company_id, warehouse_id, sku_id,
              inventory_posting_id, inventory_movement_id, quantity_delta, value_delta, unit_cost,
              balance_quantity_after, balance_value_after, average_cost_after, transaction_type, created_by)
       SELECT tenant_id, company_id, warehouse_id, sku_id, inventory_posting_id, id, 1, 10, 10, r,
              r * 10, 10, 'ADJUSTMENT', created_by
         FROM (SELECT m.*, row_number() OVER (PARTITION BY sku_id ORDER BY id) AS r FROM m) x
        ORDER BY sku_id, r`,
      [co.companyId, co.wh],
    );
    await corrupt(
      `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id, quantity_on_hand)
       SELECT gen_random_uuid(), $2, $1, warehouse_id, sku_id, sum(quantity_delta)
         FROM inventory_movements WHERE company_id = $1 GROUP BY 4, 5
       ON CONFLICT DO NOTHING`,
      [co.companyId, tenantId],
    );
    await corrupt(
      `INSERT INTO inventory_balance_details (id, tenant_id, company_id, warehouse_id, location_id,
              sku_id, quantity_on_hand)
       SELECT gen_random_uuid(), $2, $1, warehouse_id, location_id, sku_id, sum(quantity_delta)
         FROM inventory_movements WHERE company_id = $1 GROUP BY 4, 5, 6 ON CONFLICT DO NOTHING`,
      [co.companyId, tenantId],
    );
    await corrupt(
      `INSERT INTO inventory_cost_balances (id, tenant_id, company_id, warehouse_id, sku_id,
              inventory_value, average_cost, last_cost_ledger_id)
       SELECT gen_random_uuid(), $2, $1, warehouse_id, sku_id, sum(value_delta), 10, max(id)
         FROM inventory_cost_ledger WHERE company_id = $1 GROUP BY 4, 5 ON CONFLICT DO NOTHING`,
      [co.companyId, tenantId],
    );
    await job();
    const t0 = performance.now();
    await passes(co, 'data besar');
    const ms = performance.now() - t0;
    console.log(`${String(N)} movement: ${String(Math.round(ms))} ms`);
    // Batas kontrak 60 detik; 10 detik menangkap kueri yang kembali tumbuh kuadratik.
    assert.ok(ms < 10_000, `${String(Math.round(ms))} ms`);
  });
});
