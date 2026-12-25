/**
 * R1a S8a — supplier, PO, dan penerimaan barang (kontrak docs/contracts/r1a/13-kontrak-purchasing.md;
 * FR-098, FR-099, DEC-R1A-62..71).
 *
 *   AT-PUR-01  (lapisan domain) Transisi PO, versi, rujukan, INV-C2.
 *   AT-PUR-02  US-015: dus → pcs, WAC, P-08; harga 0; SKU sama digabung.
 *   AT-PUR-03  Toleransi dari sisa qty; dua penerimaan bersamaan [K]; presisi qty.
 *   AT-PUR-04  Pembalikan: syarat stok, dua urutan, average pool kosong, konkurensi.
 *   AT-PUR-05  Scope gudang: tanpa harga di respons dan error.
 *   AT-PUR-06  Σ GRNI terbuka = GL [K]; kebijakan/mapping hilang → tanpa sisa; ekspor.
 *   AT-PUR-07  Rekening supplier.
 *
 * Data sintetis. Prasyarat: migration 0001…0025, role app_rw.
 */
/* global process, setTimeout */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  STRICT_POLICY_GATE,
  approveAdjustment,
  approvePurchaseOrder,
  cancelPurchaseOrder,
  closePurchaseOrder,
  configurePolicyGate,
  createAdjustment,
  createPurchaseOrder,
  createSupplier,
  ensureCompanyWarehouses,
  exportOpenGrni,
  getGoodsReceipt,
  getPurchaseOrder,
  getSupplier,
  listGoodsReceipts,
  listPurchaseOrders,
  listReceivableOrders,
  listSuppliers,
  openGrniReport,
  postGoodsReceipt,
  reverseGoodsReceipt,
  seedRegistry,
  setSupplierBankAccount,
  submitAdjustment,
  updatePurchaseOrder,
  updateSupplier,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

let admin;
let pool;
let tenantId;
const PLAN_ID = randomUUID();

/** Owner: semua permission pembelian + yang dibutuhkan fixture. */
const OWNER = [
  'purchasing.read@COMPANY',
  'purchasing.po.manage@COMPANY',
  'purchasing.po.approve@COMPANY',
  'purchasing.receipt.post@COMPANY',
  'purchasing.payment.record@COMPANY',
  'accounting.export.create@COMPANY',
  'catalog.manage@COMPANY',
  'inventory.read@COMPANY',
  'inventory.cost.read@COMPANY',
  'inventory.cost.set@COMPANY',
  'inventory.adjustment.create@COMPANY',
  'inventory.adjustment.approve@COMPANY',
];
/** Role Purchasing: tanpa persetujuan dan tanpa pembayaran. */
const BUYER = [
  'purchasing.read@COMPANY',
  'purchasing.po.manage@COMPANY',
  'purchasing.receipt.post@COMPANY',
];
const OPERATOR = ['purchasing.receipt.post@WAREHOUSE'];

const call = (co, userId, permissions) => ({
  pool,
  ctx: {
    correlationId: randomUUID(),
    audience: 'STAFF',
    userId,
    tenantId: co.tenantId,
    companyId: co.companyId,
    storefrontId: null,
    customerAccountId: null,
    permissions: new Set(permissions),
    platformRoles: new Set(),
    mfaSatisfied: true,
  },
});
const key = () => randomUUID();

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

/** User aktif + membership + role (grant tertentu) di company. */
async function member(co, grants, scopeType = 'COMPANY', warehouseId = null) {
  const userId = randomUUID();
  await admin.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $2, 'ACTIVE')`,
    [userId, `doc-${userId.slice(0, 8)}@example.com`],
  );
  await admin.query(
    `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by) VALUES ($1, $2, $3, 'ACTIVE', $3)`,
    [randomUUID(), co.tenantId, userId],
  );
  await admin.query(
    `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $4)`,
    [randomUUID(), co.tenantId, co.companyId, userId],
  );
  const roleId = randomUUID();
  await admin.query(
    `INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`,
    [roleId, co.tenantId, `DOC_${roleId.slice(0, 8)}`, userId],
  );
  for (const g of grants) {
    const [k, scope] = g.split('@');
    await admin.query(
      `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), co.tenantId, roleId, k, scope, userId],
    );
  }
  await admin.query(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, warehouse_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $4)`,
    [randomUUID(), co.tenantId, co.companyId, userId, roleId, scopeType, warehouseId],
  );
  return userId;
}

async function companyFixture({ approve = true, provision = true } = {}) {
  const companyId = randomUUID();
  const owner = randomUUID();
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
      [companyId, tenantId, `PT DOC ${companyId.slice(0, 8)}`, owner],
    );
    if (provision) {
      await c.query(`SELECT accounting_provision_company($1, $2, $3)`, [
        tenantId,
        companyId,
        owner,
      ]);
    }
    if (approve) {
      await c.query(
        `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id, approval_kind,
           approved_by, signer_title, build_ref, checklist_ref, created_by)
         SELECT $1, $2, $3, v.id, 'INTERNAL', $4, 'Direktur', 'test', 'C.1 sintetis', $4
           FROM posting_policy_versions v WHERE v.version_no = 1`,
        [randomUUID(), tenantId, companyId, owner],
      );
    }
    const wh = await ensureCompanyWarehouses(c, { tenantId, companyId, createdBy: owner });
    const w2 = randomUUID();
    await c.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'W2', 'W2', $4)`,
      [w2, tenantId, companyId, owner],
    );
    await c.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, is_default, created_by)
       VALUES ($1, $2, $3, $4, 'MAIN', 'Main', true, $5)`,
      [randomUUID(), tenantId, companyId, w2, owner],
    );
    const rak = randomUUID();
    await c.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, 'RAK-2', 'Rak 2', $5)`,
      [rak, tenantId, companyId, wh.defaultWarehouseId, owner],
    );
    const uom = randomUUID();
    const prod = randomUUID();
    await c.query(
      `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
      [uom, tenantId, companyId, owner],
    );
    await c.query(
      `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
       VALUES ($1, $2, $3, 'Kopi', 'kopi', 'ACTIVE', $4)`,
      [prod, tenantId, companyId, owner],
    );
    const skus = [];
    for (let i = 0; i < 3; i += 1) {
      const sku = randomUUID();
      await c.query(
        `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $5, $6, 'ACTIVE', $7)`,
        [sku, tenantId, companyId, prod, `D-${i}`, uom, owner],
      );
      skus.push(sku);
    }
    const { rows } = await c.query(
      `SELECT id FROM warehouse_locations WHERE warehouse_id = $1 AND is_default`,
      [wh.defaultWarehouseId],
    );
    await c.query('COMMIT');
    return {
      tenantId,
      companyId,
      w1: wh.defaultWarehouseId,
      w1Main: rows[0].id,
      w1Rak: rak,
      w2,
      transit: wh.inTransitId,
      skus,
    };
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

const TODAY = () => new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
const q = (sql, params) => admin.query(sql, params);

/** Company dengan owner, supplier, satuan DUS, dan konversi. */
async function setup(opts = {}) {
  const co = await companyFixture(opts);
  co.owner = await member(co, OWNER);
  co.as = call(co, co.owner, OWNER);
  co.pcs = (await q(`SELECT base_uom_id AS id FROM skus WHERE id = $1`, [co.skus[0]])).rows[0].id;
  co.dus = randomUUID();
  await q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'DUS', 'Dus', $4)`,
    [co.dus, co.tenantId, co.companyId, co.owner],
  );
  co.supplier = (
    await createSupplier(co.as, {
      supplierType: 'GOODS',
      name: 'PT Pemasok Uji',
      paymentTermDays: 30,
      idempotencyKey: key(),
    })
  ).supplierId;
  return co;
}

const line = (co, over = {}) => ({
  skuId: co.skus[0],
  warehouseId: co.w1,
  purchaseUomId: co.pcs,
  conversionToBase: '1',
  quantity: '10',
  unitPrice: '1000',
  ...over,
});

const act = (r, extra = {}) => ({
  purchaseOrderId: r.purchaseOrderId,
  expectedUpdatedAt: r.updatedAt,
  idempotencyKey: key(),
  ...extra,
});

async function draft(co, lines, extra = {}) {
  return createPurchaseOrder(co.as, {
    supplierId: co.supplier,
    orderDate: TODAY(),
    lines,
    idempotencyKey: key(),
    ...extra,
  });
}

/** PO disetujui + id baris menurut urutan. */
async function approved(co, lines, extra) {
  const r = await approvePurchaseOrder(co.as, act(await draft(co, lines, extra)));
  const { rows } = await q(
    `SELECT id FROM purchase_order_lines WHERE purchase_order_id = $1 ORDER BY line_no`,
    [r.purchaseOrderId],
  );
  return { ...r, lineIds: rows.map((x) => x.id) };
}

const poNow = async (co, id) => (await getPurchaseOrder(co.as, { purchaseOrderId: id })).updatedAt;

/** Terima: `items` = [[lineId, qty, locationId?]]. */
async function receive(co, po, items, extra = {}) {
  return postGoodsReceipt(extra.as ?? co.as, {
    purchaseOrderId: po.purchaseOrderId,
    warehouseId: extra.warehouseId ?? co.w1,
    expectedUpdatedAt: extra.expectedUpdatedAt ?? (await poNow(co, po.purchaseOrderId)),
    lines: items.map(([purchaseOrderLineId, quantity, locationId]) => ({
      purchaseOrderLineId,
      quantity,
      ...(locationId === undefined ? {} : { locationId }),
    })),
    idempotencyKey: extra.idempotencyKey ?? key(),
    ...(extra.documentDate === undefined ? {} : { documentDate: extra.documentDate }),
  });
}

const reverse = (co, r, extra = {}) =>
  reverseGoodsReceipt(co.as, {
    goodsReceiptId: r.goodsReceiptId,
    reason: 'salah input',
    expectedUpdatedAt: r.updatedAt,
    idempotencyKey: key(),
    ...extra,
  });

async function stock(co, sku = co.skus[0], wh = co.w1) {
  const { rows } = await q(
    `SELECT b.quantity_on_hand::float8 AS qty, c.inventory_value::float8 AS value,
            c.average_cost::float8 AS avg, c.last_cost_ledger_id IS NOT NULL AS history
       FROM inventory_balances b
       JOIN inventory_cost_balances c USING (tenant_id, company_id, warehouse_id, sku_id)
      WHERE b.company_id = $1 AND b.warehouse_id = $2 AND b.sku_id = $3`,
    [co.companyId, wh, sku],
  );
  return rows[0] ?? { qty: 0, value: 0, avg: 0, history: false };
}

/** Saldo GL satu purpose (kredit − debit). */
async function gl(co, purpose) {
  const { rows } = await q(
    `SELECT coalesce(sum(l.credit - l.debit), 0)::float8 AS n FROM journal_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id AND e.status = 'POSTED'
      WHERE l.company_id = $1 AND l.posting_purpose_line = $2`,
    [co.companyId, purpose],
  );
  return rows[0].n;
}

const grni = async (co) => Number((await openGrniReport(co.as)).total);

async function adjust(co, delta, { sku = co.skus[0], cost } = {}) {
  const a = await createAdjustment(co.as, {
    warehouseId: co.w1,
    reason: 'FOUND',
    lines: [
      {
        skuId: sku,
        quantityDelta: delta,
        ...(cost === undefined ? {} : { fallbackUnitCost: cost }),
      },
    ],
    idempotencyKey: key(),
  });
  const input = { adjustmentId: a.id, idempotencyKey: key() };
  const s = await submitAdjustment(co.as, { ...input, expectedUpdatedAt: a.updatedAt });
  return approveAdjustment(co.as, {
    ...input,
    idempotencyKey: key(),
    expectedUpdatedAt: s.updatedAt,
  });
}

async function setTolerance(co, pct) {
  await q(
    `INSERT INTO config_parameters (id, tenant_id, company_id, parameter_key, value, updated_by, created_by)
     VALUES ($1, $2, $3, 'purchasing.over_receipt_tolerance_pct', $4::jsonb, $5, $5)`,
    [randomUUID(), co.tenantId, co.companyId, JSON.stringify(pct), co.owner],
  );
}

const rowCounts = async (co) =>
  (
    await q(
      `SELECT (SELECT count(*) FROM goods_receipts WHERE company_id = $1)::int AS receipts,
              (SELECT count(*) FROM inventory_postings WHERE company_id = $1)::int AS postings,
              (SELECT count(*) FROM journal_entries WHERE company_id = $1)::int AS journals`,
      [co.companyId],
    )
  ).rows[0];

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 6 });
  pool = new Pool({ connectionString: APP_URL, max: 20 });
  configurePolicyGate(STRICT_POLICY_GATE);
  const c = await admin.connect();
  try {
    await seedRegistry(c);
  } finally {
    c.release();
  }
  await admin.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, $2, 'S3b') ON CONFLICT DO NOTHING`,
    [PLAN_ID, `S3BD-${PLAN_ID.slice(0, 6)}`],
  );
  tenantId = randomUUID();
  await admin.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenantId, `doc-${tenantId.slice(0, 8)}`, PLAN_ID],
  );
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('S8a: PO (AT-PUR-01)', () => {
  it('pembuat menyetujui sendiri: diaudit, tanpa flag SELF_APPROVED, event tanpa nilai', async () => {
    const co = await setup();
    const po = await approved(co, [line(co)]);
    const { rows } = await q(
      `SELECT after_snapshot, flags FROM audit_logs WHERE resource_id = $1 AND action = 'purchase_order.approved'`,
      [po.purchaseOrderId],
    );
    assert.equal(rows[0].after_snapshot.selfApproved, true);
    assert.deepEqual(rows[0].flags, []);
    const ev = await q(
      `SELECT payload FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'purchase_order.approved'`,
      [po.purchaseOrderId],
    );
    assert.equal(ev.rows.length, 1);
    const d = await getPurchaseOrder(co.as, { purchaseOrderId: po.purchaseOrderId });
    assert.match(d.poNumber, /^PO-\d{4}-000001$/);
    assert.equal(d.status, 'APPROVED');
    assert.equal(d.total, '10000.0000');
    assert.equal(d.supplierName, 'PT Pemasok Uji');
    assert.equal(d.lines[0].skuCode, 'D-0');
  });

  it('role tanpa persetujuan: hanya mengelola draf; batal APPROVED butuh penyetuju + alasan', async () => {
    const co = await setup();
    const buyer = call(co, await member(co, BUYER), BUYER);
    const d = await draft(co, [line(co)]);
    await rejectsCode(approvePurchaseOrder(buyer, act(d)), 'FORBIDDEN', 'setujui');
    const u = await updatePurchaseOrder(buyer, {
      ...act(d),
      supplierId: co.supplier,
      orderDate: TODAY(),
      note: 'ganti',
      lines: [line(co, { quantity: '4' }), line(co, { skuId: co.skus[1] })],
    });
    const stale = await rejectsCode(cancelPurchaseOrder(buyer, act(d)), 'CONFLICT', 'versi lama');
    assert.equal(stale.details.reason, 'STALE_PURCHASE_ORDER');
    const a = await approvePurchaseOrder(co.as, act(u));
    await rejectsCode(
      updatePurchaseOrder(buyer, {
        ...act(a),
        supplierId: co.supplier,
        orderDate: TODAY(),
        lines: [line(co)],
      }),
      'INVALID_STATE_TRANSITION',
      'ubah setelah disetujui',
    );
    await rejectsCode(
      cancelPurchaseOrder(buyer, act(a, { reason: 'batal saja' })),
      'FORBIDDEN',
      'batal APPROVED oleh pembeli',
    );
    await rejectsCode(cancelPurchaseOrder(co.as, act(a)), 'VALIDATION_FAILED', 'tanpa alasan');
    const c = await cancelPurchaseOrder(co.as, act(a, { reason: 'supplier habis' }));
    assert.equal(c.status, 'CANCELLED');
    const c2 = await cancelPurchaseOrder(buyer, act(await draft(co, [line(co)])));
    assert.equal(c2.status, 'CANCELLED', 'draf dibatalkan pembeli tanpa alasan');
  });

  it('tutup: alasan wajib bila ada sisa; sisa per baris masuk audit; penerimaan ditolak sesudahnya', async () => {
    const co = await setup();
    const po = await approved(co, [line(co)]);
    await rejectsCode(
      closePurchaseOrder(co.as, act(po)),
      'INVALID_STATE_TRANSITION',
      'belum diterima',
    );
    await receive(co, po, [[po.lineIds[0], '4']]);
    const v = {
      purchaseOrderId: po.purchaseOrderId,
      updatedAt: await poNow(co, po.purchaseOrderId),
    };
    await rejectsCode(closePurchaseOrder(co.as, act(v)), 'VALIDATION_FAILED', 'tanpa alasan');
    await rejectsCode(
      cancelPurchaseOrder(co.as, act(v, { reason: 'sudah diterima' })),
      'INVALID_STATE_TRANSITION',
      'batal setelah penerimaan',
    );
    const c = await closePurchaseOrder(co.as, act(v, { reason: 'sisa tidak dikirim' }));
    assert.equal(c.status, 'CLOSED');
    const { rows } = await q(
      `SELECT after_snapshot FROM audit_logs WHERE resource_id = $1 AND action = 'purchase_order.closed'`,
      [po.purchaseOrderId],
    );
    assert.deepEqual(rows[0].after_snapshot.remaining, [
      { lineId: po.lineIds[0], quantity: '6.000000' },
    ]);
    await rejectsCode(
      receive(co, po, [[po.lineIds[0], '1']]),
      'INVALID_STATE_TRANSITION',
      'terima setelah tutup',
    );
  });

  it('rujukan: supplier kurir/nonaktif, SKU tanpa stok, gudang transit, konversi, tanggal, presisi', async () => {
    const co = await setup();
    const bad = async (over, field, extra = {}) => {
      const e = await rejectsCode(
        draft(co, [line(co, over)], extra),
        'VALIDATION_FAILED',
        `${field} ${JSON.stringify(over)}`,
      );
      assert.ok(e.details.fieldErrors[field], `${field}: ${JSON.stringify(e.details)}`);
    };
    const courier = (
      await createSupplier(co.as, { supplierType: 'COURIER', name: 'Kurir', idempotencyKey: key() })
    ).supplierId;
    await bad({}, 'supplierId', { supplierId: courier });
    await bad({}, 'supplierId', { supplierId: randomUUID() });
    await bad({ warehouseId: co.transit }, 'lines.0.warehouseId');
    await bad({ skuId: randomUUID() }, 'lines.0.skuId');
    await bad({ conversionToBase: '2' }, 'lines.0.conversionToBase');
    await bad({ purchaseUomId: co.dus, conversionToBase: '0' }, 'lines.0.conversionToBase');
    await bad(
      { purchaseUomId: co.dus, conversionToBase: '0.333333', quantity: '0.1' },
      'lines.0.quantity',
    );
    await bad({ unitPrice: '-1' }, 'lines.0.unitPrice');
    await bad({}, 'orderDate', { orderDate: '2099-01-01' });
    await bad({}, 'orderDate', { orderDate: '2026-02-30' });
    await q(`UPDATE skus SET track_inventory = false WHERE id = $1`, [co.skus[2]]);
    await bad({ skuId: co.skus[2] }, 'lines.0.skuId');
    const d = await draft(co, [line(co)]);
    const s = await getSupplier(co.as, { supplierId: co.supplier });
    await updateSupplier(co.as, {
      supplierId: s.id,
      name: s.name,
      status: 'INACTIVE',
      expectedUpdatedAt: s.updatedAt,
      idempotencyKey: key(),
    });
    await rejectsCode(
      approvePurchaseOrder(co.as, act(d)),
      'VALIDATION_FAILED',
      'supplier nonaktif',
    );
  });

  it('INV-C2: base UOM SKU di baris PO tidak dapat diubah', async () => {
    const co = await setup();
    await draft(co, [line(co)]);
    await assert.rejects(
      q(`UPDATE skus SET base_uom_id = $2 WHERE id = $1`, [co.skus[0], co.dus]),
      (e) => e.constraint === 'purchase_order_lines_sku_fk',
    );
    await q(`UPDATE skus SET base_uom_id = $2 WHERE id = $1`, [co.skus[1], co.dus]);
  });

  it('izin dan versi: baca-saja tidak menulis; STALE_*; rujukan nonaktif diperiksa ulang', async () => {
    const co = await setup();
    const RO = ['purchasing.read@COMPANY'];
    const ro = call(co, await member(co, RO), RO);
    const fields = { supplierId: co.supplier, orderDate: TODAY(), lines: [line(co)] };
    const d = await draft(co, [line(co)]);
    for (const [label, go] of [
      ['create', () => createPurchaseOrder(ro, { ...fields, idempotencyKey: key() })],
      ['update', () => updatePurchaseOrder(ro, { ...act(d), ...fields })],
      ['approve', () => approvePurchaseOrder(ro, act(d))],
      ['cancel', () => cancelPurchaseOrder(ro, act(d))],
      ['close', () => closePurchaseOrder(ro, act(d))],
    ])
      await rejectsCode(go(), 'FORBIDDEN', label);
    await rejectsCode(
      createPurchaseOrder(co.as, { ...fields, idempotencyKey: { toString: 1 } }),
      'VALIDATION_FAILED',
      'kunci bukan string',
    );

    const s = await getSupplier(co.as, { supplierId: co.supplier });
    const old = new Date(Date.parse(s.updatedAt) - 1000).toISOString();
    const e = await rejectsCode(
      updateSupplier(co.as, {
        supplierId: s.id,
        name: s.name,
        status: 'ACTIVE',
        expectedUpdatedAt: old,
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'supplier basi',
    );
    assert.equal(e.details.reason, 'STALE_SUPPLIER');

    for (const [sql, id] of [
      [`UPDATE skus SET status = $2 WHERE id = $1`, co.skus[0]],
      [`UPDATE uoms SET status = $2 WHERE id = $1`, co.pcs],
    ]) {
      await q(sql, [id, 'INACTIVE']);
      await rejectsCode(draft(co, [line(co)]), 'VALIDATION_FAILED', 'buat dengan rujukan nonaktif');
      await rejectsCode(approvePurchaseOrder(co.as, act(d)), 'VALIDATION_FAILED', 'setujui');
      await q(sql, [id, 'ACTIVE']);
    }

    // Persetujuan menunggu perubahan supplier yang sedang berjalan, lalu melihat hasilnya.
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE suppliers SET status = 'INACTIVE' WHERE id = $1`, [co.supplier]);
      const pending = approvePurchaseOrder(co.as, act(d)).then(
        () => 'OK',
        (err) => err.code,
      );
      assert.equal(
        await Promise.race([pending, new Promise((res) => setTimeout(res, 200, 'menunggu'))]),
        'menunggu',
      );
      await c.query('COMMIT');
      assert.equal(await pending, 'VALIDATION_FAILED');
    } finally {
      c.release();
    }
  });

  it('PO yang mustahil diterima ditolak saat dibuat; presisi memakai QUANTITY_PRECISION', async () => {
    const co = await setup();
    const tiny = { purchaseUomId: co.dus, conversionToBase: '0.000001', unitPrice: '100000000000' };
    await rejectsCode(draft(co, [line(co, tiny)]), 'VALIDATION_FAILED', 'biaya satuan');
    const big = Array.from({ length: 200 }, () =>
      line(co, { quantity: '1', unitPrice: '9999999999999' }),
    );
    await rejectsCode(draft(co, big), 'VALIDATION_FAILED', 'total');
    const e = await rejectsCode(
      draft(co, [
        line(co, { purchaseUomId: co.dus, conversionToBase: '0.333333', quantity: '0.1' }),
      ]),
      'VALIDATION_FAILED',
      'presisi',
    );
    assert.equal(e.details.reason, 'QUANTITY_PRECISION');
  });

  it('daftar: filter dan kursor; company lain → NOT_FOUND', async () => {
    const co = await setup();
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push((await draft(co, [line(co)])).purchaseOrderId);
    const p1 = await listPurchaseOrders(co.as, { limit: 2 });
    assert.deepEqual(
      p1.items.map((x) => x.id),
      [ids[2], ids[1]],
    );
    const p2 = await listPurchaseOrders(co.as, { limit: 2, cursor: p1.nextCursor });
    assert.deepEqual([p2.items.map((x) => x.id), p2.nextCursor], [[ids[0]], null]);
    assert.equal((await listPurchaseOrders(co.as, { status: 'APPROVED' })).items.length, 0);
    assert.equal((await listPurchaseOrders(co.as, { poNumber: 'PO-' })).items.length, 3);
    const other = await setup();
    await rejectsCode(
      getPurchaseOrder(other.as, { purchaseOrderId: ids[0] }),
      'NOT_FOUND',
      'company lain',
    );
    assert.equal((await listPurchaseOrders(other.as)).items.length, 0);
  });
});

describe('S8a: penerimaan (AT-PUR-02, AT-PUR-03)', () => {
  it('US-015: dus isi 24 diterima bertahap; WAC, unit cost, P-08, status', async () => {
    const co = await setup();
    const po = await approved(co, [
      line(co, {
        purchaseUomId: co.dus,
        conversionToBase: '24',
        quantity: '3',
        unitPrice: '100000',
      }),
    ]);
    const r1 = await receive(co, po, [[po.lineIds[0], '1']]);
    assert.equal(r1.purchaseOrderStatus, 'PARTIALLY_RECEIVED');
    assert.match(r1.receiptNumber, /^GR-\d{4}-000001$/);
    assert.deepEqual(await stock(co), {
      qty: 24,
      value: 100000,
      avg: 4166.66666667,
      history: true,
    });
    const d = await getGoodsReceipt(co.as, { goodsReceiptId: r1.goodsReceiptId });
    assert.equal(d.lines[0].quantityBase, '24.000000');
    assert.equal(d.lines[0].unitCostBase, '4166.66666667');
    assert.equal(d.totalValue, '100000.0000');
    assert.deepEqual(
      d.journals.map((j) => j.postingPurpose),
      ['P-08'],
    );
    const r2 = await receive(co, po, [[po.lineIds[0], '2']]);
    assert.equal(r2.purchaseOrderStatus, 'RECEIVED');
    assert.equal((await stock(co)).qty, 72);
    assert.equal(await gl(co, 'GRNI'), 300000);
    assert.equal(await gl(co, 'INVENTORY'), -300000);
    await rejectsCode(
      receive(co, po, [[po.lineIds[0], '1']]),
      'INVALID_STATE_TRANSITION',
      'PO sudah lengkap',
    );
    const ev = await q(
      `SELECT payload FROM outbox_events WHERE company_id = $1 AND event_type = 'goods_receipt.posted' ORDER BY recorded_at`,
      [co.companyId],
    );
    assert.deepEqual(Object.keys(ev.rows[0].payload.payload ?? ev.rows[0].payload).sort(), [
      'purchaseOrderId',
      'receiptId',
      'warehouseId',
    ]);
  });

  it('SKU sama dua baris (bonus harga 0) digabung satu movement; nilai per baris tetap', async () => {
    const co = await setup();
    const po = await approved(co, [
      line(co, { quantity: '10', unitPrice: '1100' }),
      line(co, { quantity: '1', unitPrice: '0' }),
    ]);
    const r = await receive(co, po, [
      [po.lineIds[0], '10'],
      [po.lineIds[1], '1'],
    ]);
    assert.deepEqual(await stock(co), { qty: 11, value: 11000, avg: 1000, history: true });
    const d = await getGoodsReceipt(co.as, { goodsReceiptId: r.goodsReceiptId });
    assert.deepEqual(
      d.lines.map((l) => l.value),
      ['11000.0000', '0.0000'],
    );
    const m = await q(`SELECT count(*)::int AS n FROM inventory_movements WHERE company_id = $1`, [
      co.companyId,
    ]);
    assert.equal(m.rows[0].n, 1);
    assert.equal((await reverse(co, r)).status, 'REVERSED', 'gabungan dapat dibalik');
    assert.equal((await stock(co)).qty, 0);
  });

  it('seluruhnya harga 0: stok masuk tanpa jurnal', async () => {
    const co = await setup();
    const po = await approved(co, [line(co, { unitPrice: '0' })]);
    const r = await receive(co, po, [[po.lineIds[0], '10']]);
    const d = await getGoodsReceipt(co.as, { goodsReceiptId: r.goodsReceiptId });
    assert.deepEqual(d.journals, [{ postingPurpose: 'P-08', journalNumber: null }]);
    assert.equal((await openGrniReport(co.as)).items.length, 0);
    assert.equal((await reverse(co, r)).status, 'REVERSED');
  });

  it('lokasi per baris; lokasi gudang lain, baris PO lain, tanggal ditolak', async () => {
    const co = await setup();
    const po = await approved(co, [line(co), line(co, { warehouseId: co.w2 })]);
    const other = await approved(co, [line(co)]);
    const r = await receive(co, po, [[po.lineIds[0], '2', co.w1Rak]]);
    await q(`UPDATE warehouse_locations SET status = 'INACTIVE' WHERE id = $1`, [
      (
        await q(
          `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, created_by)
           VALUES ($1, $2, $3, $4, 'OFF', 'Off', $5) RETURNING id`,
          [(co.off = randomUUID()), co.tenantId, co.companyId, co.w1, co.owner],
        )
      ).rows[0].id,
    ]);
    const d = await getGoodsReceipt(co.as, { goodsReceiptId: r.goodsReceiptId });
    assert.equal(d.lines[0].locationCode, 'RAK-2');
    for (const [items, field, extra] of [
      [[[po.lineIds[1], '1']], 'lines.0.purchaseOrderLineId'],
      [[[other.lineIds[0], '1']], 'lines.0.purchaseOrderLineId'],
      [[[po.lineIds[1], '1', co.w1Main]], 'lines.0.locationId', { warehouseId: co.w2 }],
      [[[po.lineIds[0], '1', co.off]], 'lines.0.locationId'],
      [[[po.lineIds[0], '1']], 'documentDate', { documentDate: '2020-01-01' }],
      [[[po.lineIds[0], '1']], 'documentDate', { documentDate: '2099-01-01' }],
      [
        [
          [po.lineIds[0], '1'],
          [po.lineIds[0], '1'],
        ],
        'lines.1.purchaseOrderLineId',
      ],
    ]) {
      const e = await rejectsCode(receive(co, po, items, extra), 'VALIDATION_FAILED', field);
      assert.ok(e.details.fieldErrors[field], `${field}: ${JSON.stringify(e.details)}`);
    }
  });

  it('toleransi 0 dan 10% dihitung dari sisa, bukan dari qty PO', async () => {
    const co = await setup();
    const po = await approved(co, [line(co)]);
    const e = await rejectsCode(
      receive(co, po, [[po.lineIds[0], '10.000001']]),
      'OVER_RECEIPT',
      '0%',
    );
    assert.deepEqual(e.details.lines, [
      { purchaseOrderLineId: po.lineIds[0], maximum: '10.000000' },
    ]);
    await setTolerance(co, 10);
    await receive(co, po, [[po.lineIds[0], '8']]);
    const e2 = await rejectsCode(receive(co, po, [[po.lineIds[0], '2.3']]), 'OVER_RECEIPT', '10%');
    assert.equal(e2.details.lines[0].maximum, '2.200000');
    const r = await receive(co, po, [[po.lineIds[0], '2.2']]);
    assert.equal(r.purchaseOrderStatus, 'RECEIVED');
  });

  it('dua penerimaan bersamaan: satu berhasil, qty tidak melewati PO [K]; replay sama', async () => {
    const co = await setup();
    const po = await approved(co, [line(co)]);
    const expectedUpdatedAt = await poNow(co, po.purchaseOrderId);
    const rs = await Promise.allSettled(
      [0, 1, 2].map(() => receive(co, po, [[po.lineIds[0], '10']], { expectedUpdatedAt })),
    );
    assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1);
    for (const r of rs) if (r.status === 'rejected') assert.equal(r.reason.code, 'CONFLICT');
    assert.equal((await stock(co)).qty, 10);

    const po2 = await approved(co, [line(co)]);
    const same = {
      expectedUpdatedAt: await poNow(co, po2.purchaseOrderId),
      idempotencyKey: key(),
    };
    const a = await receive(co, po2, [[po2.lineIds[0], '5']], same);
    const b = await receive(co, po2, [[po2.lineIds[0], '5']], same);
    assert.deepEqual(a, b);
    assert.equal((await stock(co)).qty, 15);
  });

  it('qty × konversi di luar 6 desimal ditolak saat menerima', async () => {
    const co = await setup();
    const po = await approved(co, [
      line(co, { purchaseUomId: co.dus, conversionToBase: '0.333333', quantity: '3' }),
    ]);
    const e = await rejectsCode(
      receive(co, po, [[po.lineIds[0], '0.5']]),
      'VALIDATION_FAILED',
      'presisi',
    );
    assert.ok(e.details.fieldErrors['lines.0.quantity']);
    assert.equal(e.details.reason, 'QUANTITY_PRECISION');
  });

  it('200 baris diterima 10 kali: waktu tidak tumbuh dengan isi PO', async () => {
    const co = await setup();
    const po = await approved(
      co,
      Array.from({ length: 200 }, () => line(co)),
    );
    const times = [];
    for (let i = 0; i < 10; i += 1) {
      const at = Date.now();
      await receive(
        co,
        po,
        po.lineIds.map((id) => [id, '1']),
      );
      times.push(Date.now() - at);
      // Statistik seperti setelah autovacuum: tanpa ini planner menebak index (tenant, company) dan
      // lamanya bergantung pada kebetulan autovacuum berjalan atau tidak di tengah uji.
      if (i === 0) await q('ANALYZE goods_receipts, goods_receipt_lines, purchase_order_lines');
    }
    // Batas longgar untuk CI; pemeriksaan per PO (bukan per baris) memakan 2–4 detik di sini.
    assert.ok(Math.min(...times.slice(-3)) < 1500, `ms: ${times.join(', ')}`);
    assert.equal((await stock(co)).qty, 2000);
  });
});

describe('S8a: pembalikan (AT-PUR-04)', () => {
  it('qty, nilai, GRNI, dan status PO kembali; dua kali ditolak; PO lalu dapat dibatalkan', async () => {
    const co = await setup();
    const po = await approved(co, [line(co)]);
    const r = await receive(co, po, [[po.lineIds[0], '10']]);
    const v = await reverse(co, r);
    assert.deepEqual([v.status, v.purchaseOrderStatus], ['REVERSED', 'APPROVED']);
    assert.equal(await gl(co, 'GRNI'), 0);
    assert.equal(await grni(co), 0);
    await rejectsCode(reverse(co, v), 'INVALID_STATE_TRANSITION', 'dua kali');
    const d = await getGoodsReceipt(co.as, { goodsReceiptId: r.goodsReceiptId });
    assert.equal(d.reversal.reason, 'salah input');
    assert.equal(d.journals.length, 2);
    const c = await cancelPurchaseOrder(
      co.as,
      act({ ...po, updatedAt: await poNow(co, po.purchaseOrderId) }, { reason: 'batal' }),
    );
    assert.equal(c.status, 'CANCELLED');
  });

  it('ditolak setelah stok keluar atau direservasi; tanpa sisa', async () => {
    const co = await setup();
    const po = await approved(co, [line(co)]);
    const r = await receive(co, po, [[po.lineIds[0], '10']]);
    await adjust(co, '-1');
    const before = await rowCounts(co);
    await rejectsCode(reverse(co, r), 'REVERSAL_NOT_ALLOWED', 'stok keluar');
    assert.deepEqual(await rowCounts(co), before);

    const co2 = await setup();
    const po2 = await approved(co2, [line(co2)]);
    const r2 = await receive(co2, po2, [[po2.lineIds[0], '10']]);
    const old = new Date(Date.parse(r2.updatedAt) - 1000).toISOString();
    const stale = await rejectsCode(
      reverse(co2, r2, { expectedUpdatedAt: old }),
      'CONFLICT',
      'penerimaan basi',
    );
    assert.equal(stale.details.reason, 'STALE_RECEIPT');
    await q(`UPDATE inventory_balances SET quantity_reserved = 1 WHERE company_id = $1`, [
      co2.companyId,
    ]);
    await rejectsCode(reverse(co2, r2), 'REVERSAL_NOT_ALLOWED', 'direservasi');
  });

  for (const order of ['lama dulu', 'baru dulu']) {
    it(`dua penerimaan salah pada SKU yang sama dibalik keduanya, ${order}`, async () => {
      const co = await setup();
      const po = await approved(co, [
        line(co, { unitPrice: '1000' }),
        line(co, { unitPrice: '3000' }),
      ]);
      const r1 = await receive(co, po, [[po.lineIds[0], '10']]);
      const r2 = await receive(co, po, [[po.lineIds[1], '10']]);
      const [a, b] = order === 'lama dulu' ? [r1, r2] : [r2, r1];
      await reverse(co, a);
      const mid = await stock(co);
      assert.deepEqual([mid.qty, mid.value], order === 'lama dulu' ? [10, 30000] : [10, 10000]);
      await reverse(co, b);
      assert.deepEqual(await stock(co), { qty: 0, value: 0, avg: 0, history: false });
      assert.equal(await gl(co, 'GRNI'), 0);
      assert.equal(await gl(co, 'INVENTORY'), 0);
    });
  }

  it('pool kosong setelah pembalikan: average lama dipulihkan, atau unit cost diminta lagi', async () => {
    const co = await setup();
    await adjust(co, '10', { cost: '100' });
    await adjust(co, '-10');
    const po = await approved(co, [line(co, { unitPrice: '1000000' })]);
    await reverse(co, await receive(co, po, [[po.lineIds[0], '10']]));
    assert.deepEqual(await stock(co), { qty: 0, value: 0, avg: 100, history: true });
    await adjust(co, '1');
    assert.equal((await stock(co)).value, 100, 'harga salah ketik tidak dipakai');

    const fresh = await setup();
    const po2 = await approved(fresh, [line(fresh, { unitPrice: '1000000' })]);
    await reverse(fresh, await receive(fresh, po2, [[po2.lineIds[0], '10']]));
    await rejectsCode(adjust(fresh, '1'), 'VALIDATION_FAILED', 'unit cost wajib');
    await adjust(fresh, '1', { cost: '50' });
    assert.equal((await stock(fresh)).value, 50);
  });

  it('adjustment masuk di antaranya ditandai; pembalikan bersamaan → satu berhasil', async () => {
    const co = await setup();
    const po = await approved(co, [line(co)]);
    const r = await receive(co, po, [[po.lineIds[0], '10']]);
    const get = async () =>
      (await getGoodsReceipt(co.as, { goodsReceiptId: r.goodsReceiptId })).adjustedSince;
    assert.equal(await get(), false);
    await adjust(co, '1');
    assert.equal(await get(), true);
    const rs = await Promise.allSettled([reverse(co, r), reverse(co, r)]);
    assert.equal(rs.filter((x) => x.status === 'fulfilled').length, 1);
    assert.equal((await stock(co)).qty, 1);
  });

  it('PO CLOSED: penerimaan tetap dapat dibalik dan PO tetap CLOSED; pembeli ditolak', async () => {
    const co = await setup();
    const po = await approved(co, [line(co)]);
    const r = await receive(co, po, [[po.lineIds[0], '10']]);
    await closePurchaseOrder(co.as, act({ ...po, updatedAt: await poNow(co, po.purchaseOrderId) }));
    const buyer = call(co, await member(co, BUYER), BUYER);
    await rejectsCode(
      reverseGoodsReceipt(buyer, {
        goodsReceiptId: r.goodsReceiptId,
        reason: 'salah input',
        expectedUpdatedAt: r.updatedAt,
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'pembeli membalik',
    );
    assert.equal((await reverse(co, r)).purchaseOrderStatus, 'CLOSED');
  });
});

describe('S8a: scope gudang (AT-PUR-05)', () => {
  it('operator: hanya gudangnya, tanpa harga di respons dan error', async () => {
    const co = await setup();
    const op = call(co, await member(co, OPERATOR, 'WAREHOUSE', co.w1), []);
    const price = '7654321';
    const po = await approved(co, [
      line(co, { unitPrice: price }),
      line(co, { warehouseId: co.w2, unitPrice: price }),
    ]);
    const only2 = await approved(co, [line(co, { warehouseId: co.w2 })]);
    const open = await listReceivableOrders(op);
    for (const o of open.items)
      for (const l of o.lines) assert.ok(Number.isInteger(l.lineNo) && l.lineNo > 0);
    assert.deepEqual(
      open.items.map((o) => [o.purchaseOrderId, o.lines.map((l) => l.warehouseId)]),
      [[po.purchaseOrderId, [co.w1]]],
    );
    const seen = [open];
    const base = { as: op, expectedUpdatedAt: open.items[0].updatedAt };
    const over = await rejectsCode(
      receive(co, po, [[po.lineIds[0], '99']], base),
      'OVER_RECEIPT',
      'lebih',
    );
    seen.push({ m: over.message, d: over.details });
    await rejectsCode(
      receive(co, po, [[po.lineIds[1], '1']], { ...base, warehouseId: co.w2 }),
      'NOT_FOUND',
      'gudang lain',
    );
    await rejectsCode(
      receive(co, only2, [[only2.lineIds[0], '1']], base),
      'NOT_FOUND',
      'PO tanpa baris di gudangnya',
    );
    const r = await receive(co, po, [[po.lineIds[0], '3']], base);
    const r2 = await receive(co, po, [[po.lineIds[1], '1']], { warehouseId: co.w2 });
    const list = await listGoodsReceipts(op);
    assert.deepEqual(
      list.items.map((x) => x.id),
      [r.goodsReceiptId],
    );
    const got = await getGoodsReceipt(op, { goodsReceiptId: r.goodsReceiptId });
    seen.push(r, list, got);
    const text = JSON.stringify(seen);
    for (const word of [price, '22962963', 'totalValue', 'unitCostBase', '"value"', 'journals'])
      assert.ok(!text.includes(word), `bocor: ${word}`);
    await rejectsCode(
      getGoodsReceipt(op, { goodsReceiptId: r2.goodsReceiptId }),
      'NOT_FOUND',
      'penerimaan gudang lain',
    );
    await rejectsCode(
      getPurchaseOrder(op, { purchaseOrderId: po.purchaseOrderId }),
      'FORBIDDEN',
      'po.get',
    );
    await rejectsCode(openGrniReport(op), 'FORBIDDEN', 'laporan');
    const none = call(co, await member(co, []), []);
    await rejectsCode(listReceivableOrders(none), 'FORBIDDEN', 'tanpa hak');
    await rejectsCode(listGoodsReceipts(none), 'FORBIDDEN', 'daftar tanpa hak');
  });
});

describe('S8a: GRNI dan rekening (AT-PUR-06, AT-PUR-07)', () => {
  it('Σ GRNI terbuka = GL setelah campuran terima dan balik [K]; ekspor diaudit', async () => {
    const co = await setup();
    const po = await approved(co, [
      line(co, { quantity: '7.5', unitPrice: '333.3333' }),
      line(co, { skuId: co.skus[1], quantity: '3', unitPrice: '0.0001' }),
      line(co, { warehouseId: co.w2, quantity: '9', unitPrice: '12345.6789' }),
    ]);
    await receive(co, po, [
      [po.lineIds[0], '2.5'],
      [po.lineIds[1], '3'],
    ]);
    const r = await receive(co, po, [[po.lineIds[0], '5']]);
    await receive(co, po, [[po.lineIds[2], '9']], { warehouseId: co.w2 });
    await reverse(co, r);
    assert.equal(await grni(co), await gl(co, 'GRNI'));
    assert.equal(await grni(co), 111944.4437);
    const x = await exportOpenGrni(co.as);
    assert.equal(x.rowCount, 2);
    assert.match(x.content, /PT Pemasok Uji/);
    const { rows } = await q(
      `SELECT after_snapshot FROM audit_logs WHERE company_id = $1 AND action = 'report.exported'`,
      [co.companyId],
    );
    assert.deepEqual(rows[0].after_snapshot, { report: 'OPEN_GRNI', rowCount: 2 });
    const buyer = call(co, await member(co, BUYER), BUYER);
    await rejectsCode(exportOpenGrni(buyer), 'FORBIDDEN', 'ekspor tanpa hak');
  });

  it('GRNI terbuka: tanggal dokumen terlama dulu, juga antarhalaman; kursor rusak ditolak', async () => {
    const co = await setup();
    const day = (n) => new Date(Date.parse(TODAY()) - n * 86_400_000).toISOString().slice(0, 10);
    const po = await approved(co, [line(co)], { orderDate: day(30) });
    for (const n of [0, 20, 5])
      await receive(co, po, [[po.lineIds[0], '1']], { documentDate: day(n) });
    const seen = [];
    let cursor;
    do {
      const p = await openGrniReport(co.as, { limit: 1, cursor });
      seen.push(...p.items.map((x) => x.ageDays));
      assert.equal(p.total, '3000.0000');
      cursor = p.nextCursor;
    } while (cursor !== null);
    assert.deepEqual(seen, [20, 5, 0]);
    await rejectsCode(openGrniReport(co.as, { cursor: 'abc' }), 'VALIDATION_FAILED', 'kursor');
  });

  it('kebijakan belum disahkan atau akuntansi belum ada → ditolak tanpa sisa', async () => {
    for (const [opts, code] of [
      [{ approve: false }, 'POLICY_APPROVAL_REQUIRED'],
      [{ provision: false }, 'ACCOUNT_MAPPING_MISSING'],
    ]) {
      const co = await setup(opts);
      const po = await approved(co, [line(co)]);
      const before = await rowCounts(co);
      await rejectsCode(receive(co, po, [[po.lineIds[0], '1']]), code, code);
      assert.deepEqual(await rowCounts(co), before);
      const d = await getPurchaseOrder(co.as, { purchaseOrderId: po.purchaseOrderId });
      assert.equal(d.lines[0].quantityReceived, '0.000000');
    }
  });

  it('rekening supplier: disamarkan, hanya payment.record, tidak tersimpan di tempat lain', async () => {
    const co = await setup();
    const s = await getSupplier(co.as, { supplierId: co.supplier });
    const input = {
      supplierId: s.id,
      bankName: 'Bank Uji',
      accountNumber: '98-7654.3210 123',
      accountHolder: 'PT Pemasok Uji',
      expectedUpdatedAt: s.updatedAt,
    };
    const buyer = call(co, await member(co, BUYER), BUYER);
    await rejectsCode(setSupplierBankAccount(buyer, input), 'FORBIDDEN', 'pembeli');
    const set = await setSupplierBankAccount(co.as, input);
    assert.equal(set.accountNumberLast4, '0123');
    const stale = await rejectsCode(
      setSupplierBankAccount(co.as, input),
      'CONFLICT',
      'kirim ulang',
    );
    assert.equal(stale.details.reason, 'STALE_SUPPLIER');
    const masked = (await getSupplier(buyer, { supplierId: s.id })).bankAccount;
    assert.deepEqual(masked, { bankName: 'Bank Uji', accountNumberLast4: '0123' });
    assert.equal(
      (await getSupplier(co.as, { supplierId: s.id })).bankAccount.accountNumber,
      '9876543210123',
    );
    for (const t of ['audit_logs', 'outbox_events', 'idempotency_records']) {
      const { rows } = await q(
        `SELECT count(*)::int AS n FROM ${t} x WHERE company_id = $1 AND to_jsonb(x)::text LIKE '%9876543210123%'`,
        [co.companyId],
      );
      assert.equal(rows[0].n, 0, t);
    }
    const v = await q(`SELECT version FROM supplier_bank_accounts WHERE supplier_id = $1`, [s.id]);
    assert.deepEqual(v.rows, [{ version: 1 }]);
  });

  it('supplier: nama unik per tipe tanpa beda huruf, pencarian literal, izin bill.manage', async () => {
    const co = await setup();
    const make = (as, over) =>
      createSupplier(as, {
        supplierType: 'GOODS',
        name: 'x_100% Jaya',
        idempotencyKey: key(),
        ...over,
      });
    const e = await rejectsCode(make(co.as, { name: 'pt pemasok uji' }), 'CONFLICT', 'nama ganda');
    assert.equal(e.details.reason, 'SUPPLIER_NAME_TAKEN');
    const finance = ['purchasing.read@COMPANY', 'purchasing.bill.manage@COMPANY'];
    const fin = call(co, await member(co, finance), finance);
    await make(fin, { supplierType: 'COURIER', name: 'PT Pemasok Uji' });
    await make(co.as, {});
    assert.equal((await listSuppliers(co.as, { search: '_100%' })).items.length, 1);
    assert.equal((await listSuppliers(co.as, { search: '%' })).items.length, 1);
    assert.equal((await listSuppliers(co.as, { supplierType: 'COURIER' })).items.length, 1);
    const ro = call(co, await member(co, ['purchasing.read@COMPANY']), ['purchasing.read@COMPANY']);
    await rejectsCode(make(ro, { name: 'Lain' }), 'FORBIDDEN', 'hanya baca');
  });
});
